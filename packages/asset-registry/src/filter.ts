// Shared filter / tag-merge / input-validation helpers for asset stores

import { VALID_ASSET_KINDS, type AssetInput, type AssetMetadata, type AssetFilter } from './types.js';

function describeInputValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'NaN';
    if (v === Infinity) return 'Infinity';
    if (v === -Infinity) return '-Infinity';
    return String(v);
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * Validate {@link AssetInput} upfront before touching quota or writing storage
 * (F-4cbe01a7). Shared by {@link MemoryAssetStore} and {@link FileAssetStore}.
 */
export function validateAssetInput(input: AssetInput): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(
      `[asset-registry] AssetInput must be an object (got ${describeInputValue(input)})`,
    );
  }
  if (
    typeof input.kind !== 'string' ||
    !(VALID_ASSET_KINDS as readonly string[]).includes(input.kind)
  ) {
    throw new RangeError(
      `[asset-registry] AssetInput.kind must be one of: ${VALID_ASSET_KINDS.join(', ')} ` +
        `(got ${describeInputValue(input.kind)})`,
    );
  }
  if (typeof input.mimeType !== 'string') {
    throw new TypeError(
      `[asset-registry] AssetInput.mimeType must be a string (got ${describeInputValue(input.mimeType)})`,
    );
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags)) {
      throw new TypeError(
        `[asset-registry] AssetInput.tags must be an array of strings (got ${describeInputValue(input.tags)})`,
      );
    }
    for (let i = 0; i < input.tags.length; i++) {
      if (typeof input.tags[i] !== 'string') {
        throw new TypeError(
          `[asset-registry] AssetInput.tags[${i}] must be a string (got ${describeInputValue(input.tags[i])})`,
        );
      }
    }
  }
  if (input.width !== undefined) {
    if (typeof input.width !== 'number' || !Number.isFinite(input.width) || input.width < 0) {
      throw new RangeError(
        `[asset-registry] AssetInput.width must be a finite non-negative number ` +
          `(got ${describeInputValue(input.width)})`,
      );
    }
  }
  if (input.height !== undefined) {
    if (typeof input.height !== 'number' || !Number.isFinite(input.height) || input.height < 0) {
      throw new RangeError(
        `[asset-registry] AssetInput.height must be a finite non-negative number ` +
          `(got ${describeInputValue(input.height)})`,
      );
    }
  }
  if (input.source !== undefined && typeof input.source !== 'string') {
    throw new TypeError(
      `[asset-registry] AssetInput.source must be a string (got ${describeInputValue(input.source)})`,
    );
  }
}

/**
 * Union incoming tags onto an existing list, preserving existing order.
 * Returns null when there is nothing new to add (F-930e6b5b).
 */
export function unionTags(
  existing: readonly string[],
  incoming: readonly string[] | undefined,
): string[] | null {
  if (!incoming || incoming.length === 0) return null;
  const seen = new Set(existing);
  const extra = incoming.filter((t) => !seen.has(t));
  if (extra.length === 0) return null;
  return [...existing, ...extra];
}

/** Copy metadata so callers cannot mutate a stored handle (F-b2b8a190). */
export function cloneMetadata(m: AssetMetadata): AssetMetadata {
  return { ...m, tags: [...m.tags] };
}

/** Check if metadata matches a filter. */
export function matchesFilter(meta: AssetMetadata, filter: AssetFilter): boolean {
  if (filter.kind && meta.kind !== filter.kind) return false;
  if (filter.tag && !meta.tags.includes(filter.tag)) return false;
  if (filter.mimeType && meta.mimeType !== filter.mimeType) return false;
  if (filter.minSize !== undefined && meta.sizeBytes < filter.minSize) return false;
  if (filter.maxSize !== undefined && meta.sizeBytes > filter.maxSize) return false;
  return true;
}
