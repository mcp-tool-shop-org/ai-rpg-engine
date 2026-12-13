// Canonical world-state hash — sorted keys, quantized numbers.
// Additive to the sidecar's legacy JS-insertion-order wire hash (Director
// ruling 2026-07-29): this is the cross-language identity check hosts can
// run without taking a sidecar dependency.

import { sha256Hex } from './sha256.js';
import type { WorldState } from './types.js';

/** Decimal places kept for non-integers. Matches sidecar WIRE_PRECISION. */
export const STATE_HASH_PRECISION = 6;

/** Quantize + sort keys so the same world hashes the same regardless of insertion order. */
export function canonicalizeForHash(value: unknown): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Number.isInteger(value)) return Object.is(value, -0) ? 0 : value;
    const factor = 10 ** STATE_HASH_PRECISION;
    const quantized = Math.round(value * factor) / factor;
    return Object.is(quantized, -0) ? 0 : quantized;
  }
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      const v = src[k];
      if (v === undefined) continue;
      out[k] = canonicalizeForHash(v);
    }
    return out;
  }
  return value;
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
 * @deprecated Use {@link stateHash} or {@link worldStateHash} for core world state hashing,
 * or `canonicalStateHash` from `@ai-rpg-engine/sidecar` for the cross-language wire digest.
 */
export const canonicalStateHash = stateHash;
