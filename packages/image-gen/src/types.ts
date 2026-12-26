// Image generation types — provider abstraction and portrait requests

/** What the caller provides to generate a portrait. */
export type PortraitRequest = {
  /** Character name. */
  characterName: string;
  /** Primary archetype name (e.g. 'Penitent Knight'). */
  archetypeName: string;
  /** Background origin name (e.g. 'Oath-Breaker'). */
  backgroundName: string;
  /** Trait names (e.g. ['Iron Frame', 'Cursed Blood']). */
  traits: string[];
  /** Secondary discipline name, if any. */
  disciplineName?: string;
  /** Cross-discipline title, if any (e.g. 'Grave Warden'). */
  title?: string;
  /** Resolved character tags. */
  tags: string[];
  /** Genre from pack metadata (e.g. 'fantasy', 'cyberpunk'). */
  genre: string;
  /** Art style override (e.g. 'oil painting', 'pixel art'). */
  style?: string;
};

/** Zone / location scene for {@link generateBackground}. */
export type SceneRequest = {
  /** Zone identity written into the `zone:` tag. */
  zoneId: string;
  /** Human-readable place name for the prompt. Defaults to zoneId. */
  locationName?: string;
  /** What the scene looks like (interior, weather, time of day). */
  description: string;
  genre: string;
  style?: string;
  tags?: string[];
};

/** Item / ability icon for {@link generateIcon}. */
export type IconRequest = {
  /** Item identity written into the `item:` tag. */
  itemId: string;
  /** Display name shown in the icon prompt. */
  name: string;
  description?: string;
  genre: string;
  style?: string;
  tags?: string[];
};

/** Options for image generation. */
export type GenerationOptions = {
  /** Image width in pixels. Default: 512. */
  width?: number;
  /** Image height in pixels. Default: 512. */
  height?: number;
  /** RNG seed for reproducibility. */
  seed?: number;
  /** Negative prompt (things to avoid). */
  negativePrompt?: string;
  /** Sampling steps (diffusion models). */
  steps?: number;
  /** Classifier-free guidance scale (diffusion models). */
  cfgScale?: number;
  /**
   * Model / checkpoint identifier that actually reaches the provider
   * (F-b36de2d4). Same request with two checkpoints must not share a
   * cached portrait.
   */
  model?: string;
  /**
   * Source image for img2img (F-9daede34). When set, ComfyUI uses LoadImage +
   * VAEEncode instead of EmptyLatentImage; PlaceholderProvider overlays a
   * mark on an existing SVG.
   */
  initImage?: Uint8Array;
  /**
   * Denoise strength in [0, 1]. Default 1.0 for txt2img; when `initImage` is
   * set, providers default to a lower img2img value (~0.7).
   */
  denoise?: number;
  /**
   * Optional inpaint mask (F-f4a0a8ec). When set with `initImage`, ComfyUI
   * uses LoadImageMask + VAEEncodeForInpaint instead of whole-frame VAEEncode.
   * PlaceholderProvider clips the variant overlay to the mask bounding box.
   */
  mask?: Uint8Array;
  /**
   * Control / identity-lock image (F-94ff23c8). ComfyUI feeds this to
   * ControlNetApply or IPAdapterApply; PlaceholderProvider no-ops it.
   */
  controlImage?: Uint8Array;
  /**
   * Which ControlNet / IP-Adapter graph to insert when `controlImage` is set.
   * Omitted keeps the existing txt2img / img2img / inpaint graphs.
   */
  controlnet?: ControlNetType;
  /**
   * IP-Adapter weight (`0`–`1`) or enable flag. When truthy (or `controlnet`
   * is `'ipadapter'`), ComfyUI inserts IPAdapterApply. PlaceholderProvider no-ops.
   */
  ipadapter?: number | boolean;
  /**
   * LoRA stack (F-fcf4f488). ComfyUI chains a LoraLoader per entry between
   * CheckpointLoaderSimple and KSampler's model input — order is significant
   * (a chained graph, not a set). This is the only sanctioned way to apply a
   * character/style LoRA: `sanitize()` deliberately strips `<lora:...>`-style
   * syntax from prompt-text fields, so a LoRA can never be smuggled through
   * the prompt itself. `weight` omitted defaults to `1`. PlaceholderProvider
   * no-ops it, consistent with `controlImage`/`controlnet`/`ipadapter`.
   */
  loras?: Array<{ name: string; weight?: number }>;
};

