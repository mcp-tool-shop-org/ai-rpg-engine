// Validate a SoundPackManifest

import type { SoundPackManifest, SoundDomain, SoundIntensity, DurationClass, SoundSource } from './types.js';

const VALID_DOMAINS: SoundDomain[] = ['sfx', 'ambient', 'music', 'voice'];
const VALID_INTENSITIES: SoundIntensity[] = ['low', 'medium', 'high'];
const VALID_DURATIONS: DurationClass[] = ['oneshot', 'short-loop', 'long-loop'];
const VALID_SOURCES: SoundSource[] = ['file', 'procedural', 'voice-soundboard'];

export type ManifestError = {
  field: string;
  message: string;
};

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validate a pack-relative variant filename without touching the filesystem.
 * Returns an error message when unsafe (empty, NUL byte, absolute/drive/UNC path,
 * or parent-directory traversal `..`), or `null` when valid.
 */
export function validateVariantFilename(variant: string): string | null {
  if (variant.length === 0 || variant.trim().length === 0) {
    return 'variant must be a non-empty relative filename';
  }
  if (FORBIDDEN_OBJECT_KEYS.has(variant)) {
    return `variant must not be a forbidden object key ("${variant}")`;
  }
  if (variant.includes('\0')) {
    return 'variant must not contain NUL bytes';
  }
  if (
    variant.startsWith('/') ||
    variant.startsWith('\\') ||
    /^[a-zA-Z]:/.test(variant)
  ) {
    return 'variant must be a relative path, not an absolute path';
  }
  const segments = variant.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '..') {
      return 'variant must not contain ".." path traversal segments';
    }
  }
  if (variant === '.' || segments.every((s) => s === '' || s === '.')) {
    return 'variant must point to a file, not the pack root directory';
  }
  return null;
}

/** Push errors if `value` is not an array of strings. */
function validateStringArray(value: unknown, field: string, errors: ManifestError[]): void {
  if (!Array.isArray(value)) {
    errors.push({ field, message: `${field} must be an array of strings` });
    return;
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      errors.push({ field: `${field}[${i}]`, message: `${field}[${i}] must be a string` });
    }
  }
}

/** Validate a SoundPackManifest. */
export function validateManifest(manifest: unknown): ManifestError[] {
  const errors: ManifestError[] = [];

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [{ field: 'root', message: 'manifest must be an object' }];
  }

  const m = manifest as Record<string, unknown>;

  if (typeof m.name !== 'string' || m.name.length === 0) {
    errors.push({ field: 'name', message: 'name must be a non-empty string' });
  }
  if (typeof m.version !== 'string') {
    errors.push({ field: 'version', message: 'version must be a string' });
  }
  if (typeof m.description !== 'string') {
    errors.push({ field: 'description', message: 'description must be a string' });
  }
  if (typeof m.author !== 'string') {
    errors.push({ field: 'author', message: 'author must be a string' });
  }

  if (!Array.isArray(m.entries)) {
    errors.push({ field: 'entries', message: 'entries must be an array' });
    return errors;
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < m.entries.length; i++) {
    const raw = m.entries[i];
    const prefix = `entries[${i}]`;

    // This is the untrusted-input boundary: an entry that is null/undefined or a
    // primitive must produce a structured error, never a thrown TypeError from a
    // property access below.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push({ field: prefix, message: 'entry must be an object' });
      continue;
    }
    const e = raw as Record<string, unknown>;

    if (typeof e.id !== 'string' || e.id.length === 0) {
      errors.push({ field: `${prefix}.id`, message: 'id must be a non-empty string' });
    } else if (seenIds.has(e.id)) {
      errors.push({ field: `${prefix}.id`, message: `duplicate id: ${e.id}` });
    } else {
      seenIds.add(e.id);
    }

    if (!VALID_DOMAINS.includes(e.domain as SoundDomain)) {
      errors.push({ field: `${prefix}.domain`, message: `domain must be one of: ${VALID_DOMAINS.join(', ')}` });
    }
    if (!VALID_INTENSITIES.includes(e.intensity as SoundIntensity)) {
      errors.push({ field: `${prefix}.intensity`, message: `intensity must be one of: ${VALID_INTENSITIES.join(', ')}` });
    }
    if (!VALID_DURATIONS.includes(e.durationClass as DurationClass)) {
      errors.push({ field: `${prefix}.durationClass`, message: `durationClass must be one of: ${VALID_DURATIONS.join(', ')}` });
    }
    if (!VALID_SOURCES.includes(e.source as SoundSource)) {
      errors.push({ field: `${prefix}.source`, message: `source must be one of: ${VALID_SOURCES.join(', ')}` });
    }

    // String-array fields — guard both the array shape and each element, since
    // downstream consumers (registry.query, pickVariant) call .includes/.length
    // on these without re-checking.
    validateStringArray(e.tags, `${prefix}.tags`, errors);
    validateStringArray(e.mood, `${prefix}.mood`, errors);
    validateStringArray(e.variants, `${prefix}.variants`, errors);
    if (Array.isArray(e.variants)) {
      for (let v = 0; v < e.variants.length; v++) {
        const variant = e.variants[v];
        if (typeof variant !== 'string') continue;
        const variantErr = validateVariantFilename(variant);
        if (variantErr !== null) {
          errors.push({ field: `${prefix}.variants[${v}]`, message: variantErr });
        }
      }
    }

    // cooldownMs drives scheduling math; it must be a finite, non-negative number.
    if (typeof e.cooldownMs !== 'number' || !Number.isFinite(e.cooldownMs) || e.cooldownMs < 0) {
      errors.push({ field: `${prefix}.cooldownMs`, message: 'cooldownMs must be a finite, non-negative number' });
    }

    // Optional field — only validated when present.
    if (e.voiceSoundboardEffect !== undefined && typeof e.voiceSoundboardEffect !== 'string') {
      errors.push({ field: `${prefix}.voiceSoundboardEffect`, message: 'voiceSoundboardEffect must be a string when present' });
    }

    if (e.hashes !== undefined) {
      if (!e.hashes || typeof e.hashes !== 'object' || Array.isArray(e.hashes)) {
        errors.push({ field: `${prefix}.hashes`, message: 'hashes must be an object of string values when present' });
      } else {
        for (const [k, v] of Object.entries(e.hashes as Record<string, unknown>)) {
          if (FORBIDDEN_OBJECT_KEYS.has(k) || k.length === 0) {
            errors.push({ field: `${prefix}.hashes.${k}`, message: `forbidden or empty hash key "${k}"` });
            continue;
          }
          if (typeof v !== 'string') {
            errors.push({ field: `${prefix}.hashes.${k}`, message: 'hash values must be strings' });
          } else if (v.length === 0 || /[\s\x00-\x1f\x7f]/.test(v)) {
            errors.push({
              field: `${prefix}.hashes.${k}`,
              message: 'hash values must be non-empty strings without whitespace or control characters',
            });
          }
        }
      }
    }
  }

  return errors;
}

export function isValidManifest(manifest: unknown): manifest is SoundPackManifest {
  return validateManifest(manifest).length === 0;
}
