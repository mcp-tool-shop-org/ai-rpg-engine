// ComfyUI provider — direct HTTP API calls to a local ComfyUI server
// Works with any ComfyUI installation (standalone or via comfy-headless).
// Default: http://localhost:8188
//
// Failure contract (v2.5 audit A1 + A6): generate() resolves to a typed
// GenerationOutcome and never throws or hangs on a flaky daemon. Every fetch
// carries an AbortSignal so a stalled socket cannot block forever, response
// bodies are parsed defensively (a 200 with an HTML body is a typed failure,
// not an escaping SyntaxError), and image bytes are validated before they are
// trusted: the content-type must be image/* and the body is capped at
// maxImageBytes. Mirrors the {ok:false} pattern of packages/ollama/src/client.ts.

import type {
  ImageProvider,
  AvailabilityCheck,
  GenerationOutcome,
  GenerationFailure,
  GenerationOptions,
} from './types.js';

export type ComfyUIProviderOptions = {
  /** ComfyUI server URL. Default: http://localhost:8188 */
  baseUrl?: string;
  /**
   * Checkpoint model name. Default: 'sd_xl_base_1.0.safetensors'.
   * There is NO auto-detection (an earlier version of this doc claimed there
   * was — v2.6 Stage C F-8d5c2ea9): if your ComfyUI install uses any other
   * checkpoint, set this explicitly or the queue request fails with HTTP 400.
   */
  checkpoint?: string;
  /** Sampler name. Default: 'euler'. */
  sampler?: string;
  /** Scheduler name. Default: 'normal'. */
  scheduler?: string;
  /** Polling interval in ms when waiting for results. Default: 1000. */
  pollIntervalMs?: number;
  /** Maximum wait time in ms — bounds every fetch AND the poll loop. Default: 120000 (2 min). */
  timeoutMs?: number;
  /** Timeout in ms for isAvailable()/checkAvailability() /system_stats probe. Default: 3000. */
  availabilityTimeoutMs?: number;
  /** Maximum accepted image response size in bytes. Default: 64 MiB. */
  maxImageBytes?: number;
  /** Maximum accepted image width or height in pixels. Default: 8192. */
  maxImageDimension?: number;
  /** Maximum accepted image pixel count (width * height). Default: 64_000_000. */
  maxImagePixels?: number;
  /**
   * EmptyLatentImage `batch_size`. Default 1. Raise only when a provider
   * consumer opts into latent batching; generatePortrait still stores one image.
   */
  latentBatchSize?: number;
  /**
   * Called once per tolerated non-OK history poll (a transient 5xx / proxy
   * hiccup mid-generation), before the loop continues. Default: a one-line
   * stderr breadcrumb — without it a flaky daemon leaves NO signal across the
   * whole poll window, and a never-recovering daemon is indistinguishable from
   * a merely-slow generation at the final timeout (v2.6 audit F-5e41e3c3).
   * Mirrors packages/ollama/src/client.ts's onRetry hook. Pass a no-op to
   * silence, or your own hook to route it elsewhere.
   */
  onPollError?: (info: PollErrorInfo) => void;
};

/** Diagnostic breadcrumb payload for a tolerated non-OK history poll (F-5e41e3c3). */
export type PollErrorInfo = { status: number; attempt: number; url: string };

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const MIN_POLL_INTERVAL_MS = 5;
const MAX_POLL_INTERVAL_MS = 60_000;
const DEFAULT_AVAILABILITY_TIMEOUT_MS = 3000;
const MIN_AVAILABILITY_TIMEOUT_MS = 10;
const MAX_AVAILABILITY_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES_CEILING = 256 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_DIMENSION_CEILING = 32_768;
const DEFAULT_MAX_IMAGE_PIXELS = 64_000_000;
const MAX_IMAGE_PIXELS_CEILING = 268_435_456;
/** Cap for non-image HTTP bodies (queue error, queue JSON, history poll). */
const ERROR_BODY_CAP = 64 * 1024;
/** Strip ANSI CSI escapes and C0/C1 control characters before formatting error bodies. */
const CONTROL_CHAR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
/** Strict allowlist of raster MIME types accepted from ComfyUI /view (rejects image/svg+xml). */
const ALLOWED_RASTER_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

function clampPositiveInt(
  raw: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw)) {
    return raw === Infinity ? max : fallback;
  }
  if (raw <= 0) return fallback;
  return Math.min(Math.max(Math.floor(raw), min), max);
}

function validateBaseUrl(raw: string): { baseUrl: string; safeBaseUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid ComfyUI baseUrl: expected http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid ComfyUI baseUrl scheme "${parsed.protocol}": only http: and https: are allowed`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      'Invalid ComfyUI baseUrl: embedded URL credentials are not allowed (credentials redacted)',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new Error(
      'Invalid ComfyUI baseUrl: query strings and fragments are not allowed (redacted). Remove any "?..." or "#..." suffix from baseUrl.',
    );
  }
  const baseUrl = trimTrailingSlashes(raw);
  const safePath = trimTrailingSlashes(parsed.pathname);
  const safeBaseUrl = `${parsed.origin}${safePath}`;
  return { baseUrl, safeBaseUrl };
}

function scrubErrorUrlSecrets(message: string): string {
  return message
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/([?&][^\s&"'=]+)=[^\s&"']*/g, '$1=***');
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

function sanitizeUrlForLog(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '(invalid url)';
  }
}

function validateSafeAssetName(name: string, label: string, allowEmpty = false): string | null {
  if (name.length === 0) {
    return allowEmpty ? null : `${label} must not be empty`;
  }
  if (name.includes('\0')) {
    return `${label} must not contain null bytes`;
  }
  if (name.startsWith('/') || name.startsWith('\\')) {
    return `${label} must not start with a path separator`;
  }
  if (/^[a-zA-Z]:/.test(name)) {
    return `${label} must not contain a drive letter`;
  }
  const parts = name.split(/[/\\]/);
  if (parts.some((p) => p === '..')) {
    return `${label} must not contain path traversal segments ('..')`;
  }
  return null;
}

function normalizeMimeType(rawHeader: string): string {
  return rawHeader.split(';')[0].trim().toLowerCase();
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function defaultOnPollError(info: PollErrorInfo): void {
  console.error(
    `[comfyui] history poll #${info.attempt} returned HTTP ${info.status} (${sanitizeUrlForLog(info.url)}); tolerated, still within deadline`,
  );
}

