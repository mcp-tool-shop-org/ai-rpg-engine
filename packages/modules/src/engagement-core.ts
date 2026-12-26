/**
 * Engagement Core — lightweight positional texture for combat.
 *
 * Manages 4 engagement statuses (engaged, protected, backline, isolated)
 * that modify combat formulas via the `withEngagement()` wrapper.
 * No grid, no battlemat — just statuses driven by entity tags, zone tags,
 * and companion presence.
 */

import type {
  EngineModule,
  ModuleRegistrationContext,
  WorldState,
  ResolvedEvent,
  EntityState,
} from '@ai-rpg-engine/core';
import { genId } from '@ai-rpg-engine/core';
import { applyStatus, removeStatus, hasStatus } from './status-core.js';
import { COMBAT_STATES, DEFAULT_STAT_MAPPING, defaultInterceptChance } from './combat-core.js';
import type { CombatFormulas } from './combat-core.js';
import { affiliationOf } from './targeting.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const ENGAGEMENT_STATES = {
  ENGAGED: 'engagement:engaged',
  PROTECTED: 'engagement:protected',
  BACKLINE: 'engagement:backline',
  ISOLATED: 'engagement:isolated',
} as const;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type EngagementConfig = {
  backlineTags?: string[];      // entity tags that default to backline, default ['ranged', 'caster']
  chokepointTag?: string;       // zone tag that forces engagement, default 'chokepoint'
  ambushTag?: string;           // zone tag that applies EXPOSED on entry, default 'ambush_entry'
  protectorTags?: string[];     // entity tags that grant PROTECTED to allies, default ['bodyguard']
  playerId?: string;            // default 'player'
};

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export function isEngaged(entity: EntityState): boolean {
  return hasStatus(entity, ENGAGEMENT_STATES.ENGAGED);
}

export function isProtected(entity: EntityState): boolean {
  return hasStatus(entity, ENGAGEMENT_STATES.PROTECTED);
}

export function isBackline(entity: EntityState): boolean {
  return hasStatus(entity, ENGAGEMENT_STATES.BACKLINE);
}

