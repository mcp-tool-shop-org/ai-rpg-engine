// movement-gate.ts — Pillar 2A (F-49379bd6) unified movement & gating helper.
//
// Enforces all three zone-entry checks in canonical order across all 4 movement
// sites (traversal-core, combat-core, npc-agency + world-tick, cognition-core):
//   1. Directed edge gate on origin zone: `fromZone.edgeGates?.[toZoneId]`
//   2. Destination zone entry gate: `toZone.entryGate`
//   3. Typed hazard passability: `hazardBlocksEntry(world, toZoneId, actor)`

import type { EntityState, WorldState, ZoneEntryGate, ZoneState } from '@ai-rpg-engine/core';
import { evaluateConditions, type UnmetCondition } from './condition-eval.js';
import { hazardBlocksEntry } from './hazard-interpreter.js';

/** Structural extension so modules compiles cleanly both before and after core-domain lands `edgeGates`. */
export type ZoneStateWithEdgeGates = ZoneState & {
  edgeGates?: Record<string, ZoneEntryGate>;
};

export type ZoneEntryCheckOptions = {
  /** Whether to enforce typed hazard passability ('never' / 'flying-only'). Default: true. */
  enforceHazards?: boolean;
};

export type ZoneEntryWarning = {
  source: 'edge-gate' | 'entry-gate';
  mode: 'soft';
  reason: string;
  unmet: Array<{ type: string; reason: string; unevaluable: boolean }>;
};

export type ZoneEntryCheckResult = {
  allowed: boolean;
  /** Present when `allowed` is false. */
  blockedBy?: 'missing-zone' | 'edge-gate' | 'entry-gate' | 'hazard';
  mode?: 'hard';
  reason?: string;
  hazardName?: string;
  unmet: Array<{ type: string; reason: string; unevaluable: boolean }>;
  /** Soft-gate warnings collected when entry is permitted with warnings. */
  warnings: ZoneEntryWarning[];
};

function mapUnmet(unmet: readonly UnmetCondition[]): Array<{ type: string; reason: string; unevaluable: boolean }> {
  return unmet.map((u) => ({
    type: u.condition.type,
    reason: u.reason,
    unevaluable: u.unevaluable,
  }));
}