/**
 * Derive a deterministic default seed from the generation inputs (FNV-1a,
 * 32-bit) when the caller supplies none — v2.5 audit PA-1.
 *
 * The engine is determinism-first: the AI layer already threads explicit seeds
 * (`chat-experiments.ts deriveSeeds()` — no `Math.random`), and the asset store
 * is content-addressed. A random default seed here broke both properties: the
 * same portrait request produced different bytes every run, and the effective
 * seed was discarded so nothing could ever be reproduced. Hashing the inputs
 * means same request → same seed → same image; pass an explicit `seed` to get
 * a different sample for otherwise-identical inputs.
 */
function deriveDefaultSeed(
  prompt: string,
  opts: GenerationOptions & ComfyUIProviderOptions,
): number {
  const init = opts.initImage;
  let initSig = '';
  if (init && init.length > 0) {
    let h = init.length;
    for (let i = 0; i < init.length; i += Math.max(1, Math.floor(init.length / 32))) {
      h = (h * 33 + init[i]) >>> 0;
    }
    initSig = `${init.length}:${h}`;
  }
  const mask = opts.mask;
  let maskSig = '';
  if (mask && mask.length > 0) {
    let h = mask.length;
    for (let i = 0; i < mask.length; i += Math.max(1, Math.floor(mask.length / 32))) {
      h = (h * 33 + mask[i]) >>> 0;
    }
    maskSig = `${mask.length}:${h}`;
  }
  const control = opts.controlImage;
  let controlSig = '';
  if (control && control.length > 0) {
    let h = control.length;
    for (let i = 0; i < control.length; i += Math.max(1, Math.floor(control.length / 32))) {
      h = (h * 33 + control[i]) >>> 0;
    }
    controlSig = `${control.length}:${h}`;
  }
  // F-fcf4f488: order-sensitive (a chained LoraLoader graph, not a set) —
  // mirrors the buildWorkflow chain order below.
  const loraSig = opts.loras && opts.loras.length > 0
    ? opts.loras.map((l) => `${l.name}:${l.weight ?? ''}`).join(',')
    : '';
  const key = [
    prompt,
    opts.negativePrompt ?? '',
    opts.width ?? 512,
    opts.height ?? 512,
    opts.steps ?? 20,
    opts.cfgScale ?? 7,
    opts.denoise ?? '',
    initSig,
    maskSig,
    opts.controlnet ?? '',
    opts.ipadapter ?? '',
    controlSig,
    loraSig,
  ].join(' ');
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193); // FNV prime
  }
  return hash >>> 0;
}

function controlMode(
  opts: GenerationOptions & ComfyUIProviderOptions,
): 'ipadapter' | 'controlnet' | null {
  const ip = opts.ipadapter;
  const ipOn = ip === true || (typeof ip === 'number' && Number.isFinite(ip) && ip !== 0);
  if (ipOn || opts.controlnet === 'ipadapter') return 'ipadapter';
  if (opts.controlnet === 'openpose' || opts.controlnet === 'canny' || opts.controlnet === 'depth') {
    return 'controlnet';
  }
  return null;
}

function ipAdapterWeight(opts: GenerationOptions): number {
  const ip = opts.ipadapter;
  if (typeof ip === 'number' && Number.isFinite(ip)) return Math.min(1, Math.max(0, ip));
  return 1;
}

/**
 * Build a txt2img (EmptyLatentImage), img2img (LoadImage + VAEEncode), or
 * inpaint (LoadImageMask + VAEEncodeForInpaint) workflow (F-f4a0a8ec).
 * When `controlImage` + `controlnet`/`ipadapter` are set, inserts
 * ControlNetLoader+ControlNetApply or IPAdapterApply (F-94ff23c8).
 */
