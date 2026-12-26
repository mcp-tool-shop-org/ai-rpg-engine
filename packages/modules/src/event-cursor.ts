// event-cursor.ts — eventLog compaction cursor rebasing (F-2606b318).
//
// Modules scanning `world.eventLog` via a persisted index cursor (`world-tick`,
// `encounter-spawn`, `hazard-interpreter`) listen to `event.log.compacted` live
// AND carry a fallback check for compactions that ran without listeners (such as
// `Engine.serialize()` compacting a detached snapshot clone).
//
// Tracking `lastCompactedEventId` ensures each `event.log.compacted` entry's
// `droppedCount` is subtracted AT MOST ONCE — never double-subtracting earlier
// compactions still present in `world.eventLog` and never rewinding into
// already-processed history.

import type { ResolvedEvent } from '@ai-rpg-engine/core';

/**
 * Matches current synthetic watermarks (`tick:<t>:idx:<i>:drop:<d>:prev:<p>:fp:<f>`),
 * optional live un-logged tokens (`:live:<n>`), and legacy watermarks
 * (`tick:<t>:idx:<i>:drop:<d>`) for persisted save compatibility.
 */
const SYNTHETIC_COMPACT_RE =
  /^tick:([^:]+):idx:(\d+):drop:([^:]+)(?::prev:([^:]+):fp:([^:]+))?(?::live:(\d+))?$/;

type LiveLogTokenState = {
  seq: number;
  tokens: WeakMap<ResolvedEvent, number>;
};

const liveTokensByLog = new WeakMap<readonly ResolvedEvent[], LiveLogTokenState>();
const detachedLiveTokens: LiveLogTokenState = { seq: 0, tokens: new WeakMap() };

function getLiveCompactionToken(
  ev: ResolvedEvent,
  log?: readonly ResolvedEvent[],
): number {
  let state: LiveLogTokenState;
  if (log) {
    let existing = liveTokensByLog.get(log);
    if (!existing) {
      existing = { seq: 0, tokens: new WeakMap() };
      liveTokensByLog.set(log, existing);
    }
    state = existing;
  } else {
    state = detachedLiveTokens;
  }
  let token = state.tokens.get(ev);
  if (token === undefined) {
    token = ++state.seq;
    state.tokens.set(ev, token);
  }
  return token;
}

function canonicalSyntheticWatermark(watermark: string): string {
  const match = SYNTHETIC_COMPACT_RE.exec(watermark);
  if (!match || match[6] === undefined) return watermark;
  return watermark.slice(0, watermark.length - `:live:${match[6]}`.length);
}

export type CompactionCursorContext = {
  /** Full compaction event (used to compute a fallback watermark when `eventId` is absent). */
  event?: ResolvedEvent;
  /** Index of the compaction event in `log`, if already known. */
  index?: number;
  /** Event log containing the compaction event (for index resolution & boundary fingerprinting). */
  log?: readonly ResolvedEvent[];
};

function fnv1aHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function stablePayloadFingerprint(ev: ResolvedEvent): string {
  const payload = ev.payload ?? {};
  const keys = Object.keys(payload).sort();
  const parts: string[] = [`a=${ev.actorId ?? ''}`];
  for (const k of keys) {
    const v = payload[k];
    parts.push(`${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`);
  }
  return fnv1aHex(parts.join('|'));
}

function boundaryPrevFingerprint(log: readonly ResolvedEvent[] | undefined, index: number): string {
  if (!log || index <= 0) return 'START';
  const prev = log[index - 1];
  if (!prev) return 'START';
  if (typeof prev.id === 'string' && prev.id.length > 0) {
    return `id_${fnv1aHex(prev.id)}`;
  }
  return `ev_${fnv1aHex(`${prev.type}@${prev.tick}|${stablePayloadFingerprint(prev)}`)}`;
}

function compactionEventId(
  ev: ResolvedEvent,
  index: number,
  log?: readonly ResolvedEvent[],
): string {
  if (typeof ev.id === 'string' && ev.id.length > 0) return ev.id;
  const dropped =
    typeof ev.payload?.droppedCount === 'number' && ev.payload.droppedCount > 0
      ? ev.payload.droppedCount
      : 0;
  const prevFp = boundaryPrevFingerprint(log, index);
  const selfFp = stablePayloadFingerprint(ev);
  return `tick:${ev.tick}:idx:${index}:drop:${dropped}:prev:${prevFp}:fp:${selfFp}`;
}

