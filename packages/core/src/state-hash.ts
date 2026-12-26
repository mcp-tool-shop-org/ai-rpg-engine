// Canonical world-state hash — sorted keys, quantized numbers.
// Additive to the sidecar's cross-language wire digest (`canonicalStateHash`
// in `@ai-rpg-engine/sidecar`, which hashes scaled integers and throws on
// non-finite values): this is the core-local identity check hosts can run
// without taking a sidecar dependency.

import { sha256Hex } from './sha256.js';
import {
  DIGEST_SCALE,
  StateDigestError,
  escapeDiagnosticText,
  roundHalfAwayFromZero,
} from './state-digest.js';
import type { WorldState } from './types.js';

/** Decimal places kept for non-integers. Matches sidecar WIRE_PRECISION. */
export const STATE_HASH_PRECISION = 6;

function canonicalizeNode(value: unknown, path: string, ancestors: Set<object>): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Number.isInteger(value)) return Object.is(value, -0) ? 0 : value;
    const scaled = value * DIGEST_SCALE;
    if (!Number.isFinite(scaled) || Math.abs(scaled) > Number.MAX_SAFE_INTEGER) {
      return Object.is(value, -0) ? 0 : value;
    }
    const quantized = roundHalfAwayFromZero(scaled) / DIGEST_SCALE;
    return Object.is(quantized, -0) ? 0 : quantized;
  }
  if (value !== null && typeof value === 'object') {
    if (ancestors.has(value)) {
      const safePath = escapeDiagnosticText(path, 96);
      throw new StateDigestError(
        'CIRCULAR_REFERENCE',
        path,
        `JSON-structure rule (CIRCULAR_REFERENCE): circular reference at ${safePath} cannot be hashed`,
      );
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item, i) => canonicalizeNode(item, `${path}[${i}]`, ancestors));
      }
      const src = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) {
        const v = src[k];
        if (v === undefined) continue;
        out[k] = canonicalizeNode(v, `${path}.${k}`, ancestors);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}

/**
 * Quantize + sort keys so the same world hashes the same regardless of
 * insertion order. Uses `roundHalfAwayFromZero` from `./state-digest.js` for
 * symmetric half-tie quantization and guards scaled safe-integer overflow
 * while normalizing non-finite numbers to `null` for total hashing (F-273fc84c).
 * Tracks active ancestors so cycles fail clearly with `StateDigestError` while
 * shared DAG references remain valid (F-71d1e983).
 */
export function canonicalizeForHash(value: unknown): unknown {
  return canonicalizeNode(value, '$', new Set<object>());
}

/**
 * Deterministic identity of a world: sha256 of canonical JSON, truncated to
 * 32 hex chars. Computes a core-local hash over `WorldState` without taking
 * a `@ai-rpg-engine/sidecar` dependency.
 */
export function stateHash(world: WorldState): string {
  return sha256Hex(JSON.stringify(canonicalizeForHash(world))).slice(0, 32);
}

/** Descriptive alias for {@link stateHash} over core world state. */
export const worldStateHash = stateHash;

/**
 * @deprecated Scheduled for removal in the next major/minor break to avoid name
 * collision with `@ai-rpg-engine/sidecar`'s `canonicalStateHash` (which hashes
 * scaled integers under strict cross-language wire validation). Use
 * {@link stateHash} or {@link worldStateHash} for core world-state hashing.
 */
export const canonicalStateHash = stateHash;