function buildWorkflow(
  prompt: string,
  opts: GenerationOptions & ComfyUIProviderOptions,
  seed: number,
  initImageName?: string,
  maskImageName?: string,
  controlImageName?: string,
): Record<string, unknown> {
  const width = opts.width ?? 512;
  const height = opts.height ?? 512;
  const steps = opts.steps ?? 20;
  const cfg = opts.cfgScale ?? 7;
  const checkpoint = opts.checkpoint ?? 'sd_xl_base_1.0.safetensors';
  const ckptErr = validateSafeAssetName(checkpoint, 'checkpoint');
  if (ckptErr) throw new Error(ckptErr);
  if (opts.loras) {
    for (let i = 0; i < opts.loras.length; i++) {
      const loraErr = validateSafeAssetName(opts.loras[i].name, `loras[${i}].name`);
      if (loraErr) throw new Error(loraErr);
    }
  }
  const sampler = opts.sampler ?? 'euler';
  const scheduler = opts.scheduler ?? 'normal';
  const negative = opts.negativePrompt ?? '';
  const rawBatch = opts.latentBatchSize;
  const batchSize =
    typeof rawBatch === 'number' && Number.isFinite(rawBatch) && rawBatch >= 1
      ? Math.floor(rawBatch)
      : 1;
  const rawDenoise = opts.denoise;
  const denoise =
    typeof rawDenoise === 'number' && Number.isFinite(rawDenoise)
      ? Math.min(1, Math.max(0, rawDenoise))
      : (initImageName ? 0.7 : 1.0);

  const inpaint = Boolean(initImageName && maskImageName);
  const latentNode: Record<string, unknown> = inpaint
    ? {
        '4': {
          class_type: 'LoadImage',
          inputs: { image: initImageName },
        },
        '9': {
          class_type: 'LoadImageMask',
          inputs: { image: maskImageName, channel: 'alpha' },
        },
        '8': {
          class_type: 'VAEEncodeForInpaint',
          inputs: { pixels: ['4', 0], vae: ['1', 2], mask: ['9', 0], grow_mask_by: 6 },
        },
      }
    : initImageName
      ? {
          '4': {
            class_type: 'LoadImage',
            inputs: { image: initImageName },
          },
          '8': {
            class_type: 'VAEEncode',
            inputs: { pixels: ['4', 0], vae: ['1', 2] },
          },
        }
      : {
          '4': {
            class_type: 'EmptyLatentImage',
            inputs: { width, height, batch_size: batchSize },
          },
        };

  const workflow: Record<string, unknown> = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: checkpoint },
    },
    '2': {
      class_type: 'CLIPTextEncode',
      inputs: { text: prompt, clip: ['1', 1] },
    },
    '3': {
      class_type: 'CLIPTextEncode',
      inputs: { text: negative, clip: ['1', 1] },
    },
    ...latentNode,
    '5': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: initImageName ? ['8', 0] : ['4', 0],
        seed,
        steps,
        cfg,
        sampler_name: sampler,
        scheduler,
        denoise,
      },
    },
    '6': {
      class_type: 'VAEDecode',
      inputs: { samples: ['5', 0], vae: ['1', 2] },
    },
    '7': {
      class_type: 'SaveImage',
      inputs: { images: ['6', 0], filename_prefix: 'ai-rpg-engine' },
    },
  };

  // F-fcf4f488: optional LoRA stack, chained between the checkpoint and
  // KSampler's model input (node ids 20+ so they never collide with the
  // ControlNet/IPAdapter block's 10-15 below). `modelSrc`/`clipSrc` are
  // declared outside the `if` (defaulting to the raw checkpoint, '1') so the
  // ipadapter branch below can read the chain's tail — see F-bdc5a692: it
  // used to hardcode IPAdapterApply's `model` input to ['1', 0], silently
  // discarding this chain whenever both were requested together.
  let modelSrc: [string, number] = ['1', 0];
  let clipSrc: [string, number] = ['1', 1];
  if (opts.loras && opts.loras.length > 0) {
    opts.loras.forEach((lora, i) => {
      const nodeId = String(20 + i);
      workflow[nodeId] = {
        class_type: 'LoraLoader',
        inputs: {
          model: modelSrc,
          clip: clipSrc,
          lora_name: lora.name,
          strength_model: lora.weight ?? 1,
          strength_clip: lora.weight ?? 1,
        },
      };
      modelSrc = [nodeId, 0];
      clipSrc = [nodeId, 1];
    });
    const ks = workflow['5'] as { inputs: Record<string, unknown> };
    ks.inputs.model = modelSrc;
  }

  const mode = controlImageName ? controlMode(opts) : null;
  if (mode === 'controlnet' && controlImageName && opts.controlnet && opts.controlnet !== 'ipadapter') {
    workflow['10'] = {
      class_type: 'LoadImage',
      inputs: { image: controlImageName },
    };
    workflow['11'] = {
      class_type: 'ControlNetLoader',
      inputs: { control_net_name: `control_${opts.controlnet}.safetensors` },
    };
    workflow['12'] = {
      class_type: 'ControlNetApply',
      inputs: {
        conditioning: ['2', 0],
        control_net: ['11', 0],
        image: ['10', 0],
        strength: 1.0,
      },
    };
    const ks = workflow['5'] as { inputs: Record<string, unknown> };
    ks.inputs.positive = ['12', 0];
  } else if (mode === 'ipadapter' && controlImageName) {
    workflow['10'] = {
      class_type: 'LoadImage',
      inputs: { image: controlImageName },
    };
    workflow['13'] = {
      class_type: 'IPAdapterModelLoader',
      inputs: { ipadapter_file: 'ip-adapter.safetensors' },
    };
    workflow['14'] = {
      class_type: 'CLIPVisionLoader',
      inputs: { clip_name: 'CLIP-ViT-H-14.safetensors' },
    };
    workflow['15'] = {
      class_type: 'IPAdapterApply',
      inputs: {
        ipadapter: ['13', 0],
        clip_vision: ['14', 0],
        image: ['10', 0],
        // F-bdc5a692: read the LoRA chain's tail (falls back to the raw
        // checkpoint '1' when no loras were requested) instead of the
        // hardcoded ['1', 0] this used to carry — that hardcode silently
        // discarded the LoRA stack whenever loras + ipadapter were combined,
        // since this node's output goes on to replace KSampler's model
        // input below, and the LoraLoader chain (built above, before this
        // branch runs) became a dead end with zero effect on the sample.
        model: modelSrc,
        weight: ipAdapterWeight(opts),
        noise: 0,
      },
    };
    const ks = workflow['5'] as { inputs: Record<string, unknown> };
    ks.inputs.model = ['15', 0];
  }

  return workflow;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeHistoryError(status: Record<string, unknown>): string {
  const messages = status.messages;
  if (!Array.isArray(messages)) return '';
  for (const item of messages) {
    if (Array.isArray(item) && item.length >= 2 && item[0] === 'execution_error' && isPlainObject(item[1])) {
      const payload = item[1];
      const parts: string[] = [];
      if (typeof payload.node_type === 'string' && payload.node_type.length > 0) {
        parts.push(payload.node_type);
      }
      if (typeof payload.exception_type === 'string' && payload.exception_type.length > 0) {
        parts.push(payload.exception_type);
      }
      if (typeof payload.exception_message === 'string' && payload.exception_message.length > 0) {
        parts.push(payload.exception_message);
      }
      if (parts.length > 0) {
        return excerpt(parts.join(': '));
      }
    }
  }
  const fallbackParts: string[] = [];
  for (const item of messages) {
    if (typeof item === 'string' && item.trim().length > 0) {
      fallbackParts.push(item.trim());
    } else if (Array.isArray(item) && typeof item[0] === 'string' && item[0].includes('error')) {
      try {
        fallbackParts.push(JSON.stringify(item));
      } catch {
        fallbackParts.push(item[0]);
      }
    }
  }
  return fallbackParts.length > 0 ? excerpt(fallbackParts.join('; ')) : '';
}