/** ControlNet preprocessor / IP-Adapter selector (F-94ff23c8). */
export type ControlNetType = 'openpose' | 'canny' | 'depth' | 'ipadapter';

/** Result from an image provider. */
export type GenerationResult = {
  /** Raw image bytes. */
  image: Uint8Array;
  /** MIME type of the generated image. */
  mimeType: string;
  /** Image width in pixels. */
  width: number;
  /** Image height in pixels. */
  height: number;
  /** The prompt that was used for generation. */
  prompt: string;
  /** Negative prompt if used. */
  negativePrompt?: string;
  /**
   * RNG seed actually used. Providers that sample with a seed (ComfyUI) always
   * report the effective value — caller-supplied or the deterministically
   * derived default — so the image can be reproduced. Providers with no RNG
   * (placeholder) echo the caller's seed, which may be undefined.
   */
  seed?: number;
  /** Model name/identifier used. */
  model?: string;
  /** Generation time in milliseconds. */
  durationMs: number;
};

/**
 * Typed failure returned by providers instead of throwing raw network errors.
 * Mirrors the discriminated-union contract of the ollama client
 * (`packages/ollama/src/client.ts`): the network boundary reports failures as
 * values, so a flaky external daemon can never hang the caller or leak a raw
 * fetch `TypeError` / `SyntaxError` up the stack.
 */
export type GenerationFailure = {
  ok: false;
  /** Stable machine-readable failure category. */
  code: 'timeout' | 'http_error' | 'invalid_response' | 'network' | 'not_an_image' | 'image_too_large';
  /** Human-readable description of what went wrong. */
  error: string;
  /** Actionable recovery hint, when one exists. */
  hint?: string;
};

/** Successful generation — the result payload plus the `ok` discriminant. */
export type GenerationSuccess = { ok: true } & GenerationResult;

/** Discriminated union resolved by {@link ImageProvider.generate}. */
export type GenerationOutcome = GenerationSuccess | GenerationFailure;

/** Structured outcome from an optional provider availability probe (F-023e3423). */
export type AvailabilityCheck =
  | { available: true; status?: number }
  | {
      available: false;
      code: 'timeout' | 'network' | 'redirect' | 'http_error';
      reason: string;
      status?: number;
      hint?: string;
    };

/** Abstract image generation provider. */
export interface ImageProvider {
  /** Provider name (e.g. 'placeholder', 'comfyui', 'stable-diffusion'). */
  readonly name: string;
  /**
   * Optional model/checkpoint identifier. When set, the pipeline tags and
   * matches portraits by this value so swapping weights cannot silently
   * reuse a previous render (F-b36de2d4).
   */
  readonly model?: string;
  /**
   * Generate an image from a text prompt (txt2img), or from initImage+denoise
   * (img2img).
   *
   * Contract: resolves to a discriminated union and MUST NOT throw or hang on
   * provider failure (offline daemon, timeout, malformed response) — report
   * `{ok: false}` with a stable `code` instead.
   */
  generate(prompt: string, opts?: GenerationOptions): Promise<GenerationOutcome>;
  /** Check if this provider is currently available. */
  isAvailable(): Promise<boolean>;
  /**
   * Optional structured availability probe returning failure category,
   * redacted reason, and remediation hint when unavailable.
   */
  checkAvailability?(): Promise<AvailabilityCheck>;
}

/** Style presets for common genres. */
export type StylePreset = {
  genre: string;
  style: string;
  negativePrompt: string;
};