function mergeUnmet(
  primary: ReadonlyArray<{ type: string; reason: string; unevaluable: boolean }>,
  secondary: ReadonlyArray<{ type: string; reason: string; unevaluable: boolean }>,
): Array<{ type: string; reason: string; unevaluable: boolean }> {
  const out: Array<{ type: string; reason: string; unevaluable: boolean }> = [];
  const seen = new Set<string>();
  for (const item of [...primary, ...secondary]) {
    const key = `${item.type}\0${item.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Evaluate whether `actor` can move from `fromZoneId` into `toZoneId`.
 *
 * Canonical check order:
 * 1. Target zone exists
 * 2. Destination `toZone.entryGate` + directed `fromZone.edgeGates?.[toZoneId]`
 *    (authored `entryGate.reason` takes priority when both hard-refuse, and
 *    unmet conditions across both are merged/deduplicated so authors and
 *    players see every unmet requirement in one payload)
 * 3. `hazardBlocksEntry(world, toZoneId, actor)` when `enforceHazards !== false`
 */
export function checkZoneEntry(
  world: WorldState,
  fromZoneId: string | undefined,
  toZoneId: string,
  actor: EntityState,
  opts?: ZoneEntryCheckOptions,
): ZoneEntryCheckResult {
  const targetZone = world.zones[toZoneId];
  if (!targetZone) {
    return {
      allowed: false,
      blockedBy: 'missing-zone',
      mode: 'hard',
      reason: `zone ${toZoneId} does not exist`,
      unmet: [],
      warnings: [],
    };
  }

  const warnings: ZoneEntryWarning[] = [];
  let hardBlockedBy: 'entry-gate' | 'edge-gate' | undefined;
  let hardReason: string | undefined;
  let hardUnmet: Array<{ type: string; reason: string; unevaluable: boolean }> = [];

  // (a) Destination entry gate
  const entryGate = targetZone.entryGate;
  if (entryGate) {
    const { met, unmet } = evaluateConditions(entryGate.conditions ?? [], world, actor.id);
    if (!met) {
      const mapped = mapUnmet(unmet);
      const reason = entryGate.reason ?? `${targetZone.name} is closed to you.`;
      if (entryGate.mode === 'hard') {
        hardBlockedBy = 'entry-gate';
        hardReason = entryGate.reason;
        hardUnmet = mapped;
      } else {
        warnings.push({ source: 'entry-gate', mode: 'soft', reason, unmet: mapped });
      }
    }
  }

  // (b) Directed edge gate on origin zone
  const fromZone = fromZoneId ? (world.zones[fromZoneId] as ZoneStateWithEdgeGates | undefined) : undefined;
  const edgeGate = fromZone?.edgeGates && Object.hasOwn(fromZone.edgeGates, toZoneId)
    ? fromZone.edgeGates[toZoneId]
    : undefined;
  if (edgeGate) {
    const { met, unmet } = evaluateConditions(edgeGate.conditions ?? [], world, actor.id);
    if (!met) {
      const mapped = mapUnmet(unmet);
      const reason = edgeGate.reason ?? `The passage to ${targetZone.name} is closed to you.`;
      if (edgeGate.mode === 'hard') {
        if (!hardBlockedBy) {
          hardBlockedBy = 'edge-gate';
          hardReason = reason;
          hardUnmet = mapped;
        } else {
          hardReason = hardReason ?? edgeGate.reason ?? `${targetZone.name} is closed to you.`;
          hardUnmet = mergeUnmet(hardUnmet, mapped);
        }
      } else if (!hardBlockedBy) {
        warnings.push({ source: 'edge-gate', mode: 'soft', reason, unmet: mapped });
      }
    }
  }

  if (hardBlockedBy) {
    return {
      allowed: false,
      blockedBy: hardBlockedBy,
      mode: 'hard',
      reason: hardReason ?? `${targetZone.name} is closed to you.`,
      unmet: hardUnmet,
      warnings,
    };
  }

  // (c) Typed hazard passability
  const checkHazards = opts?.enforceHazards !== false;
  if (checkHazards) {
    const hazardBlock = hazardBlocksEntry(world, toZoneId, actor);
    if (hazardBlock.blocked) {
      const reason = hazardBlock.reason ?? `${targetZone.name} is impassable.`;
      return {
        allowed: false,
        blockedBy: 'hazard',
        mode: 'hard',
        reason,
        ...(hazardBlock.hazardName ? { hazardName: hazardBlock.hazardName } : {}),
        unmet: [{ type: 'hazard-passability', reason, unevaluable: false }],
        warnings,
      };
    }
  }

  return {
    allowed: true,
    unmet: [],
    warnings,
  };
}

/**
 * Return every neighbor zone ID from `zone` that `actor` can legally enter
 * under directed edgeGates, destination entryGates, and typed hazards.
 */
export function getTraversableExits(
  world: WorldState,
  zone: ZoneState | undefined,
  actor: EntityState,
  opts?: ZoneEntryCheckOptions,
): string[] {
  if (!zone?.neighbors?.length) return [];
  const traversable: string[] = [];
  for (const neighborId of zone.neighbors) {
    if (checkZoneEntry(world, zone.id, neighborId, actor, opts).allowed) {
      traversable.push(neighborId);
    }
  }
  return traversable;
}

/**
 * Apply a validated zone move for `actor` into `toZoneId`, updating
 * `world.locationId` only when the moving actor is the player.
 */
export function applyZoneMove(
  world: WorldState,
  actor: EntityState,
  toZoneId: string,
): { fromZoneId: string | undefined; toZoneId: string } {
  const fromZoneId = actor.zoneId;
  actor.zoneId = toZoneId;
  if (actor.id === world.playerId) {
    world.locationId = toZoneId;
  }
  return { fromZoneId, toZoneId };
}