export function isIsolated(entity: EntityState): boolean {
  return hasStatus(entity, ENGAGEMENT_STATES.ISOLATED);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getEntitiesInZone(world: WorldState, zoneId: string): EntityState[] {
  return Object.values(world.entities).filter(
    e => e.zoneId === zoneId && (e.resources.hp ?? 0) > 0,
  );
}

// Friend-or-foe checks route through the shared `affiliationOf` predicate
// (targeting.ts): entities that BOTH carry `faction` compare factions; otherwise
// the legacy same-`type` heuristic applies. Keeps positional texture consistent
// with offensive targeting / combat AI for mixed-`type` faction parties
// (`affiliationOf` returns 'self' for the entity itself, so no id check needed).

function hasEnemiesInZone(world: WorldState, entity: EntityState): boolean {
  if (!entity.zoneId) return false;
  const zoneEntities = getEntitiesInZone(world, entity.zoneId);
  return zoneEntities.some(e => affiliationOf(entity, e) === 'enemy');
}

function hasAlliesInZone(world: WorldState, entity: EntityState): boolean {
  if (!entity.zoneId) return false;
  const zoneEntities = getEntitiesInZone(world, entity.zoneId);
  return zoneEntities.some(e => affiliationOf(entity, e) === 'ally');
}

function hasProtectorInZone(
  world: WorldState,
  entity: EntityState,
  protectorTags: string[],
): boolean {
  if (!entity.zoneId) return false;
  const zoneEntities = getEntitiesInZone(world, entity.zoneId);
  return zoneEntities.some(
    e => affiliationOf(entity, e) === 'ally'
      && protectorTags.some(tag => e.tags.includes(tag)),
  );
}

function isBacklineCandidate(entity: EntityState, backlineTags: string[]): boolean {
  return backlineTags.some(tag => entity.tags.includes(tag));
}

/**
 * Same-tick de-dup guard for combat.encounter.cleared (F-32948b79). A single
 * action that clears the last 2+ hostiles in one AoE re-enters the
 * 'combat.entity.defeated' handler once per defeat in that action (the
 * F-fc282589-documented same-tick double-fire hazard — see the
 * frontline-collapse comment below); without this guard each of those
 * defeats would independently observe zero remaining player-zone hostiles
 * and emit its own encounter-cleared. Bounded backward scan only, no
 * persisted ledger needed: ctx.events.emit -> store.recordEvent pushes to
 * world.eventLog BEFORE dispatching handlers (synchronously/recursively), so
 * eventLog ticks are monotonic non-decreasing and the first tick mismatch
 * walking backward from the tail marks the start of the CURRENT tick's
 * segment.
 */
function hasEncounterClearedThisTick(world: WorldState, zoneId: string, tick: number): boolean {
  const log = world.eventLog;
  for (let i = log.length - 1; i >= 0; i--) {
    const entry = log[i];
    if (entry.tick !== tick) break;
    if (entry.type === 'combat.encounter.cleared' && entry.payload.zoneId === zoneId) {
      return true;
    }
  }
  return false;
}

type EncounterClearedTrigger = 'defeated' | 'disengage';

/**
 * Dual-wire combat.encounter.cleared (F-f693d790, R4): one event, outcome
 * 'victory'|'retreat'. Victory path is the existing last-hostile-defeated
 * emit. Retreat path fires from combat.disengage.success — last-hostile-flee
 * (player's zone has no living hostiles after the mover already left) and
 * player-flee (emit even when hostiles remain in fromZoneId). Mutual-kill
 * stays silent via the alive-player gate; companion/ally disengage is a no-op.
 */
function maybeEmitEncounterCleared(
  world: WorldState,
  ctx: { events: { emit: (event: ResolvedEvent) => void } },
  tick: number,
  trigger: EncounterClearedTrigger,
  event: ResolvedEvent,
  playerId: string,
): void {
  const playerEntity = world.entities[playerId];
  if (!playerEntity?.zoneId) return;
  if ((playerEntity.resources.hp ?? 0) <= 0) return;

  if (trigger === 'defeated') {
    const defeatedId = event.payload.entityId as string;
    const defeated = world.entities[defeatedId];
    const defeatZone =
      typeof event.payload.defeatZoneId === 'string'
        ? event.payload.defeatZoneId
        : (typeof defeated?.zoneId === 'string' ? defeated.zoneId : undefined);
    // F-e1b0084d: after a player-flee the player is already in a safe zone;
    // last-hostile victory must name the street that actually cleared.
    const playerLeftCombat =
      typeof defeatZone === 'string'
      && defeatZone !== playerEntity.zoneId
      && !!defeated
      && affiliationOf(playerEntity, defeated) === 'enemy';
    const clearedZoneId = playerLeftCombat && defeatZone ? defeatZone : playerEntity.zoneId;

    if (playerLeftCombat) {
      const hostilesRemain = getEntitiesInZone(world, clearedZoneId)
        .some(e => affiliationOf(playerEntity, e) === 'enemy');
      if (hostilesRemain) return;
    } else if (hasEnemiesInZone(world, playerEntity)) {
      return;
    }
    if (hasEncounterClearedThisTick(world, clearedZoneId, tick)) return;

    const survivorIds = getEntitiesInZone(world, clearedZoneId).map(e => e.id);
    const encounterId = defeated?.zoneId === clearedZoneId
      && typeof defeated.custom?.encounterId === 'string'
      ? defeated.custom.encounterId
      : undefined;

    ctx.events.emit({
      id: genId(world, 'evt'),
      tick,
      type: 'combat.encounter.cleared',
      actorId: playerId,
      targetIds: survivorIds,
      payload: {
        zoneId: clearedZoneId,
        outcome: 'victory',
        finalDefeatEventId: event.id,
        participants: {
          survivors: survivorIds,
          finalOpponent: { id: event.payload.entityId, name: event.payload.entityName },
        },
        ...(encounterId ? { encounterRef: encounterId } : {}),
      },
      tags: ['combat', 'encounter', 'cleared'],
      presentation: {
        channels: ['objective', 'narrator'],
        priority: 'critical',
        soundCues: ['combat.victory'],
      },
    });
    return;
  }

  const entityId = event.payload.entityId as string;
  const fromZoneId = event.payload.fromZoneId;
  if (typeof entityId !== 'string' || typeof fromZoneId !== 'string') return;
  const entity = world.entities[entityId];
  if (!entity) return;

  if (entityId === playerId) {
    const hostilesRemain = getEntitiesInZone(world, fromZoneId)
      .some(e => affiliationOf(playerEntity, e) === 'enemy');
    if (!hostilesRemain) return;
    if (hasEncounterClearedThisTick(world, fromZoneId, tick)) return;
    const survivorIds = getEntitiesInZone(world, fromZoneId).map(e => e.id);
    ctx.events.emit({
      id: genId(world, 'evt'),
      tick,
      type: 'combat.encounter.cleared',
      actorId: playerId,
      targetIds: survivorIds,
      payload: {
        zoneId: fromZoneId,
        outcome: 'retreat',
        disengageEventId: event.id,
        participants: { survivors: survivorIds },
      },
      tags: ['combat', 'encounter', 'cleared'],
      presentation: {
        channels: ['objective', 'narrator'],
        priority: 'high',
      },
    });
    return;
  }

  if (affiliationOf(playerEntity, entity) !== 'enemy') return;
  // F-e1b0084d: last-hostile-flee names fromZoneId (the street they left),
  // not player.zoneId — after a player-flee that would be the safe zone and
  // the combat zone's liveByZone ledger would never settle.
  const hostilesRemain = getEntitiesInZone(world, fromZoneId)
    .some(e => affiliationOf(playerEntity, e) === 'enemy');
  if (hostilesRemain) return;
  const clearedZoneId = fromZoneId;
  if (hasEncounterClearedThisTick(world, clearedZoneId, tick)) return;
  const survivorIds = getEntitiesInZone(world, clearedZoneId).map(e => e.id);
  const encounterId = typeof entity.custom?.encounterId === 'string'
    ? entity.custom.encounterId
    : undefined;
  ctx.events.emit({
    id: genId(world, 'evt'),
    tick,
    type: 'combat.encounter.cleared',
    actorId: playerId,
    targetIds: survivorIds,
    payload: {
      zoneId: clearedZoneId,
      outcome: 'retreat',
      disengageEventId: event.id,
      participants: {
        survivors: survivorIds,
        finalOpponent: { id: entityId, name: (event.payload.entityName as string | undefined) ?? entity.name },
      },
      ...(encounterId ? { encounterRef: encounterId } : {}),
    },
    tags: ['combat', 'encounter', 'cleared'],
    presentation: {
      channels: ['objective', 'narrator'],
      priority: 'high',
    },
  });
}

function safeApply(
  ctx: ModuleRegistrationContext,
  entity: EntityState,
  statusId: string,
  tick: number,
  world: WorldState,
): void {
  if (!hasStatus(entity, statusId)) {
    const ev = applyStatus(entity, statusId, tick, { stacking: 'refresh' }, world);
    ctx.events.emit(ev);
  }
}

function safeRemove(
  ctx: ModuleRegistrationContext,
  entity: EntityState,
  statusId: string,
  tick: number,
): void {
  if (hasStatus(entity, statusId)) {
    const ev = removeStatus(entity, statusId, tick);
    if (ev) ctx.events.emit(ev);
  }
}

// ---------------------------------------------------------------------------
// Module factory
// ---------------------------------------------------------------------------

export function createEngagementCore(config: EngagementConfig = {}): EngineModule {
  const {
    backlineTags = ['ranged', 'caster'],
    chokepointTag = 'chokepoint',
    ambushTag = 'ambush_entry',
    protectorTags = ['bodyguard'],
    playerId = 'player',
  } = config;

  return {
    id: 'engagement-core',
    version: '1.0.0',
    dependsOn: ['status-core'],

    register(ctx) {
      // --- Combat hit: both sides become ENGAGED, target loses BACKLINE ---
      ctx.events.on('combat.contact.hit', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const attackerId = event.payload.attackerId as string;
        const targetId = event.payload.targetId as string;
        const attacker = world.entities[attackerId];
        const target = world.entities[targetId];

        if (attacker) {
          safeApply(ctx, attacker, ENGAGEMENT_STATES.ENGAGED, tick, world);
          safeRemove(ctx, attacker, ENGAGEMENT_STATES.BACKLINE, tick);
        }
        if (target) {
          safeApply(ctx, target, ENGAGEMENT_STATES.ENGAGED, tick, world);
          safeRemove(ctx, target, ENGAGEMENT_STATES.BACKLINE, tick);
        }
      });

      // --- Entity defeated: re-evaluate zone ---
      ctx.events.on('combat.entity.defeated', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const defeatedId = event.payload.entityId as string;
        const defeated = world.entities[defeatedId];
        if (!defeated?.zoneId) return;

        // Snapshot: was the defeated entity a frontliner?
        const wasEngaged = hasStatus(defeated, ENGAGEMENT_STATES.ENGAGED);

        const zoneEntities = getEntitiesInZone(world, defeated.zoneId);
        for (const entity of zoneEntities) {
          if (entity.id === defeatedId) continue;

          // Re-check PROTECTED (protector might have been defeated)
          if (hasProtectorInZone(world, entity, protectorTags)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick, world);
          } else {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick);
          }

          // Re-check ISOLATED
          if (hasAlliesInZone(world, entity)) {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick);
          } else {
            safeApply(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick, world);
          }

          // Clear ENGAGED when no enemies remain (nothing to be engaged with)
          if (hasStatus(entity, ENGAGEMENT_STATES.ENGAGED) && !hasEnemiesInZone(world, entity)) {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.ENGAGED, tick);
          }

          // Re-check BACKLINE (if no enemies left, could revert to backline)
          if (isBacklineCandidate(entity, backlineTags)
            && !hasStatus(entity, ENGAGEMENT_STATES.ENGAGED)
            && !hasEnemiesInZone(world, entity)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.BACKLINE, tick, world);
          }
        }

        // Frontline collapse: if defeated was ENGAGED and no same-side entities remain ENGAGED
        if (wasEngaged) {
          const remainingFrontliners = zoneEntities.filter(
            e => affiliationOf(defeated, e) === 'ally' && hasStatus(e, ENGAGEMENT_STATES.ENGAGED),
          );
          if (remainingFrontliners.length === 0) {
            const exposedBackliners = zoneEntities.filter(
              e => affiliationOf(defeated, e) === 'ally' && hasStatus(e, ENGAGEMENT_STATES.BACKLINE),
            );
            if (exposedBackliners.length > 0) {
              ctx.events.emit({
                // Deterministic id from the per-instance counter (F-fc282589)
                // — the old hand-rolled `evt-frontline-collapse-${tick}` had
                // NO zone or entity disambiguation, only the tick. A single
                // AoE that defeats two+ engaged allies in the SAME zone
                // within one action (one tick) runs this handler twice for
                // the same zone/tick, and both emits collided on this id.
                id: genId(world, 'evt'),
                tick,
                type: 'combat.frontline.collapsed',
                payload: { zoneId: defeated.zoneId, exposedIds: exposedBackliners.map(e => e.id) },
                presentation: { channels: ['narrator'], priority: 'high' },
              });
            }
          }
        }

        // --- Encounter cleared (F-32948b79 + F-f693d790 R4): dual-wired
        // through maybeEmitEncounterCleared so last-hostile-defeated AND
        // disengage.success share one event with outcome 'victory'|'retreat'.
        maybeEmitEncounterCleared(world, ctx, tick, 'defeated', event, playerId);
      });

      // --- Disengage success: remove ENGAGED, evaluate new zone ---
      ctx.events.on('combat.disengage.success', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const entityId = event.payload.entityId as string;
        const entity = world.entities[entityId];
        if (!entity) return;

        safeRemove(ctx, entity, ENGAGEMENT_STATES.ENGAGED, tick);

        // Evaluate new zone
        if (entity.zoneId) {
          const zone = world.zones[entity.zoneId];
          if (zone?.tags.includes(chokepointTag)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.ENGAGED, tick, world);
          } else if (isBacklineCandidate(entity, backlineTags) && !hasEnemiesInZone(world, entity)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.BACKLINE, tick, world);
          }

          if (hasAlliesInZone(world, entity)) {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick);
          } else {
            safeApply(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick, world);
          }

          if (hasProtectorInZone(world, entity, protectorTags)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick, world);
          } else {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick);
          }
        }

        // F-f693d790 R4: last-hostile-flee / player-flee emit the same
        // combat.encounter.cleared event with outcome:'retreat'. combat-core
        // has already moved entity.zoneId before this event fires.
        maybeEmitEncounterCleared(world, ctx, tick, 'disengage', event, playerId);
      });

      // --- Reposition success: re-evaluate engagement states ---
      ctx.events.on('combat.reposition.success', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const entityId = event.payload.entityId as string;
        const entity = world.entities[entityId];
        if (!entity?.zoneId) return;

        // Successful reposition may shift engagement status
        // If entity was backline and repositioned, they may now be engaged
        if (hasStatus(entity, ENGAGEMENT_STATES.BACKLINE)) {
          const hasEnemies = getEntitiesInZone(world, entity.zoneId)
            .some(e => affiliationOf(entity, e) === 'enemy');
          if (hasEnemies) {
            safeRemove(ctx, entity, ENGAGEMENT_STATES.BACKLINE, tick);
            safeApply(ctx, entity, ENGAGEMENT_STATES.ENGAGED, tick, world);
          }
        }
      });

      // --- Reposition outflank: target loses protected status ---
      ctx.events.on('combat.reposition.outflank', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const targetId = event.payload.targetId as string;
        const target = world.entities[targetId];
        if (!target) return;

        // Outflanked targets lose PROTECTED status
        safeRemove(ctx, target, ENGAGEMENT_STATES.PROTECTED, tick);
      });

      // --- Zone entered: full evaluation ---
      ctx.events.on('world.zone.entered', (event: ResolvedEvent, world: WorldState) => {
        const tick = event.tick;
        const entityId = event.actorId ?? (event.payload.entityId as string | undefined);
        const zoneId = event.payload.zoneId as string;
        const entity = entityId ? world.entities[entityId] : undefined;
        if (!entity || !entityId) return;

        const zone = world.zones[zoneId];

        // Chokepoint forces engagement
        if (zone?.tags.includes(chokepointTag)) {
          safeApply(ctx, entity, ENGAGEMENT_STATES.ENGAGED, tick, world);
          safeRemove(ctx, entity, ENGAGEMENT_STATES.BACKLINE, tick);
        } else {
          // Backline for ranged/caster if not engaged
          if (isBacklineCandidate(entity, backlineTags)
            && !hasStatus(entity, ENGAGEMENT_STATES.ENGAGED)) {
            safeApply(ctx, entity, ENGAGEMENT_STATES.BACKLINE, tick, world);
          }
        }

        // Isolated check
        if (hasAlliesInZone(world, entity)) {
          safeRemove(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick);
        } else {
          safeApply(ctx, entity, ENGAGEMENT_STATES.ISOLATED, tick, world);
        }

        // Protected check
        if (hasProtectorInZone(world, entity, protectorTags)) {
          safeApply(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick, world);
        } else {
          safeRemove(ctx, entity, ENGAGEMENT_STATES.PROTECTED, tick);
        }

        // Ambush entry: entity walking into an ambush zone with enemies gets EXPOSED
        if (zone?.tags.includes(ambushTag) && hasEnemiesInZone(world, entity)) {
          if (!hasStatus(entity, COMBAT_STATES.EXPOSED)) {
            const exposedEvt = applyStatus(entity, COMBAT_STATES.EXPOSED, tick, { duration: 1, sourceId: 'ambush' }, world);
            ctx.events.emit(exposedEvt);
            ctx.events.emit({
              // Deterministic id from the per-instance counter (F-fc282589)
              // — matches the codebase-wide hardening convention (this file
              // previously imported no genId at all).
              id: genId(world, 'evt'),
              tick,
              type: 'combat.ambush.triggered',
              actorId: entityId,
              payload: { entityId, entityName: entity.name, zoneId },
              tags: ['combat', 'ambush'],
              presentation: { channels: ['narrator', 'objective'], priority: 'high' },
            });
          }
        }

        // Also re-evaluate other entities in the zone (arrival changes their state)
        const zoneEntities = getEntitiesInZone(world, zoneId);
        for (const other of zoneEntities) {
          if (other.id === entityId) continue;

          // Other entities might gain/lose ISOLATED
          if (hasAlliesInZone(world, other)) {
            safeRemove(ctx, other, ENGAGEMENT_STATES.ISOLATED, tick);
          }

          // New arrival might be a protector
          if (protectorTags.some(tag => entity.tags.includes(tag)) && affiliationOf(other, entity) === 'ally') {
            safeApply(ctx, other, ENGAGEMENT_STATES.PROTECTED, tick, world);
          }
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Formula wrapper
// ---------------------------------------------------------------------------

function defaultHitChance(attacker: EntityState, target: EntityState): number {
  const atkInstinct = attacker.stats.instinct ?? 5;
  const tgtInstinct = target.stats.instinct ?? 5;
  return Math.min(95, Math.max(5, 50 + atkInstinct * 5 - tgtInstinct * 3));
}

function defaultDamage(attacker: EntityState): number {
  return Math.max(1, attacker.stats.vigor ?? 3);
}

export type EngagementFormulaOpts = {
  chokepointTag?: string;
};

export function withEngagement(base: CombatFormulas, opts?: EngagementFormulaOpts): CombatFormulas {
  const chokepointTag = opts?.chokepointTag ?? 'chokepoint';
  return {
    ...base,

    hitChance: (attacker, target, world) => {
      let chance = base.hitChance
        ? base.hitChance(attacker, target, world)
        : defaultHitChance(attacker, target);
      if (hasStatus(target, ENGAGEMENT_STATES.BACKLINE)) chance -= 10;
      if (hasStatus(target, ENGAGEMENT_STATES.ENGAGED)) chance += 5;
      return Math.min(95, Math.max(5, chance));
    },

    damage: (attacker, target, world) => {
      let dmg = base.damage
        ? base.damage(attacker, target, world)
        : defaultDamage(attacker);
      if (hasStatus(attacker, ENGAGEMENT_STATES.BACKLINE)) dmg -= 1;
      if (hasStatus(target, ENGAGEMENT_STATES.ISOLATED)) dmg += 2;
      return Math.max(1, dmg);
    },

    guardReduction: (defender, world) => {
      let reduction = base.guardReduction
        ? base.guardReduction(defender, world)
        : 0.5;
      if (hasStatus(defender, ENGAGEMENT_STATES.PROTECTED)) reduction += 0.10;
      return Math.min(0.75, reduction);
    },

    disengageChance: (actor, world) => {
      let chance = base.disengageChance
        ? base.disengageChance(actor, world)
        : 40;
      if (hasStatus(actor, ENGAGEMENT_STATES.ENGAGED)) chance -= 15;
      if (hasStatus(actor, ENGAGEMENT_STATES.ISOLATED)) chance -= 10;
      if (hasStatus(actor, ENGAGEMENT_STATES.BACKLINE)) chance += 15;
      const zone = world.zones?.[actor.zoneId ?? ''];
      if (zone?.tags?.includes(chokepointTag)) chance -= 10;
      return Math.min(90, Math.max(5, chance));
    },

    interceptChance: (ally, target, world) => {
      let chance = base.interceptChance
        ? base.interceptChance(ally, target, world)
        : defaultInterceptChance(ally, target, world, base.statMapping ?? DEFAULT_STAT_MAPPING);
      if (hasStatus(target, ENGAGEMENT_STATES.PROTECTED)) chance += 15;
      return Math.min(90, Math.max(5, chance));
    },

    shouldIntercept: (target, world) => {
      const baseResult = base.shouldIntercept
        ? base.shouldIntercept(target, world)
        : (target.id === world.playerId
            || (target.tags.includes('companion') && (target.resources.hp ?? 0) > 0));
      return baseResult || hasStatus(target, ENGAGEMENT_STATES.BACKLINE);
    },

    isAlly: base.isAlly,
    combatMoraleDelta: base.combatMoraleDelta,
  };
}
