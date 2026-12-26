// combat-timeline.ts — read-only, presentation-only projection of C2 combat state.
//
// Dependency purity: sidecar MUST NOT import @ai-rpg-engine/modules. This helper
// reads `world.modules['combat-c2']` structurally as pure JSON matching
// CombatC2ModuleState (v4.2.0 contracts §3.4), sanitizes and quantizes all
// numbers for the wire, never mutates WorldState, and is never included in
// stateHash or canonicalStateHash.

import type { ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import type {
  CombatTimelineBrokenWire,
  CombatTimelineInterruptedWire,
  CombatTimelineShieldWire,
  CombatTimelineSummary,
  CombatTimelineTelegraphWire,
} from './protocol.js';
import { quantize } from './serializer.js';

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function safeNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const q = quantize(value);
  return typeof q === 'number' && Number.isFinite(q) ? q : fallback;
}

function safeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

/**
 * Project a sanitized, quantized, read-only {@link CombatTimelineSummary} from
 * `world.modules['combat-c2']` (and optional turn `events`).
 *
 * Pure and side-effect-free: never mutates `world` or `events`, rejects
 * prototype-pollution keys, and always returns freshly allocated JSON-safe
 * objects/arrays in deterministic sorted key order.
 */
export function projectCombatTimeline(
  world: WorldState,
  events?: readonly ResolvedEvent[],
): CombatTimelineSummary {
  const modules = isPlainRecord(world?.modules) ? world.modules : undefined;
  const rawC2 = modules && Object.hasOwn(modules, 'combat-c2') ? modules['combat-c2'] : undefined;
  const c2 = isPlainRecord(rawC2) ? rawC2 : undefined;

  const activeTelegraphs: Record<string, CombatTimelineTelegraphWire> = {};
  if (c2 && isPlainRecord(c2.activeTelegraphs)) {
    const src = c2.activeTelegraphs;
    for (const key of Object.keys(src).sort()) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = src[key];
      if (!isPlainRecord(rec)) continue;
      const entry: CombatTimelineTelegraphWire = {
        intentId: safeString(rec.intentId, key),
        actorId: safeString(rec.actorId),
        label: safeString(rec.label),
        targetIds: safeStringArray(rec.targetIds),
        countdown: safeNumber(rec.countdown, 0),
        interruptTags: safeStringArray(rec.interruptTags),
      };
      if (typeof rec.damageMultiplierQ === 'number' && Number.isFinite(rec.damageMultiplierQ)) {
        entry.damageMultiplierQ = safeNumber(rec.damageMultiplierQ);
      }
      activeTelegraphs[key] = entry;
    }
  }

  const interruptedTelegraphs: CombatTimelineInterruptedWire[] = [];
  const seenInterrupted = new Set<string>();
  const pushInterrupted = (item: CombatTimelineInterruptedWire): void => {
    const sig = `${item.intentId}\0${item.targetId}\0${item.tick}`;
    if (seenInterrupted.has(sig)) return;
    seenInterrupted.add(sig);
    interruptedTelegraphs.push(item);
  };

  if (c2 && Array.isArray(c2.interruptedTelegraphs)) {
    for (const rec of c2.interruptedTelegraphs) {
      if (!isPlainRecord(rec)) continue;
      pushInterrupted({
        intentId: safeString(rec.intentId),
        targetId: safeString(rec.targetId),
        byActorId: safeString(rec.byActorId),
        label: safeString(rec.label),
        matchedTag: safeString(rec.matchedTag),
        tick: safeNumber(rec.tick, 0),
      });
    }
  }

  if (events) {
    for (const event of events) {
      if (event.type !== 'combat.intent.interrupted') continue;
      if (!isPlainRecord(event.payload)) continue;
      pushInterrupted({
        intentId: safeString(event.payload.intentId),
        targetId: safeString(event.payload.targetId),
        byActorId: safeString(event.payload.byActorId),
        label: safeString(event.payload.label),
        matchedTag: safeString(event.payload.matchedTag),
        tick: safeNumber(event.tick, 0),
      });
    }
  }

  const shieldStates: Record<string, CombatTimelineShieldWire> = {};
  if (c2 && isPlainRecord(c2.shieldStates)) {
    const src = c2.shieldStates;
    for (const key of Object.keys(src).sort()) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = src[key];
      if (!isPlainRecord(rec)) continue;
      shieldStates[key] = {
        current: safeNumber(rec.current, 0),
        max: safeNumber(rec.max, 0),
        weaknesses: safeStringArray(rec.weaknesses),
      };
    }
  }

  const brokenEntities: Record<string, CombatTimelineBrokenWire> = {};
  if (c2 && isPlainRecord(c2.brokenEntities)) {
    const src = c2.brokenEntities;
    for (const key of Object.keys(src).sort()) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = src[key];
      if (!isPlainRecord(rec)) continue;
      brokenEntities[key] = {
        stunTurnsRemaining: safeNumber(rec.stunTurnsRemaining, 0),
        brokenAtTick: safeNumber(rec.brokenAtTick, 0),
        restoreShieldTo: safeNumber(rec.restoreShieldTo, 0),
      };
    }
  }

  return {
    activeTelegraphs,
    interruptedTelegraphs,
    shieldStates,
    brokenEntities,
  };
}