function findWatermarkIndex(
  log: readonly ResolvedEvent[],
  newestIdx: number,
  lastCompactedEventId: string,
): number {
  for (let i = newestIdx; i >= 0; i--) {
    const ev = log[i];
    if (ev?.type === 'event.log.compacted' && compactionEventId(ev, i, log) === lastCompactedEventId) {
      return i;
    }
  }
  const match = SYNTHETIC_COMPACT_RE.exec(lastCompactedEventId);
  if (!match) return -1;
  const [, tickStr, idxStr, dropStr, prevFp, selfFp] = match;
  const origIdx = Number(idxStr);
  for (let i = Math.min(newestIdx, origIdx - 1); i >= 0; i--) {
    const ev = log[i];
    if (ev?.type !== 'event.log.compacted') continue;
    if (typeof ev.id === 'string' && ev.id.length > 0) continue;
    const dropped =
      typeof ev.payload?.droppedCount === 'number' && ev.payload.droppedCount > 0
        ? ev.payload.droppedCount
        : 0;
    if (String(ev.tick) !== tickStr || String(dropped) !== dropStr) continue;
    if (selfFp !== undefined && stablePayloadFingerprint(ev) !== selfFp) continue;
    if (prevFp !== undefined && prevFp !== 'START' && i > 0 && boundaryPrevFingerprint(log, i) !== prevFp) {
      continue;
    }
    return i;
  }
  return -1;
}

/** Return the `id` (or stable fallback watermark) of the latest `event.log.compacted` entry in `log`, if any. */
export function latestCompactedEventId(log: readonly ResolvedEvent[]): string | undefined {
  for (let i = log.length - 1; i >= 0; i--) {
    const ev = log[i];
    if (ev?.type === 'event.log.compacted') {
      return compactionEventId(ev, i, log);
    }
  }
  return undefined;
}

type ResolvedLiveWatermark = {
  watermark: string;
  inLogByRef: boolean;
};

function resolveLiveWatermark(
  _droppedCount: number,
  eventId?: string,
  context?: CompactionCursorContext,
): ResolvedLiveWatermark | undefined {
  if (typeof eventId === 'string' && eventId.length > 0) {
    return { watermark: eventId, inLogByRef: true };
  }
  const ev = context?.event;
  if (!ev) return undefined;
  if (typeof ev.id === 'string' && ev.id.length > 0) {
    return { watermark: ev.id, inLogByRef: true };
  }

  const log = context?.log;
  let index = context?.index;
  let inLogByRef = false;
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
    inLogByRef = Boolean(log && log[index] === ev);
  } else if (log) {
    index = -1;
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i] === ev) {
        index = i;
        inLogByRef = true;
        break;
      }
    }
    if (index === -1) index = log.length;
  } else {
    index = 0;
  }
  const base = compactionEventId(ev, index, log);
  if (inLogByRef) return { watermark: base, inLogByRef: true };
  // Event is not yet in `log` by object reference (e.g. emitted before append or
  // detached). Attach a monotonic per-log live token so repeated id-less
  // compactions with identical `(tick, droppedCount)` never collide with an
  // older entry in `log` or with each other, while `syncCursorWithCompactions`
  // and post-append `applyCompactionToCursor` strip `:live:<n>` when matching
  // the appended log entry (F-77dd56be, F-ca5cf1f5).
  return { watermark: `${base}:live:${getLiveCompactionToken(ev, log)}`, inLogByRef: false };
}

/**
 * Apply one live `event.log.compacted` event to a cursor state, idempotently
 * skipping if the resolved event watermark matches `lastCompactedEventId`.
 *
 * Live listeners should pass `{ event, log: world.eventLog }` in `context` so
 * id-less compaction events record the exact same boundary-disambiguated
 * watermark that `syncCursorWithCompactions` computes (F-0ea3776a / F-9841f721).
 */
