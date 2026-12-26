// Ollama configuration — resolution order: explicit > env > defaults

export type OllamaConfig = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  temperature: number;
  maxTokens?: number;
  /**
   * Total request attempts per generate() call, including the first
   * (1 = no retry). Default: 3. (v2.5 audit PA-3 — previously hardcoded.)
   */
  maxAttempts: number;
  /** Fixed delay between retry attempts, in milliseconds. Default: 1000. */
  retryDelayMs: number;
};

/** Absolute ceiling on generate() wait (F-b67b6830). Bounds AbortSignal.timeout; bytes are capped separately. */
export const MAX_OLLAMA_TIMEOUT_MS = 600_000;
/** Absolute ceiling on generate() attempts, including the first (F-75b0ce0e). */
export const MAX_OLLAMA_ATTEMPTS = 8;
/** Absolute ceiling on the delay between retry attempts (F-75b0ce0e). */
export const MAX_RETRY_DELAY_MS = 30_000;

const DEFAULTS: OllamaConfig = {
  baseUrl: 'http://localhost:11434',
  model: 'qwen2.5-coder',
  timeoutMs: 30_000,
  temperature: 0.2,
  maxAttempts: 3,
  retryDelayMs: 1000,
};

/**
 * Coerce a caller-supplied timeout to a finite integer in (0, MAX_OLLAMA_TIMEOUT_MS].
 * Infinity → ceiling; NaN / non-positive → default. Never returns non-finite.
 */
export function clampTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULTS.timeoutMs;
  if (!Number.isFinite(raw)) {
    return raw === Infinity ? MAX_OLLAMA_TIMEOUT_MS : DEFAULTS.timeoutMs;
  }
  if (raw <= 0) return DEFAULTS.timeoutMs;
  return Math.min(Math.floor(raw), MAX_OLLAMA_TIMEOUT_MS);
}

const CLOUD_MODEL_RE = /-cloud\b|:cloud\b/i;

function trimTrailingChar(s: string, chCode: number): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === chCode) end--;
  return end === s.length ? s : s.slice(0, end);
}

export function validateOllamaBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid Ollama baseUrl: expected an http:// or https:// URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid Ollama baseUrl scheme "${parsed.protocol}": only http: and https: are allowed`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      'Invalid Ollama baseUrl: embedded URL credentials are not allowed (credentials redacted)',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new Error(
      'Invalid Ollama baseUrl: query strings and fragments are not allowed (redacted). Remove any "?..." or "#..." suffix from AI_RPG_ENGINE_OLLAMA_URL / --url.',
    );
  }
  const host = trimTrailingChar(parsed.hostname.toLowerCase(), 46);
  if (host === 'ollama.com' || host.endsWith('.ollama.com')) {
    throw new Error(
      `Refusing Ollama Cloud endpoint "${host}" (zero Ollama Cloud spend policy). Point AI_RPG_ENGINE_OLLAMA_URL / --url at a local Ollama daemon.`,
    );
  }
  return trimTrailingChar(raw, 47);
}

export function validateOllamaModel(model: string): string {
  if (CLOUD_MODEL_RE.test(model)) {
    throw new Error(
      `Refusing cloud-routed Ollama model "${model}" (matches -cloud / :cloud; zero Ollama Cloud spend policy). Pick a local model instead.`,
    );
  }
  return model;
}

export function resolveConfig(overrides?: Partial<OllamaConfig>): OllamaConfig {
  const baseUrl = validateOllamaBaseUrl(
    overrides?.baseUrl
    ?? process.env['AI_RPG_ENGINE_OLLAMA_URL']
    ?? DEFAULTS.baseUrl,
  );
  const model = validateOllamaModel(
    overrides?.model
    ?? process.env['AI_RPG_ENGINE_OLLAMA_MODEL']
    ?? DEFAULTS.model,
  );
  return {
    baseUrl,
    model,
    timeoutMs: clampTimeoutMs(
      overrides?.timeoutMs
      ?? resolveTimeoutMs(process.env['AI_RPG_ENGINE_OLLAMA_TIMEOUT_MS']),
    ),
    temperature: overrides?.temperature ?? DEFAULTS.temperature,
    maxTokens: overrides?.maxTokens,
    maxAttempts: clampMaxAttempts(overrides?.maxAttempts),
    retryDelayMs: clampRetryDelayMs(overrides?.retryDelayMs),
  };
}

/**
 * Clamp a caller-supplied attempt count to a sane integer in [1, MAX_OLLAMA_ATTEMPTS].
 * A non-finite or sub-1 value falls back to the default — Infinity must not
 * become an infinite generate() loop, and 1e9 must not retry for days.
 */
export function clampMaxAttempts(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULTS.maxAttempts;
  return Math.min(MAX_OLLAMA_ATTEMPTS, Math.max(1, Math.floor(raw)));
}

/**
 * Clamp a caller-supplied retry delay to a finite non-negative integer
 * (0 is valid: retry immediately) with an absolute ceiling of MAX_RETRY_DELAY_MS.
 */
export function clampRetryDelayMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) return DEFAULTS.retryDelayMs;
  return Math.min(MAX_RETRY_DELAY_MS, Math.floor(raw));
}

/**
 * Parse the timeout env var into a number for clampTimeoutMs.
 * Non-numeric / empty / non-positive values become undefined so the clamp
 * falls back to the default — never a raw NaN handed to AbortSignal.timeout.
 */
function resolveTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}