function fail(
  code: GenerationFailure['code'],
  error: string,
  hint?: string,
): GenerationFailure {
  return hint ? { ok: false, code, error, hint } : { ok: false, code, error };
}

/** Strip control/ANSI chars, redact URL secrets, and trim server-provided error bodies (F-c0f3133c). */
function excerpt(text: string, max = 200): string {
  const cleaned = scrubErrorUrlSecrets(text.replace(CONTROL_CHAR_RE, ''));
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** Verify binary magic bytes match the declared raster MIME type. */
function hasMatchingMagicBytes(bytes: Uint8Array, mime: string): boolean {
  if (mime === 'image/png') {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < sig.length) return false;
    for (let i = 0; i < sig.length; i++) {
      if (bytes[i] !== sig[i]) return false;
    }
    return true;
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/webp') {
    if (bytes.length < 12) return false;
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return riff === 'RIFF' && webp === 'WEBP';
  }
  return false;
}

/** Read PNG dimensions from the IHDR header, validating chunk length and type. */
function sniffPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!hasMatchingMagicBytes(bytes, 'image/png') || bytes.length < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrLen = view.getUint32(8);
  const chunkType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (ihdrLen !== 13 || chunkType !== 'IHDR') return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Read JPEG dimensions from SOF0/SOF1/SOF2 marker segments. */
function sniffJpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!hasMatchingMagicBytes(bytes, 'image/jpeg')) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return null;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) return null;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

/** Read WebP dimensions from VP8X, VP8, or VP8L chunks. */
function sniffWebpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!hasMatchingMagicBytes(bytes, 'image/webp') || bytes.length < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const wMinus1 = bytes[24] | (bytes[25] << 8) | (bytes[26] << 16);
    const hMinus1 = bytes[27] | (bytes[28] << 8) | (bytes[29] << 16);
    return { width: wMinus1 + 1, height: hMinus1 + 1 };
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
  }
  return null;
}

function sniffImageSize(bytes: Uint8Array, mime: string): { width: number; height: number } | null {
  if (mime === 'image/png') return sniffPngSize(bytes);
  if (mime === 'image/jpeg') return sniffJpegSize(bytes);
  if (mime === 'image/webp') return sniffWebpSize(bytes);
  return null;
}

/**
 * Accumulate a response body without ever buffering more than `cap` bytes.
 *
 * The streaming branch caps incrementally, cancelling the moment the running
 * total crosses `cap`. When `res.body` is null there is genuinely nothing to
 * read: undici only nulls the body for responses that carry NO bytes at all
 * (204/304 and the other null-body statuses — a 200 with a real body always
 * exposes a stream; empirically verified against undici's fetch), so we return
 * empty WITHOUT calling `res.arrayBuffer()`. Previously this branch fell back
 * to `arrayBuffer()`, which reads the WHOLE body before checking its size — a
 * real hole in the "never buffer more than cap" contract (v2.6 audit
 * F-7ad6e99e). Removing that fallback makes the contract hold unconditionally:
 * there is now no path anywhere in this function that reads a whole body before
 * the cap can reject it. Exported for tests.
 */