export function applyCompactionToCursor(
  cursor: number,
  lastCompactedEventId: string | undefined,
  droppedCount: number,
  eventId?: string,
  context?: CompactionCursorContext,
): { cursor: number; lastCompactedEventId?: string; applied: boolean } {
  if (droppedCount <= 0) {
    return { cursor, lastCompactedEventId, applied: false };
  }
  const resolved = resolveLiveWatermark(droppedCount, eventId, context);
  const watermark = resolved?.watermark;
  if (
    watermark &&
    lastCompactedEventId !== undefined &&
    (lastCompactedEventId === watermark ||
      (resolved.inLogByRef && canonicalSyntheticWatermark(lastCompactedEventId) === watermark))
  ) {
    return { cursor, lastCompactedEventId, applied: false };
  }
  return {
    cursor: Math.max(0, cursor - droppedCount),
    lastCompactedEventId: watermark ?? lastCompactedEventId,
    applied: true,
  };
}

/**
 * Reconcile a persisted `eventLog` cursor against any unapplied
 * `event.log.compacted` entries in `log`.
 *
 * - Only sums `droppedCount` from compaction events occurring strictly AFTER
 *   `lastCompactedEventId` (or all compactions in `log` if that watermark event
 *   itself was already dropped by a newer compaction).
 * - Preserves backward compatibility with legacy saves lacking
 *   `lastCompactedEventId`: when `cursor <= log.length`, only compactions at
 *   index `>= cursor` are treated as unapplied.
 * - If `cursor > log.length` with zero unapplied compactions (e.g., manual
 *   truncation), clamps `cursor` to `log.length` instead of rewinding to 0.
 */
export function syncCursorWithCompactions(
  log: readonly ResolvedEvent[],
  cursor: number,
  lastCompactedEventId: string | undefined,
): { cursor: number; lastCompactedEventId?: string; changed: boolean } {
  // Locate the newest compaction in `log` (fast no-op when none exist and cursor is in bounds).
  let newestIdx = -1;
  let newestId: string | undefined;
  for (let i = log.length - 1; i >= 0; i--) {
    const ev = log[i];
    if (ev?.type === 'event.log.compacted') {
      newestIdx = i;
      newestId = compactionEventId(ev, i, log);
      break;
    }
  }

  if (newestIdx === -1) {
    if (cursor > log.length) {
      return { cursor: log.length, lastCompactedEventId, changed: true };
    }
    return { cursor, lastCompactedEventId, changed: false };
  }

  const canonicalLastId =
    lastCompactedEventId !== undefined
      ? canonicalSyntheticWatermark(lastCompactedEventId)
      : undefined;

  // Latest compaction already accounted for?
  if (canonicalLastId !== undefined && newestId === canonicalLastId) {
    if (cursor > log.length) {
      return { cursor: log.length, lastCompactedEventId, changed: true };
    }
    return { cursor, lastCompactedEventId, changed: false };
  }

  // Locate watermark position if still present in `log`.
  const lastIdx =
    canonicalLastId !== undefined
      ? findWatermarkIndex(log, newestIdx, canonicalLastId)
      : -1;

  let scanStart: number;
  if (lastIdx !== -1) {
    scanStart = lastIdx + 1;
  } else if (lastCompactedEventId !== undefined) {
    // Earlier watermark compaction was itself dropped by a newer compaction;
    // every compaction event still remaining in `log` is strictly newer.
    scanStart = 0;
  } else {
    // Legacy save with no watermark: if cursor overshot log.length, scan all;
    // otherwise only count compactions at or after cursor so already-processed
    // historical compactions are never double-subtracted.
    scanStart = cursor > log.length ? 0 : cursor;
  }

  let unappliedDropped = 0;
  let appliedNewestId = lastCompactedEventId;
  for (let i = scanStart; i <= newestIdx; i++) {
    const ev = log[i];
    if (
      ev?.type === 'event.log.compacted' &&
      typeof ev.payload?.droppedCount === 'number' &&
      ev.payload.droppedCount > 0
    ) {
      unappliedDropped += ev.payload.droppedCount;
      appliedNewestId = compactionEventId(ev, i, log);
    }
  }

  if (unappliedDropped > 0) {
    return {
      cursor: Math.min(log.length, Math.max(0, cursor - unappliedDropped)),
      lastCompactedEventId: appliedNewestId,
      changed: true,
    };
  }

  if (cursor > log.length) {
    return {
      cursor: log.length,
      lastCompactedEventId: newestId ?? lastCompactedEventId,
      changed: true,
    };
  }

  return { cursor, lastCompactedEventId, changed: false };
}
