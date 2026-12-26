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

/** Return the `id` of the latest `event.log.compacted` entry in `log`, if any. */
export function latestCompactedEventId(log: readonly ResolvedEvent[]): string | undefined {
  for (let i = log.length - 1; i >= 0; i--) {
    const ev = log[i];
    if (ev?.type === 'event.log.compacted' && typeof ev.id === 'string' && ev.id.length > 0) {
      return ev.id;
    }
  }
  return undefined;
}

/**
 * Apply one live `event.log.compacted` event to a cursor state, idempotently
 * skipping if `eventId` matches `lastCompactedEventId`.
 */
export function applyCompactionToCursor(
  cursor: number,
  lastCompactedEventId: string | undefined,
  droppedCount: number,
  eventId?: string,
): { cursor: number; lastCompactedEventId?: string; applied: boolean } {
  if (droppedCount <= 0) {
    return { cursor, lastCompactedEventId, applied: false };
  }
  if (eventId && lastCompactedEventId === eventId) {
    return { cursor, lastCompactedEventId, applied: false };
  }
  return {
    cursor: Math.max(0, cursor - droppedCount),
    lastCompactedEventId: eventId && eventId.length > 0 ? eventId : lastCompactedEventId,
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
      if (typeof ev.id === 'string' && ev.id.length > 0) newestId = ev.id;
      break;
    }
  }

  if (newestIdx === -1) {
    if (cursor > log.length) {
      return { cursor: log.length, lastCompactedEventId, changed: true };
    }
    return { cursor, lastCompactedEventId, changed: false };
  }

  // Latest compaction already accounted for?
  if (lastCompactedEventId !== undefined && newestId === lastCompactedEventId) {
    if (cursor > log.length) {
      return { cursor: log.length, lastCompactedEventId, changed: true };
    }
    return { cursor, lastCompactedEventId, changed: false };
  }

  // Locate watermark position if still present in `log`.
  let lastIdx = -1;
  if (lastCompactedEventId !== undefined) {
    for (let i = newestIdx; i >= 0; i--) {
      const ev = log[i];
      if (ev?.type === 'event.log.compacted' && ev.id === lastCompactedEventId) {
        lastIdx = i;
        break;
      }
    }
  }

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
      if (typeof ev.id === 'string' && ev.id.length > 0) {
        appliedNewestId = ev.id;
      }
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
