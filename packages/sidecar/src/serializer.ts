// serializer.ts — ONE serializer. A snapshot is a delta from empty.
//
// Quake 3's shape (Sanglard, 2012): the full-state message is produced by the
// same code that produces incremental updates, run against an empty baseline.
// One code path means snapshot and stream CANNOT diverge — which is the bug this
// design exists to make impossible, not merely unlikely.
//
// The other half is quantization (charter §3.2, Overwatch): values crossing a
// process boundary are quantized so the boundary itself cannot introduce float
// drift between what the sim computed and what the client renders.

import { createHash } from 'node:crypto';
import type { SnapshotView, StatePatch, WireEvent } from './protocol.js';
import {
  assertAsciiKey,
  assertJsonRuntimeValue,
  assertValidDigestString,
  DIGEST_SCALE,
  escapeDiagnosticText,
  roundHalfAwayFromZero,
  sanitizeDiagnosticMessage,
  scaleDigestNumber,
  StateDigestError,
  validateDigestState,
  validateJsonState,
  WIRE_PRECISION,
  type DigestValidationOptions,
  type ResolvedEvent,
  type StateDigestErrorCode,
  type WorldState,
} from '@ai-rpg-engine/core';

export {
  WIRE_PRECISION,
  DIGEST_SCALE,
  StateDigestError,
  validateDigestState,
  validateJsonState,
  escapeDiagnosticText,
  sanitizeDiagnosticMessage,
  roundHalfAwayFromZero,
  type DigestValidationOptions,
  type StateDigestErrorCode,
};

/** Quantize one value for the wire. Recursive over plain objects and arrays. */
export function quantize(value: unknown): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null; // NaN/Infinity are not JSON values
    if (Number.isInteger(value)) return Object.is(value, -0) ? 0 : value;
    return roundHalfAwayFromZero(value * DIGEST_SCALE) / DIGEST_SCALE;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const elem = value[i];
      out[i] = elem === undefined ? null : quantize(elem);
    }
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined) continue; // matches JSON.stringify, and the hash
      out[k] = quantize(v);
    }
    return out;
  }
  return value;
}

/**
 * Structural diff, producing the patch list that turns `before` into `after`.
 *
 * Recursion is bounded by `maxDepth`: past it, the whole subtree is emitted as
 * one `set`. That is a correctness-preserving fallback (a coarser patch is still
 * a correct patch) and it bounds the work a pathological state could demand.
 */
