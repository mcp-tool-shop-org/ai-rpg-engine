// Deterministic PRNG — seedable, replayable
// Uses a simple mulberry32 algorithm for reproducibility

import { sha256Bytes } from './sha256.js';

const utf8Encoder = new TextEncoder();

/**
 * Deterministically derive an unsigned 32-bit child seed for a named RNG domain
 * from `(baseSeed, domain)` using pure-JS FIPS 180-4 SHA-256 (zero `node:*`
 * imports). Hashes UTF-8 `${baseSeed}\0${domain}` and returns the unsigned
 * big-endian first 32 bits.
 */
export function deriveDomainSeed(baseSeed: number, domain: string): number {
  const digest = sha256Bytes(utf8Encoder.encode(`${baseSeed}\0${domain}`));
  return new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0, false);
}

/** Structured error shape for RNG misuse (out-of-range / empty input / invalid state). */
export type RngErrorShape = {
  code: 'RNG_RANGE_INVALID' | 'RNG_EMPTY_INPUT' | 'RNG_STATE_INVALID';
  message: string;
  hint: string;
};

export class RngError extends Error {
  readonly code: RngErrorShape['code'];
  readonly hint: string;
  constructor(shape: RngErrorShape) {
    super(shape.message);
    this.name = 'RngError';
    this.code = shape.code;
    this.hint = shape.hint;
  }
}

export class SeededRNG {
  private state: number;

  constructor(seed: number) {
    this.state = seed;
  }

  /** Returns a float in [0, 1) */
  next(): number {
    this.state |= 0;
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /**
   * Returns an integer in [min, max] inclusive.
   *
   * Guards against inverted ranges: a call like int(5, 3) previously consumed an
   * rng draw and returned a value BELOW min (e.g. 4), silently corrupting both
   * the result and the deterministic rng stream. We throw a structured RngError
   * instead — least-surprising for a deterministic engine, since an inverted
   * range is a caller bug, not a recoverable condition, and swapping would hide
   * it. NaN bounds are also rejected.
   */
  int(min: number, max: number): number {
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      throw new RngError({
        code: 'RNG_RANGE_INVALID',
        message: `SeededRNG.int requires finite bounds, got (${min}, ${max}).`,
        hint: 'Pass numeric min/max; check for NaN/undefined upstream.',
      });
    }
    if (min > max) {
      throw new RngError({
        code: 'RNG_RANGE_INVALID',
        message: `SeededRNG.int called with min > max (${min} > ${max}).`,
        hint: 'Ensure min <= max. An inverted range is a caller bug; swap the arguments at the call site.',
      });
    }
    const span = max - min + 1;
    if (!Number.isFinite(span)) {
      throw new RngError({
        code: 'RNG_RANGE_INVALID',
        message: `SeededRNG.int range (${min}, ${max}) overflows finite precision.`,
        hint: 'Pass a narrower min/max range whose span (max - min + 1) is finite.',
      });
    }
    return Math.floor(this.next() * span) + min;
  }

  /** Roll under a value (0-100 scale). Returns true if roll <= target. */
  check(target: number): boolean {
    return this.int(1, 100) <= target;
  }

  /**
   * Pick a random element from a non-empty array.
   * @throws RngError on an empty array — returning undefined would consume an
   * rng draw and propagate undefined into downstream logic.
   */
  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) {
      throw new RngError({
        code: 'RNG_EMPTY_INPUT',
        message: 'SeededRNG.pick called with an empty array.',
        hint: 'Guard the call site so pick() only runs on a non-empty collection.',
      });
    }
    return arr[Math.floor(this.next() * arr.length)];
  }

  /** Get current state for save/restore */
  getState(): number {
    return this.state;
  }

  /** Restore state from save */
  setState(state: number): void {
    if (typeof state !== 'number' || !Number.isFinite(state)) {
      throw new RngError({
        code: 'RNG_STATE_INVALID',
        message: `SeededRNG.setState requires a finite number, got ${String(state)}.`,
        hint: 'Pass a finite numeric state from SeededRNG.getState(); non-finite values would silently reset the PRNG stream to seed 0.',
      });
    }
    this.state = state;
  }
}