export async function readBodyCapped(res: Response, cap: number): Promise<Uint8Array | 'too-large'> {
  const body = res.body;
  if (!body) {
    // Null body ⇒ zero bytes ⇒ nothing to buffer, nothing to cap.
    return new Uint8Array(0);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        return 'too-large';
      }
      chunks.push(value);
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readTextCapped(res: Response, cap: number): Promise<string | 'too-large'> {
  const bytes = await readBodyCapped(res, cap);
  if (bytes === 'too-large') return 'too-large';
  return new TextDecoder().decode(bytes);
}

export class ComfyUIProvider implements ImageProvider {
  readonly name = 'comfyui';
  /** Checkpoint actually sent to KSampler (F-b36de2d4). */
  readonly model: string;
  private readonly baseUrl: string;
  private readonly safeBaseUrl: string;
  private readonly opts: ComfyUIProviderOptions;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly availabilityTimeoutMs: number;
  private readonly maxImageBytes: number;
  private readonly maxImageDimension: number;
  private readonly maxImagePixels: number;
  private lastAvailabilityCheck: AvailabilityCheck | null = null;

  constructor(opts?: ComfyUIProviderOptions) {
    this.opts = opts ?? {};
    const validated = validateBaseUrl(opts?.baseUrl ?? 'http://localhost:8188');
    this.baseUrl = validated.baseUrl;
    this.safeBaseUrl = validated.safeBaseUrl;
    this.model = opts?.checkpoint ?? 'sd_xl_base_1.0.safetensors';
    this.timeoutMs = clampPositiveInt(opts?.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
    this.pollIntervalMs = clampPositiveInt(
      opts?.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
      MIN_POLL_INTERVAL_MS,
      MAX_POLL_INTERVAL_MS,
    );
    this.availabilityTimeoutMs = clampPositiveInt(
      opts?.availabilityTimeoutMs,
      DEFAULT_AVAILABILITY_TIMEOUT_MS,
      MIN_AVAILABILITY_TIMEOUT_MS,
      MAX_AVAILABILITY_TIMEOUT_MS,
    );
    this.maxImageBytes = clampPositiveInt(
      opts?.maxImageBytes,
      DEFAULT_MAX_IMAGE_BYTES,
      1,
      MAX_IMAGE_BYTES_CEILING,
    );
    this.maxImageDimension = clampPositiveInt(
      opts?.maxImageDimension,
      DEFAULT_MAX_IMAGE_DIMENSION,
      1,
      MAX_IMAGE_DIMENSION_CEILING,
    );
    this.maxImagePixels = clampPositiveInt(
      opts?.maxImagePixels,
      DEFAULT_MAX_IMAGE_PIXELS,
      1,
      MAX_IMAGE_PIXELS_CEILING,
    );
  }

  /** Return the diagnostic outcome from the most recent availability check, if any. */
  getLastAvailabilityCheck(): AvailabilityCheck | null {
    return this.lastAvailabilityCheck;
  }

  /**
   * Probe `/system_stats` and return a structured diagnostic distinguishing
   * timeout, network refusal, unexpected redirect, and non-OK HTTP status (F-023e3423).
   */
  async checkAvailability(): Promise<AvailabilityCheck> {
    try {
      const res = await fetch(`${this.baseUrl}/system_stats`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(this.availabilityTimeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      if (isRedirectStatus(res.status)) {
        const result: AvailabilityCheck = {
          available: false,
          code: 'redirect',
          status: res.status,
          reason: `HTTP ${res.status} redirect from ${this.safeBaseUrl}/system_stats`,
          hint: `Verify baseUrl (${this.safeBaseUrl}) points directly to ComfyUI without redirects.`,
        };
        this.lastAvailabilityCheck = result;
        return result;
      }
      if (!res.ok) {
        const result: AvailabilityCheck = {
          available: false,
          code: 'http_error',
          status: res.status,
          reason: `HTTP ${res.status} from ${this.safeBaseUrl}/system_stats`,
          hint: res.status === 404
            ? `Endpoint not found at ${this.safeBaseUrl} — verify port or reverse proxy path.`
            : `ComfyUI at ${this.safeBaseUrl} returned HTTP ${res.status}; check daemon health.`,
        };
        this.lastAvailabilityCheck = result;
        return result;
      }
      const result: AvailabilityCheck = { available: true, status: res.status };
      this.lastAvailabilityCheck = result;
      return result;
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        const result: AvailabilityCheck = {
          available: false,
          code: 'timeout',
          reason: `timed out after ${this.availabilityTimeoutMs}ms reaching ${this.safeBaseUrl}/system_stats`,
          hint: `ComfyUI may be stalled or busy — verify ${this.safeBaseUrl} or raise availabilityTimeoutMs.`,
        };
        this.lastAvailabilityCheck = result;
        return result;
      }
      const message = scrubErrorUrlSecrets(err instanceof Error ? err.message : String(err));
      const result: AvailabilityCheck = {
        available: false,
        code: 'network',
        reason: `network error reaching ${this.safeBaseUrl}: ${message}`,
        hint: this.offlineHint(),
      };
      this.lastAvailabilityCheck = result;
      return result;
    }
  }

  async isAvailable(): Promise<boolean> {
    const check = await this.checkAvailability();
    return check.available;
  }

  private offlineHint(): string {
    return `Is ComfyUI running at ${this.safeBaseUrl}? Start it (or fix baseUrl), then retry.`;
  }

  private redirectHint(): string {
    return `Verify baseUrl (${this.safeBaseUrl}) points directly to ComfyUI without redirects.`;
  }

  private httpErrorHint(status: number, stage: 'upload' | 'queue' | 'view', checkpoint?: string): string {
    if (stage === 'queue' && status === 400) {
      return `Verify ComfyUI checkpoint "${checkpoint ?? this.model}" and requested LoRAs/ControlNets are installed at ${this.safeBaseUrl}.`;
    }
    if (status === 404) {
      return `Endpoint not found at ${this.safeBaseUrl} — verify baseUrl, port, and any reverse proxy prefix.`;
    }
    if (status >= 500) {
      return `ComfyUI server error at ${this.safeBaseUrl} — check daemon logs/VRAM and retry.`;
    }
    return `Verify request parameters and ComfyUI configuration at ${this.safeBaseUrl}.`;
  }

  /** POST /upload/image so LoadImage / LoadImageMask can see the frame. */
  private async uploadImage(
    bytes: Uint8Array,
    deadline: number,
    timeout: number,
    filename: string,
  ): Promise<string | GenerationFailure> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return fail('timeout', `ComfyUI request timed out after ${timeout}ms`, this.offlineHint());
    }
    const form = new FormData();
    const copy = new Uint8Array(bytes);
    form.append('image', new Blob([copy], { type: 'image/png' }), filename);
    form.append('overwrite', 'true');
    const res = await fetch(`${this.baseUrl}/upload/image`, {
      method: 'POST',
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(remaining),
    });
    if (isRedirectStatus(res.status)) {
      await res.body?.cancel().catch(() => {});
      return fail(
        'http_error',
        `ComfyUI image upload rejected unexpected redirect (HTTP ${res.status})`,
        this.redirectHint(),
      );
    }
    if (!res.ok) {
      const text = await readTextCapped(res, ERROR_BODY_CAP);
      if (text === 'too-large') {
        return fail(
          'http_error',
          `ComfyUI image upload failed (HTTP ${res.status}): error body exceeded the ${ERROR_BODY_CAP}-byte cap`,
          this.httpErrorHint(res.status, 'upload'),
        );
      }
      return fail(
        'http_error',
        `ComfyUI image upload failed (HTTP ${res.status}): ${excerpt(text || '(no body)')}`,
        this.httpErrorHint(res.status, 'upload'),
      );
    }
    const body = await readBodyCapped(res, ERROR_BODY_CAP);
    if (body === 'too-large') {
      return fail('invalid_response', `ComfyUI upload response exceeded the ${ERROR_BODY_CAP}-byte cap`);
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return fail(
        'invalid_response',
        'ComfyUI returned a non-JSON response from POST /upload/image (HTTP 200)',
      );
    }
    if (!isPlainObject(rawJson)) {
      return fail('invalid_response', 'ComfyUI upload response was not a JSON object');
    }
    const json = rawJson as { name?: unknown; subfolder?: unknown };
    if (typeof json.name !== 'string' || json.name.length === 0) {
      return fail('invalid_response', 'ComfyUI upload response did not include an image name');
    }
    const nameErr = validateSafeAssetName(json.name, 'upload response name');
    if (nameErr) {
      return fail('invalid_response', `ComfyUI upload returned unsafe path: ${nameErr}`);
    }
    let sub = '';
    if (typeof json.subfolder === 'string' && json.subfolder.length > 0) {
      const subErr = validateSafeAssetName(json.subfolder, 'upload response subfolder', true);
      if (subErr) {
        return fail('invalid_response', `ComfyUI upload returned unsafe path: ${subErr}`);
      }
      sub = `${json.subfolder}/`;
    }
    return `${sub}${json.name}`;
  }

  /**
   * Generate an image via the queue → history-poll → view flow.
   *
   * Never throws and never hangs: every fetch is bounded by `timeoutMs`, and
   * every failure mode (offline daemon, stalled socket, non-JSON body, HTTP
   * error, non-image or oversized response) resolves to a typed `{ok: false}`
   * failure with a stable code.
   */
  async generate(prompt: string, opts?: GenerationOptions): Promise<GenerationOutcome> {
    const timeout = this.timeoutMs;
    try {
      return await this.generateInner(prompt, timeout, opts);
    } catch (err) {
      // Belt-and-braces: generateInner handles expected failures as typed
      // returns; anything that still throws (abort/timeout DOMException, DNS
      // or connection-refused TypeError) folds into the same contract here.
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return fail('timeout', `ComfyUI request timed out after ${timeout}ms`, this.offlineHint());
      }
      const message = scrubErrorUrlSecrets(err instanceof Error ? err.message : String(err));
      return fail('network', `ComfyUI request failed: ${message}`, this.offlineHint());
    }
  }

  private async generateInner(
    prompt: string,
    timeout: number,
    opts?: GenerationOptions,
  ): Promise<GenerationOutcome> {
    const start = Date.now();
    const deadline = start + timeout;
    const mergedOpts = { ...this.opts, ...opts };
    // GenerationOptions.model is the same checkpoint identity the pipeline
    // keys portraits on (F-b36de2d4). Prefer it over the constructor default
    // so identity and the workflow see one value.
    if (typeof opts?.model === 'string' && opts.model.length > 0) {
      mergedOpts.checkpoint = opts.model;
    } else if (!mergedOpts.checkpoint) {
      mergedOpts.checkpoint = this.model;
    }
    const ckptErr = validateSafeAssetName(mergedOpts.checkpoint ?? '', 'checkpoint');
    if (ckptErr) {
      return fail('invalid_response', `Unsafe ComfyUI model/checkpoint name: ${ckptErr}`);
    }
    if (mergedOpts.loras) {
      for (let i = 0; i < mergedOpts.loras.length; i++) {
        const loraErr = validateSafeAssetName(mergedOpts.loras[i].name, `loras[${i}].name`);
        if (loraErr) {
          return fail('invalid_response', `Unsafe ComfyUI LoRA name: ${loraErr}`);
        }
      }
    }
    // Resolve the effective seed exactly once (PA-1): the value sent to
    // KSampler and the value reported in the result must be the same number,
    // or the portrait can never be reproduced.
    // Number.isFinite: NaN/Infinity are not nullish, so `seed ?? derived`
    // would send the raw non-finite value to KSampler while identity tags
    // JSON.stringify it as null (F-a623fcff). Treat non-finite as omitted.
    const rawSeed = mergedOpts.seed;
    const seed = typeof rawSeed === 'number' && Number.isFinite(rawSeed)
      ? rawSeed
      : deriveDefaultSeed(prompt, mergedOpts);
    let initImageName: string | undefined;
    if (opts?.initImage && opts.initImage.length > 0) {
      const uploaded = await this.uploadImage(opts.initImage, deadline, timeout, 'init.png');
      if (typeof uploaded !== 'string') return uploaded;
      initImageName = uploaded;
    }
    let maskImageName: string | undefined;
    if (initImageName && opts?.mask && opts.mask.length > 0) {
      const uploaded = await this.uploadImage(opts.mask, deadline, timeout, 'mask.png');
      if (typeof uploaded !== 'string') return uploaded;
      maskImageName = uploaded;
    }
    let controlImageName: string | undefined;
    if (opts?.controlImage && opts.controlImage.length > 0 && controlMode(mergedOpts)) {
      const uploaded = await this.uploadImage(opts.controlImage, deadline, timeout, 'control.png');
      if (typeof uploaded !== 'string') return uploaded;
      controlImageName = uploaded;
    }
    const workflow = buildWorkflow(
      prompt,
      mergedOpts,
      seed,
      initImageName,
      maskImageName,
      controlImageName,
    );

    const queueRemaining = deadline - Date.now();
    if (queueRemaining <= 0) {
      return fail('timeout', `ComfyUI generation timed out after ${timeout}ms`, this.offlineHint());
    }

    // 1. Queue the prompt — bounded + non-JSON-safe (A1).
    const queueRes = await fetch(`${this.baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow }),
      redirect: 'manual',
      signal: AbortSignal.timeout(queueRemaining),
    });
    if (isRedirectStatus(queueRes.status)) {
      await queueRes.body?.cancel().catch(() => {});
      return fail(
        'http_error',
        `ComfyUI queue rejected unexpected redirect (HTTP ${queueRes.status})`,
        this.redirectHint(),
      );
    }

    if (!queueRes.ok) {
      // F-3d137abb: cap before excerpt — queueRes.text() used to buffer the
      // whole error page (proxy dump, busy daemon) then slice 200 chars.
      const text = await readTextCapped(queueRes, ERROR_BODY_CAP);
      if (text === 'too-large') {
        return fail(
          'http_error',
          `ComfyUI queue failed (HTTP ${queueRes.status}): error body exceeded the ${ERROR_BODY_CAP}-byte cap`,
          this.httpErrorHint(queueRes.status, 'queue', mergedOpts.checkpoint),
        );
      }
      return fail(
        'http_error',
        `ComfyUI queue failed (HTTP ${queueRes.status}): ${excerpt(text || '(no body)')}`,
        this.httpErrorHint(queueRes.status, 'queue', mergedOpts.checkpoint),
      );
    }

    const queueBytes = await readBodyCapped(queueRes, ERROR_BODY_CAP);
    if (queueBytes === 'too-large') {
      return fail(
        'invalid_response',
        `ComfyUI queue response exceeded the ${ERROR_BODY_CAP}-byte cap`,
      );
    }
    let rawQueueJson: unknown;
    try {
      rawQueueJson = JSON.parse(new TextDecoder().decode(queueBytes));
    } catch {
      return fail(
        'invalid_response',
        'ComfyUI returned a non-JSON response from POST /prompt (HTTP 200)',
        `Something other than ComfyUI may be answering at ${this.safeBaseUrl} (proxy, captive portal, wrong port).`,
      );
    }
    if (!isPlainObject(rawQueueJson)) {
      return fail('invalid_response', 'ComfyUI queue response was not a JSON object');
    }
    const queueJson = rawQueueJson as { prompt_id?: unknown };
    const promptId = queueJson.prompt_id;
    if (
      typeof promptId !== 'string' ||
      promptId.length === 0 ||
      /[\x00-\x1f\x7f/\\]/.test(promptId) ||
      promptId === '.' ||
      promptId === '..'
    ) {
      return fail('invalid_response', 'ComfyUI queue response did not include a valid prompt_id');
    }

    // 2. Poll for completion — each poll bounded; the loop bounded by the shared deadline.
    const pollInterval = this.pollIntervalMs;
    const onPollError = this.opts.onPollError ?? defaultOnPollError;

    let outputImages: { filename: string; subfolder: string; type: string }[] = [];
    let pollAttempt = 0;
    let pollErrorCount = 0;
    let lastPollStatus: number | undefined;

    while (Date.now() < deadline) {
      const waitMs = Math.min(pollInterval, deadline - Date.now());
      if (waitMs <= 0) break;
      await sleep(waitMs);

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      pollAttempt++;
      const historyUrl = `${this.baseUrl}/history/${encodeURIComponent(promptId)}`;
      let historyRes: Response;
      try {
        historyRes = await fetch(historyUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(remaining),
        });
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          break;
        }
        throw err;
      }
      if (isRedirectStatus(historyRes.status)) {
        await historyRes.body?.cancel().catch(() => {});
        return fail(
          'http_error',
          `ComfyUI history poll rejected unexpected redirect (HTTP ${historyRes.status})`,
          this.redirectHint(),
        );
      }
      if (!historyRes.ok) {
        await historyRes.body?.cancel().catch(() => {});
        pollErrorCount++;
        lastPollStatus = historyRes.status;
        onPollError({ status: historyRes.status, attempt: pollAttempt, url: sanitizeUrlForLog(historyUrl) });
        continue;
      }

      let historyBytes: Uint8Array | 'too-large';
      try {
        historyBytes = await readBodyCapped(historyRes, ERROR_BODY_CAP);
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          break;
        }
        throw err;
      }
      if (historyBytes === 'too-large') {
        return fail(
          'invalid_response',
          `ComfyUI history response exceeded the ${ERROR_BODY_CAP}-byte cap`,
        );
      }
      let rawHistory: unknown;
      try {
        rawHistory = JSON.parse(new TextDecoder().decode(historyBytes));
      } catch {
        return fail(
          'invalid_response',
          'ComfyUI returned a non-JSON response from the history poll (HTTP 200)',
          `Something other than ComfyUI may be answering at ${this.safeBaseUrl} (proxy, captive portal, wrong port).`,
        );
      }
      if (!isPlainObject(rawHistory)) {
        return fail('invalid_response', 'ComfyUI history response was not a JSON object');
      }
      const entry = Object.prototype.hasOwnProperty.call(rawHistory, promptId)
        ? rawHistory[promptId]
        : undefined;
      if (!isPlainObject(entry)) continue;

      if (isPlainObject(entry.status) && entry.status.status_str === 'error') {
        const detail = describeHistoryError(entry.status);
        return fail(
          'http_error',
          detail
            ? `ComfyUI workflow execution failed: ${detail}`
            : 'ComfyUI workflow execution failed (status: error)',
          `Check ComfyUI logs/VRAM and verify checkpoint "${mergedOpts.checkpoint ?? this.model}" and requested LoRAs/ControlNets at ${this.safeBaseUrl}.`,
        );
      }

      if (!isPlainObject(entry.outputs)) continue;

      // Find the SaveImage output node
      for (const nodeOutput of Object.values(entry.outputs)) {
        if (isPlainObject(nodeOutput) && Array.isArray(nodeOutput.images) && nodeOutput.images.length > 0) {
          outputImages = nodeOutput.images as { filename: string; subfolder: string; type: string }[];
          break;
        }
      }

      if (outputImages.length > 0) break;
    }

    if (outputImages.length === 0) {
      if (pollErrorCount > 0 && lastPollStatus !== undefined) {
        return fail(
          'timeout',
          `ComfyUI generation timed out after ${timeout}ms (history poll saw ${pollErrorCount} HTTP error(s), last HTTP ${lastPollStatus})`,
          `History polling returned HTTP ${lastPollStatus} — check ComfyUI logs, daemon health, and baseUrl at ${this.safeBaseUrl}.`,
        );
      }
      return fail(
        'timeout',
        `ComfyUI generation timed out after ${timeout}ms`,
        'Long generations can exceed the default budget — raise timeoutMs if the server is healthy.',
      );
    }

    // 3. Fetch the generated image — bounded by remaining deadline + validated before trusting it (A6).
    const viewRemaining = deadline - Date.now();
    if (viewRemaining <= 0) {
      return fail(
        'timeout',
        `ComfyUI generation timed out after ${timeout}ms`,
        'Long generations can exceed the default budget — raise timeoutMs if the server is healthy.',
      );
    }
    const img = outputImages[0] as { filename?: unknown; subfolder?: unknown; type?: unknown } | undefined;
    if (
      !img ||
      typeof img.filename !== 'string' ||
      img.filename.trim() === '' ||
      (img.subfolder !== undefined && typeof img.subfolder !== 'string') ||
      (img.type !== undefined && typeof img.type !== 'string')
    ) {
      return fail(
        'invalid_response',
        'ComfyUI history entry contained an invalid image descriptor',
      );
    }
    const imgFilename = img.filename;
    const imgSubfolder = img.subfolder ?? '';
    const imgType = img.type ?? 'output';
    const viewUrl = `${this.baseUrl}/view?filename=${encodeURIComponent(imgFilename)}&subfolder=${encodeURIComponent(imgSubfolder)}&type=${encodeURIComponent(imgType)}`;
    const imageRes = await fetch(viewUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(viewRemaining),
    });
    if (isRedirectStatus(imageRes.status)) {
      await imageRes.body?.cancel().catch(() => {});
      return fail(
        'http_error',
        `ComfyUI image fetch rejected unexpected redirect (HTTP ${imageRes.status})`,
        this.redirectHint(),
      );
    }

    if (!imageRes.ok) {
      const text = await readTextCapped(imageRes, ERROR_BODY_CAP);
      const detail = text === 'too-large'
        ? `error body exceeded the ${ERROR_BODY_CAP}-byte cap`
        : excerpt(text || '(no body)');
      return fail(
        'http_error',
        `ComfyUI image fetch failed (HTTP ${imageRes.status}): ${detail}`,
        this.httpErrorHint(imageRes.status, 'view'),
      );
    }

    const rawContentType = imageRes.headers.get('content-type') ?? '';
    const mimeType = normalizeMimeType(rawContentType);
    if (!ALLOWED_RASTER_MIMES.has(mimeType)) {
      await imageRes.body?.cancel().catch(() => {});
      return fail(
        'not_an_image',
        `ComfyUI /view returned "${rawContentType || '(no content-type)'}" instead of an allowed raster image (image/png, image/jpeg, image/webp)`,
      );
    }

    const maxBytes = this.maxImageBytes;
    const declaredLength = Number(imageRes.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await imageRes.body?.cancel().catch(() => {});
      return fail(
        'image_too_large',
        `ComfyUI image is ${declaredLength} bytes — over the ${maxBytes}-byte cap (maxImageBytes)`,
      );
    }
    const imageBuffer = await readBodyCapped(imageRes, maxBytes);
    if (imageBuffer === 'too-large') {
      return fail(
        'image_too_large',
        `ComfyUI image exceeded the ${maxBytes}-byte cap (maxImageBytes)`,
      );
    }

    if (!hasMatchingMagicBytes(imageBuffer, mimeType)) {
      return fail(
        'not_an_image',
        `ComfyUI /view bytes do not match declared MIME type "${mimeType}"`,
      );
    }

    // Parse and bound dimensions from the image header for PNG/JPEG/WebP.
    const sniffed = sniffImageSize(imageBuffer, mimeType);
    if (!sniffed) {
      return fail(
        'invalid_response',
        `ComfyUI /view returned a malformed or unreadable ${mimeType} header`,
      );
    }
    const maxDim = this.maxImageDimension;
    const maxPixels = this.maxImagePixels;
    if (
      sniffed.width <= 0 ||
      sniffed.height <= 0 ||
      sniffed.width > maxDim ||
      sniffed.height > maxDim ||
      sniffed.width * sniffed.height > maxPixels
    ) {
      return fail(
        'invalid_response',
        `ComfyUI /view image dimensions ${sniffed.width}x${sniffed.height} are out of allowed bounds (1..${maxDim}, max ${maxPixels} pixels)`,
      );
    }

    return {
      ok: true,
      image: imageBuffer,
      mimeType,
      width: sniffed.width,
      height: sniffed.height,
      prompt,
      negativePrompt: opts?.negativePrompt,
      // The seed actually used — never the (possibly absent) caller value (PA-1).
      seed,
      model: mergedOpts.checkpoint ?? this.model,
      durationMs: Date.now() - start,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