export function diffState(before: unknown, after: unknown, maxDepth = 12): StatePatch[] {
  const patches: StatePatch[] = [];
  walk(before, after, [], patches, maxDepth);
  return patches;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function walk(
  before: unknown,
  after: unknown,
  path: (string | number)[],
  out: StatePatch[],
  depthLeft: number,
): void {
  if (before === after) return;

  if (after === undefined) {
    out.push({ op: 'remove', path: [...path] });
    return;
  }

  // eventLog is append-only (engine contract). Clients already receive the new
  // events on `sim/tick` and can `replay` a window; a wholesale SET of the log
  // on every tick is O(N) on the wire and will eventually exceed the reader's
  // 16 MiB ceiling. Emit only the new tail so the incremental patch is O(k).
  if (Array.isArray(before) && Array.isArray(after) && path.length === 1 && path[0] === 'eventLog') {
    if (after.length >= before.length) {
      for (let i = before.length; i < after.length; i++) {
        out.push({ op: 'set', path: [...path, i], value: quantize(after[i]) });
      }
      return;
    }
    out.push({ op: 'set', path: [...path], value: quantize(after) });
    return;
  }

  // Other arrays are replaced wholesale. Element-wise array patching needs
  // stable identity the engine's arrays do not carry (a tag list is a set), and
  // a wrong guess about identity is a rendering bug that looks like a sim bug.
  if (depthLeft <= 0 || Array.isArray(before) !== Array.isArray(after) || Array.isArray(after)) {
    if (!deepEqual(before, after)) out.push({ op: 'set', path: [...path], value: quantize(after) });
    return;
  }

  if (!isPlainObject(before) || !isPlainObject(after)) {
    if (!deepEqual(before, after)) out.push({ op: 'set', path: [...path], value: quantize(after) });
    return;
  }

  // Sorted key order so the SAME state change always produces the SAME patch
  // list. Byte-identical replay through the wire depends on it.
  // F-60f7dc1e: check own properties only so inherited Object.prototype keys
  // (e.g. `toString`, `constructor`) never suppress removals or leak functions.
  for (const key of Object.keys(before).sort()) {
    if (!Object.hasOwn(after, key) || after[key] === undefined) {
      out.push({ op: 'remove', path: [...path, key] });
    }
  }
  for (const key of Object.keys(after).sort()) {
    if (after[key] === undefined) continue;
    const prev = Object.hasOwn(before, key) ? before[key] : undefined;
    walk(prev, after[key], [...path, key], out, depthLeft - 1);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(quantize(a)) === JSON.stringify(quantize(b));
}

/**
 * A full snapshot: the delta from an EMPTY baseline.
 *
 * This is not "like" the incremental path — it IS the incremental path, called
 * with `{}`. There is deliberately no separate snapshot serializer to keep in
 * sync, because keeping two serializers in sync is the failure mode.
 */
export function snapshotDelta(state: WorldState | unknown): StatePatch[] {
  return diffState({}, state);
}

/**
 * Project a world onto a snapshot view. SNAPSHOT and incremental ticks share
 * this so a session that omitted `eventLog` (or scoped `collections`) never
 * has a later tick assume the client holds the omitted keys.
 */
export function projectState(state: unknown, view: SnapshotView = {}): unknown {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return state;
  const src = state as Record<string, unknown>;
  let out: Record<string, unknown>;
  if (view.collections && view.collections.length > 0) {
    out = {};
    for (const key of view.collections) {
      if (Object.hasOwn(src, key) && src[key] !== undefined) out[key] = src[key];
    }
  } else {
    out = { ...src };
  }
  if (view.omitEventLog) delete out.eventLog;
  return out;
}

/** Maximum array length accepted on wire patch writes (matches sidecar_client.gd). */
export const MAX_PATCH_ARRAY_SIZE = 65536;

function isForbiddenPatchKey(key: string | number): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function toPatchArrayIndex(key: string | number): number {
  let idx: number;
  if (typeof key === 'number') {
    if (!Number.isSafeInteger(key)) return -1;
    idx = key;
  } else if (typeof key === 'string') {
    if (!/^\d+$/.test(key) || key.length > 9) return -1;
    idx = Number(key);
  } else {
    return -1;
  }
  if (!Number.isSafeInteger(idx) || idx < 0 || idx >= MAX_PATCH_ARRAY_SIZE) return -1;
  return idx;
}

/** Apply patches. The client's half — and what the conformance harness uses. */
export function applyPatches(target: unknown, patches: readonly StatePatch[]): unknown {
  let root: unknown = target;
  for (const patch of patches) {
    if (patch.path.length === 0) {
      root = patch.op === 'set' ? patch.value : undefined;
      continue;
    }
    const parent = resolveParent(root, patch.path);
    if (parent === null || typeof parent !== 'object') continue;
    const key = patch.path[patch.path.length - 1];
    const propKey = String(key);
    // Prototype-chain keys are never valid state keys on wire patches (F-cd1d0dc3).
    if (
      isForbiddenPatchKey(key) ||
      propKey === '__proto__' ||
      propKey === 'constructor' ||
      propKey === 'prototype'
    ) {
      continue;
    }
    if (patch.op === 'remove') {
      if (Array.isArray(parent)) {
        const idx =
          typeof key === 'number'
            ? key
            : typeof key === 'string' && /^\d+$/.test(key) && key.length <= 15
              ? Number(key)
              : -1;
        if (Number.isSafeInteger(idx) && idx >= 0 && idx < parent.length) {
          parent.splice(idx, 1);
        }
      } else if (Object.hasOwn(parent, propKey)) {
        Reflect.deleteProperty(parent, propKey);
      }
    } else if (Array.isArray(parent)) {
      const idx = toPatchArrayIndex(key);
      if (idx < 0) continue;
      while (parent.length < idx) parent.push(null);
      parent[idx] = patch.value;
    } else {
      Object.defineProperty(parent, propKey, {
        value: patch.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return root;
}

function resolveParent(root: unknown, path: readonly (string | number)[]): unknown {
  let node = root;
  for (let i = 0; i < path.length - 1; i++) {
    if (node === null || typeof node !== 'object') return undefined;
    const key = path[i];
    const propKey = String(key);
    // Patches arrive over the wire, so the path is not trusted. Refuse all
    // prototype-chain keys (`__proto__`, `constructor`, `prototype`) and bound
    // array indices by MAX_PATCH_ARRAY_SIZE (F-cd1d0dc3).
    if (
      isForbiddenPatchKey(key) ||
      propKey === '__proto__' ||
      propKey === 'constructor' ||
      propKey === 'prototype'
    ) {
      return undefined;
    }
    if (Array.isArray(node)) {
      const idx = toPatchArrayIndex(key);
      if (idx < 0) return undefined;
      let next = idx < node.length ? node[idx] : undefined;
      if (next === undefined || next === null) {
        next = typeof path[i + 1] === 'number' ? [] : {};
        while (node.length < idx) node.push(null);
        node[idx] = next;
      }
      node = next;
      continue;
    }
    let next = Object.hasOwn(node, propKey)
      ? (node as Record<string, unknown>)[propKey]
      : undefined;
    if (next === undefined) {
      // Create the missing container. The NEXT segment's type decides which:
      // a numeric key means an array. Without this, applying a snapshot delta to
      // `{}` would drop every nested path.
      next = typeof path[i + 1] === 'number' ? [] : {};
      Object.defineProperty(node, propKey, {
        value: next,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    node = next;
  }
  return node;
}

/**
 * The per-tick state hash clients use to DETECT staleness (charter §3.3).
 *
 * Computed over the quantized state, so the hash is reproducible rather than a
 * function of pre-quantization float noise — a staleness detector that always
 * fires is the same as none.
 *
 * ⚠ REPRODUCIBLE BY A JAVASCRIPT CLIENT, AND ONLY BY ONE. This function's earlier
 * comment said "the hash a client can recompute from what it received matches the
 * hash the server sent", full stop. C4 measured that against a real non-JS client
 * and it is false, for two independent reasons, both in `JSON.stringify`:
 *
 *   1. KEY ORDER is insertion order here. Godot's `JSON.stringify` sorts keys
 *      alphabetically, so the same object serializes to different bytes.
 *   2. NUMBER FORM. Godot's JSON parser produces a float for every number, and
 *      re-serializes `5` as `5.0`.
 *
 * Measured on Godot 4.7.stable: `{"tick":5,...}` round-trips to
 * `{"flag":true,...,"tick":5.0}` — different key order AND a different number
 * literal, hence a different sha256.
 *
 * So a non-JS client cannot verify its own mirror against this value. What it CAN
 * do, and what `ai-rpg-stage` does, is verify its POSITION: request a snapshot and
 * require the server's reported tick and hash to equal the tick and hash the client
 * recorded for where it believes it is. That fires on real client drift — a missed
 * delta leaves the client's tick behind — without needing to reproduce these bytes.
 *
 * A canonical, cross-language hash (sorted keys, normalized number form) would let
 * ANY client verify its mirror directly. It is a determinism-visible addition to a
 * shipped wire and was ANDON'd rather than slipped into C4.
 *
 * DIRECTOR'S RULING (2026-07-29): the JS hash is NEVER replaced. The second,
 * capability-negotiated hash is {@link canonicalStateHash} — sorted keys and
 * normalized numbers, requested at `initialize` as `canonicalHashes`.
 */
export function stateHash(state: WorldState | unknown): string {
  return createHash('sha256').update(JSON.stringify(quantize(state))).digest('hex').slice(0, 32);
}

/**
 * Canonical pre-image JSON for cross-language state digests (v2).
 *
 * Every number is scaled by 1e6 in IEEE-754 binary64, rounded half away from
 * zero, and formatted as plain decimal integer digits (`-0` writes as `0`),
 * bypassing float-to-text formatting in every language. Object keys must be
 * ASCII, `null` keys are retained, arrays walk by index (mapping holes to
 * `null`), NUL / lone surrogates and non-JSON runtime types are refused, and
 * keys are sorted lexicographically by code unit order.
 */
export function canonicalJson(value: unknown): string {
  return writeCanonical(value, '$');
}

function writeCanonical(value: unknown, path: string): string {
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  assertJsonRuntimeValue(value, path);
  if (typeof value === 'number') {
    return String(scaleDigestNumber(value, path));
  }
  if (typeof value === 'string') {
    assertValidDigestString(value, path);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const elem = value[i];
      items[i] = elem === undefined ? 'null' : writeCanonical(elem, `${path}[${i}]`);
    }
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const rawKeys = Object.keys(obj);
    for (const k of rawKeys) assertAsciiKey(k, path);
    const keys = rawKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${writeCanonical(v, `${path}.${k}`)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/**
 * Capability-negotiated cross-language hash. SHA-256 of {@link canonicalJson},
 * hex-truncated to 32 like {@link stateHash}. Requested as
 * `capabilities.canonicalHashes`; never a replacement for `stateHash`.
 */
export function canonicalStateHash(state: WorldState | unknown): string {
  return createHash('sha256').update(canonicalJson(state), 'utf8').digest('hex').slice(0, 32);
}

/** A `ResolvedEvent` on the wire: quantized, key-ordered, undefined-free. */
export function toWireEvent(event: ResolvedEvent & { _channel?: string; _filtered?: boolean }): WireEvent {
  const wire: WireEvent = {
    id: event.id,
    tick: event.tick,
    type: event.type,
    payload: (quantize(event.payload ?? {}) ?? {}) as Record<string, unknown>,
  };
  if (event.actorId !== undefined) wire.actorId = event.actorId;
  if (event.targetIds !== undefined) wire.targetIds = [...event.targetIds];
  if (event.tags !== undefined) wire.tags = [...event.tags];
  if (event.visibility !== undefined) wire.visibility = event.visibility;
  if (event.presentation !== undefined) {
    wire.presentation = quantize(event.presentation) as Record<string, unknown>;
  }
  if (event.causedBy !== undefined) wire.causedBy = event.causedBy;
  if (event._channel !== undefined) wire._channel = event._channel;
  if (event._filtered !== undefined) wire._filtered = event._filtered;
  return wire;
}
