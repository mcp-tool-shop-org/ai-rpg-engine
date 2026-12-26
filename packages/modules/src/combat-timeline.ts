// combat-timeline.ts — Pillar 6 (F-cbdfbc81) single-slice opt-in C2 combat.
//
// Opt-in via `buildCombatStack({ ..., c2: true | CombatC2Config })`.
// Persists all runtime state under `world.modules['combat-c2']` (zero global
// mutable maps, full WorldStore.serialize() parity).
//
// Scope (v4.2 single slice):
//   1. q1e6 fixed-point integer round timeline + pure `previewCombatTimeline()`
//   2. TelegraphedIntent countdown + tag-lock interrupt
//   3. Shield / Break turn-slot stun + recovery
// Explicitly deferred to v4.3+: Overdrive gauges, multi-actor joint abilities,
// and client-graded two-phase timing windows.

import type { Engine, EngineModule, EntityState, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import { COMBAT_BROKEN_STATUS, COMBAT_C2_NAMESPACE, COMBAT_STATES } from './state-keys.js';
import { applyStatus, hasStatus, removeStatus } from './status-core.js';
import { effectiveStat } from './status-effects.js';
import { makeEvent, rejectAction } from './make-event.js';

export const C2_Q1E6 = 1_000_000;

// ---------------------------------------------------------------------------
// Persisted state types (Frozen Contract §3.4)
// ---------------------------------------------------------------------------

export type TelegraphedIntentRecord = {
  intentId: string;
  actorId: string;
  label: string;
  targetIds: string[];
  countdown: number;
  interruptTags: string[];
  /** q1e6 integer damage multiplier, e.g. 1_500_000 = 1.5x. */
  damageMultiplierQ?: number;
  /** Tick at which this telegraph was created (guards against same-tick decrement on action.resolved). */
  createdAtTick?: number;
  /** Tick at which this telegraph countdown was last decremented (prevents double-decrement with advanceCombatC2Turn). */
  lastAdvancedAtTick?: number;
};

export type EntityShieldState = {
  current: number;
  max: number;
  weaknesses: string[];
};

export type BrokenEntityState = {
  stunTurnsRemaining: number;
  brokenAtTick: number;
  restoreShieldTo: number;
};

export type CombatTimelineSlot = {
  slotIndex: number;
  entityId: string;
  entityName: string;
  /** q1e6 integer action time (1_000_000 = 1.0 turn unit). */
  actionTimeQ: number;
  isBroken: boolean;
  telegraphLabel?: string;
};

export type CombatC2ModuleState = {
  activeTelegraphs: Record<string, TelegraphedIntentRecord>;
  interruptedTelegraphs: Array<{
    intentId: string;
    targetId: string;
    byActorId: string;
    label: string;
    matchedTag: string;
    tick: number;
  }>;
  shieldStates: Record<string, EntityShieldState>;
  brokenEntities: Record<string, BrokenEntityState>;
};

export type CombatC2Config = {
  /** Stat name governing q1e6 timeline cadence (default: 'instinct'). */
  speedStat?: string;
  /** Default stun turns applied when an entity's shield breaks (default: 1). */
  defaultBreakStunTurns?: number;
  /** Default preview slot count for previewCombatTimeline (default: 8). */
  defaultHorizon?: number;
  /** Optional initial shields seeded at namespace initialization. */
  initialShields?: Record<string, { max: number; current?: number; weaknesses?: string[] }>;
};

// ---------------------------------------------------------------------------
// State accessors
// ---------------------------------------------------------------------------

function isEngine(target: Engine | WorldState): target is Engine {
  return 'store' in target && typeof (target as Engine).store === 'object';
}

function worldOf(target: Engine | WorldState): WorldState {
  return isEngine(target) ? target.store.state : target;
}

function freshC2State(config?: CombatC2Config): CombatC2ModuleState {
  const shieldStates: Record<string, EntityShieldState> = {};
  if (config?.initialShields) {
    for (const [entityId, spec] of Object.entries(config.initialShields)) {
      const max = Math.max(1, Math.floor(spec.max));
      const current = spec.current !== undefined ? Math.max(0, Math.min(max, Math.floor(spec.current))) : max;
      shieldStates[entityId] = {
        current,
        max,
        weaknesses: [...(spec.weaknesses ?? [])],
      };
    }
  }
  return {
    activeTelegraphs: {},
    interruptedTelegraphs: [],
    shieldStates,
    brokenEntities: {},
  };
}

/** Pure, non-attaching reader for `world.modules['combat-c2']`. */
export function getCombatC2State(world: WorldState): CombatC2ModuleState | undefined {
  const raw = world.modules[COMBAT_C2_NAMESPACE];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as CombatC2ModuleState;
}

function ensureCombatC2State(world: WorldState): CombatC2ModuleState {
  const existing = getCombatC2State(world);
  if (existing) return existing;
  const fresh = freshC2State();
  world.modules[COMBAT_C2_NAMESPACE] = fresh;
  return fresh;
}

// ---------------------------------------------------------------------------
// Public mutation helpers
// ---------------------------------------------------------------------------

/**
 * Configure or update an entity's shield pips and weakness tags in `world.modules['combat-c2']`.
 */
export function configureEntityShield(
  target: Engine | WorldState,
  entityId: string,
  spec: { max: number; current?: number; weaknesses?: string[] },
): EntityShieldState {
  const world = worldOf(target);
  const state = ensureCombatC2State(world);
  const max = Math.max(1, Math.floor(spec.max));
  const current = spec.current !== undefined ? Math.max(0, Math.min(max, Math.floor(spec.current))) : max;
  const shield: EntityShieldState = {
    current,
    max,
    weaknesses: [...(spec.weaknesses ?? [])],
  };
  state.shieldStates[entityId] = shield;
  return shield;
}

/**
 * Queue a telegraphed intent on `intent.actorId` in `world.modules['combat-c2']`.
 * When passed an `Engine`, immediately emits `'combat.intent.telegraphed'` through `store.emitEvent`.
 */
export function queueTelegraphedIntent(
  target: Engine | WorldState,
  intent: TelegraphedIntentRecord,
): ResolvedEvent | undefined {
  const world = worldOf(target);
  const state = ensureCombatC2State(world);
  const record: TelegraphedIntentRecord = {
    intentId: intent.intentId,
    actorId: intent.actorId,
    label: intent.label,
    targetIds: [...intent.targetIds],
    countdown: Math.max(1, Math.floor(intent.countdown)),
    interruptTags: [...intent.interruptTags],
    ...(intent.damageMultiplierQ !== undefined
      ? { damageMultiplierQ: Math.trunc(intent.damageMultiplierQ) }
      : {}),
    createdAtTick: intent.createdAtTick ?? world.meta.tick,
    ...(intent.lastAdvancedAtTick !== undefined
      ? { lastAdvancedAtTick: intent.lastAdvancedAtTick }
      : {}),
  };
  state.activeTelegraphs[record.actorId] = record;

  if (isEngine(target)) {
    const actor = world.entities[record.actorId];
    return target.store.emitEvent(
      'combat.intent.telegraphed',
      {
        actorId: record.actorId,
        ...(actor?.name ? { actorName: actor.name } : {}),
        intentId: record.intentId,
        label: record.label,
        targetIds: [...record.targetIds],
        countdown: record.countdown,
        interruptTags: [...record.interruptTags],
      },
      {
        actorId: record.actorId,
        targetIds: [...record.targetIds],
        visibility: 'public',
        presentation: { channels: ['objective', 'narrator'], priority: 'high' },
      },
    );
  }
  return undefined;
}

/**
 * Advance one entity's C2 break recovery and telegraph countdown by 1 round.
 * Emits `'combat.entity.break_recovered'` via `engine.store.emitEvent` when recovery completes.
 */
export function advanceCombatC2Turn(
  engine: Engine,
  entityId: string,
): { recovered: boolean; resolvedTelegraph?: TelegraphedIntentRecord } {
  const world = engine.store.state;
  const state = getCombatC2State(world);
  if (!state) return { recovered: false };

  let recovered = false;
  const broken = state.brokenEntities[entityId];
  if (broken) {
    broken.stunTurnsRemaining -= 1;
    if (broken.stunTurnsRemaining <= 0) {
      const restoredShield = broken.restoreShieldTo;
      delete state.brokenEntities[entityId];
      const shield = state.shieldStates[entityId];
      if (shield) {
        shield.current = restoredShield;
      }
      const entity = world.entities[entityId];
      if (entity) {
        const rem = removeStatus(entity, COMBAT_BROKEN_STATUS, world.meta.tick);
        if (rem) engine.store.recordEvent(rem);
      }
      engine.store.emitEvent(
        'combat.entity.break_recovered',
        {
          entityId,
          ...(entity?.name ? { entityName: entity.name } : {}),
          restoredShield,
        },
        {
          actorId: entityId,
          visibility: 'public',
          presentation: { channels: ['objective', 'narrator'], priority: 'normal' },
        },
      );
      recovered = true;
    }
    return { recovered };
  }

  const telegraph = state.activeTelegraphs[entityId];
  if (telegraph) {
    telegraph.countdown -= 1;
    telegraph.lastAdvancedAtTick = world.meta.tick;
    if (telegraph.countdown <= 0) {
      delete state.activeTelegraphs[entityId];
      return { recovered: false, resolvedTelegraph: telegraph };
    }
  }

  return { recovered: false };
}

// ---------------------------------------------------------------------------
// Pure q1e6 timeline preview
// ---------------------------------------------------------------------------

function computeActionPeriodQ(entity: EntityState, world: WorldState, speedStat: string): number {
  const speed = Math.max(1, Math.trunc(effectiveStat(entity, speedStat, world, 5)));
  // Exact integer q1e6 period: speed=5 -> 1_000_000 (1.0 turn), speed=10 -> 666_666, speed=15 -> 500_000
  return Math.max(100_000, Math.floor((10 * C2_Q1E6) / (speed + 5)));
}

/**
 * Pure, non-mutating q1e6 fixed-point timeline preview.
 *
 * Computes the next `horizon` turn slots (default 8) for living combatants in
 * `zoneId` (defaults to player's current zone). Broken entities are pushed back
 * by their remaining stun turn slots, and tie-breaks are deterministic by `entityId`.
 */
export function previewCombatTimeline(
  world: WorldState,
  options?: { horizon?: number; speedStat?: string; zoneId?: string },
): CombatTimelineSlot[] {
  const horizon = Math.max(0, Math.min(64, Math.floor(options?.horizon ?? 8)));
  if (horizon === 0) return [];

  const speedStat = options?.speedStat ?? 'instinct';
  const targetZoneId =
    options?.zoneId ?? world.entities[world.playerId]?.zoneId ?? world.locationId;
  const c2 = getCombatC2State(world);

  const combatants = Object.values(world.entities)
    .filter((e) => (e.resources.hp ?? 0) > 0 && (!targetZoneId || e.zoneId === targetZoneId))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  if (combatants.length === 0) return [];

  type SimEntry = {
    entity: EntityState;
    periodQ: number;
    nextActionQ: number;
    brokenTurnsLeft: number;
    telegraphLabel?: string;
  };

  const entries: SimEntry[] = combatants.map((entity) => {
    const periodQ = computeActionPeriodQ(entity, world, speedStat);
    const broken = c2?.brokenEntities[entity.id];
    const brokenTurnsLeft = broken
      ? Math.max(1, broken.stunTurnsRemaining)
      : hasStatus(entity, COMBAT_BROKEN_STATUS)
        ? 1
        : 0;
    const stunDelayQ = brokenTurnsLeft > 0 ? periodQ * brokenTurnsLeft : 0;
    const telegraph = c2?.activeTelegraphs[entity.id];
    return {
      entity,
      periodQ,
      nextActionQ: periodQ + stunDelayQ,
      brokenTurnsLeft,
      ...(telegraph ? { telegraphLabel: telegraph.label } : {}),
    };
  });

  const slots: CombatTimelineSlot[] = [];
  for (let i = 0; i < horizon; i++) {
    entries.sort((a, b) => {
      if (a.nextActionQ !== b.nextActionQ) return a.nextActionQ - b.nextActionQ;
      return a.entity.id < b.entity.id ? -1 : a.entity.id > b.entity.id ? 1 : 0;
    });
    const next = entries[0]!;
    const isBroken = next.brokenTurnsLeft > 0;
    slots.push({
      slotIndex: i,
      entityId: next.entity.id,
      entityName: next.entity.name,
      actionTimeQ: next.nextActionQ,
      isBroken,
      ...(next.telegraphLabel ? { telegraphLabel: next.telegraphLabel } : {}),
    });
    next.nextActionQ += next.periodQ;
    if (next.brokenTurnsLeft > 0) {
      next.brokenTurnsLeft -= 1;
    }
  }

  return slots;
}

// ---------------------------------------------------------------------------
// Tag extraction & hit processing
// ---------------------------------------------------------------------------

function extractIncomingTags(event: ResolvedEvent, world: WorldState): { tags: string[]; damageType?: string } {
  const tags = new Set<string>();
  const rawDamageType = typeof event.payload.damageType === 'string' ? event.payload.damageType : undefined;
  if (rawDamageType) tags.add(rawDamageType.toLowerCase());

  if (Array.isArray(event.payload.tags)) {
    for (const t of event.payload.tags) {
      if (typeof t === 'string' && t.length > 0) tags.add(t.toLowerCase());
    }
  }
  if (typeof event.payload.hitStyle === 'string' && event.payload.hitStyle.length > 0) {
    tags.add(event.payload.hitStyle.toLowerCase());
  }
  if (typeof event.payload.abilityId === 'string' && event.payload.abilityId.length > 0) {
    tags.add(event.payload.abilityId.toLowerCase());
  }

  const attackerId = (event.payload.attackerId as string | undefined) ?? event.actorId;
  const attacker = attackerId ? world.entities[attackerId] : undefined;
  if (attacker) {
    for (const t of attacker.tags) {
      tags.add(t.toLowerCase());
    }
  }

  return { tags: [...tags], ...(rawDamageType ? { damageType: rawDamageType } : {}) };
}

// ---------------------------------------------------------------------------
// EngineModule factory
// ---------------------------------------------------------------------------

export function createCombatC2(config?: CombatC2Config): EngineModule {
  const defaultStunTurns = Math.max(1, Math.floor(config?.defaultBreakStunTurns ?? 1));

  return {
    id: COMBAT_C2_NAMESPACE,
    version: '1.0.0',

    register(ctx) {
      ctx.persistence.registerNamespace(COMBAT_C2_NAMESPACE, () => freshC2State(config));

      // Verb: telegraph-intent (lets actors/AI queue telegraphs through submitAction)
      ctx.actions.registerVerb('telegraph-intent', (action, world) => {
        const actor = world.entities[action.actorId];
        if (!actor) return [rejectAction(action, 'actor not found')];
        if ((actor.resources.hp ?? 0) <= 0) return [rejectAction(action, 'actor is defeated')];

        const params = action.parameters ?? {};
        const intentId =
          typeof params.intentId === 'string' && params.intentId.length > 0
            ? params.intentId
            : `intent:${actor.id}:${world.meta.tick}`;
        const label =
          typeof params.label === 'string' && params.label.length > 0
            ? params.label
            : 'Telegraphed Strike';
        const countdown =
          typeof params.countdown === 'number' && Number.isFinite(params.countdown) && params.countdown >= 1
            ? Math.floor(params.countdown)
            : 1;
        const rawInterrupt = typeof params.interruptTag === 'string' ? [params.interruptTag] : [];
        const interruptTags = Array.isArray(params.interruptTags)
          ? (params.interruptTags as unknown[]).filter((t): t is string => typeof t === 'string' && t.length > 0)
          : rawInterrupt;
        const targetIds = action.targetIds ? [...action.targetIds] : [];
        const state = ensureCombatC2State(world);
        state.activeTelegraphs[actor.id] = {
          intentId,
          actorId: actor.id,
          label,
          targetIds,
          countdown,
          interruptTags,
          createdAtTick: world.meta.tick,
        };

        return [
          makeEvent(
            action,
            'combat.intent.telegraphed',
            {
              actorId: actor.id,
              actorName: actor.name,
              intentId,
              label,
              targetIds,
              countdown,
              interruptTags,
            },
            {
              targetIds,
              visibility: 'public',
              presentation: { channels: ['objective', 'narrator'], priority: 'high' },
            },
          ),
        ];
      });

      const handleHitLikeEvent = (event: ResolvedEvent, world: WorldState): void => {
        const state = getCombatC2State(world);
        if (!state) return;

        const targetId =
          (typeof event.payload.targetId === 'string' && event.payload.targetId) ||
          event.targetIds?.[0];
        const attackerId =
          (typeof event.payload.attackerId === 'string' && event.payload.attackerId) ||
          event.actorId ||
          '';
        if (!targetId || !attackerId || targetId === attackerId) return;

        const target = world.entities[targetId];
        const attacker = world.entities[attackerId];
        if (!target) return;

        const { tags: incomingTags, damageType } = extractIncomingTags(event, world);
        const incomingSet = new Set(incomingTags);

        // 1. Tag-lock telegraph interrupt
        const telegraph = state.activeTelegraphs[targetId];
        if (telegraph && telegraph.interruptTags.length > 0) {
          const matchedTag = telegraph.interruptTags.find(
            (req) => incomingSet.has(req.toLowerCase()),
          );
          if (matchedTag) {
            delete state.activeTelegraphs[targetId];
            state.interruptedTelegraphs.push({
              intentId: telegraph.intentId,
              targetId,
              byActorId: attackerId,
              label: telegraph.label,
              matchedTag,
              tick: event.tick,
            });
            const statusEv = applyStatus(
              target,
              COMBAT_STATES.OFF_BALANCE,
              event.tick,
              { duration: 1, sourceId: attackerId },
              world,
            );
            ctx.events.emit(statusEv);
            ctx.events.emit({
              id: '',
              tick: event.tick,
              type: 'combat.intent.interrupted',
              actorId: attackerId,
              targetIds: [targetId],
              payload: {
                targetId,
                targetName: target.name,
                byActorId: attackerId,
                ...(attacker?.name ? { byActorName: attacker.name } : {}),
                intentId: telegraph.intentId,
                label: telegraph.label,
                matchedTag,
              },
              visibility: 'public',
              presentation: { channels: ['objective', 'narrator'], priority: 'high' },
            });
          }
        }

        // 2. Shield damage & Break turn-slot stun
        const shield = state.shieldStates[targetId];
        if (shield && shield.current > 0 && !state.brokenEntities[targetId]) {
          const weaknessMatches =
            shield.weaknesses.length === 0 ||
            shield.weaknesses.some((w) => incomingSet.has(w.toLowerCase()));
          if (weaknessMatches) {
            const shieldBefore = shield.current;
            const shieldAfter = Math.max(0, shieldBefore - 1);
            shield.current = shieldAfter;

            ctx.events.emit({
              id: '',
              tick: event.tick,
              type: 'combat.shield.damaged',
              actorId: attackerId,
              targetIds: [targetId],
              payload: {
                targetId,
                targetName: target.name,
                attackerId,
                ...(damageType ? { damageType } : {}),
                shieldBefore,
                shieldAfter,
                maxShield: shield.max,
              },
              visibility: 'public',
              presentation: { channels: ['objective'], priority: 'normal' },
            });

            if (shieldAfter === 0) {
              state.brokenEntities[targetId] = {
                stunTurnsRemaining: defaultStunTurns,
                brokenAtTick: event.tick,
                restoreShieldTo: shield.max,
              };
              const brokenStatusEv = applyStatus(
                target,
                COMBAT_BROKEN_STATUS,
                event.tick,
                { duration: defaultStunTurns + 1, sourceId: attackerId },
                world,
              );
              const exposedStatusEv = applyStatus(
                target,
                COMBAT_STATES.EXPOSED,
                event.tick,
                { duration: defaultStunTurns + 1, sourceId: attackerId },
                world,
              );
              ctx.events.emit(brokenStatusEv);
              ctx.events.emit(exposedStatusEv);
              ctx.events.emit({
                id: '',
                tick: event.tick,
                type: 'combat.entity.broken',
                actorId: attackerId,
                targetIds: [targetId],
                payload: {
                  targetId,
                  targetName: target.name,
                  attackerId,
                  ...(damageType ? { damageType } : {}),
                  stunTurns: defaultStunTurns,
                },
                visibility: 'public',
                presentation: { channels: ['objective', 'narrator'], priority: 'critical' },
              });
            }
          }
        }
      };

      ctx.events.on('combat.contact.hit', handleHitLikeEvent);
      ctx.events.on('ability.damage.applied', handleHitLikeEvent);

      // Automatic break recovery and telegraph countdown progression when an actor's turn resolves
      ctx.events.on('action.resolved', (event, world) => {
        const actorId = event.actorId;
        if (!actorId) return;
        const state = getCombatC2State(world);
        if (!state) return;

        const broken = state.brokenEntities[actorId];
        if (broken) {
          if (event.tick > broken.brokenAtTick) {
            broken.stunTurnsRemaining -= 1;
            if (broken.stunTurnsRemaining <= 0) {
              const restoredShield = broken.restoreShieldTo;
              delete state.brokenEntities[actorId];
              const shield = state.shieldStates[actorId];
              if (shield) shield.current = restoredShield;
              const entity = world.entities[actorId];
              if (entity) {
                const rem = removeStatus(entity, COMBAT_BROKEN_STATUS, event.tick);
                if (rem) ctx.events.emit(rem);
              }
              ctx.events.emit({
                id: '',
                tick: event.tick,
                type: 'combat.entity.break_recovered',
                actorId,
                payload: {
                  entityId: actorId,
                  ...(entity?.name ? { entityName: entity.name } : {}),
                  restoredShield,
                },
                visibility: 'public',
                presentation: { channels: ['objective', 'narrator'], priority: 'normal' },
              });
            }
          }
          return;
        }

        const telegraph = state.activeTelegraphs[actorId];
        if (
          telegraph &&
          (telegraph.createdAtTick === undefined || event.tick > telegraph.createdAtTick) &&
          telegraph.lastAdvancedAtTick !== event.tick
        ) {
          telegraph.countdown -= 1;
          telegraph.lastAdvancedAtTick = event.tick;
          if (telegraph.countdown <= 0) {
            delete state.activeTelegraphs[actorId];
          }
        }
      });
    },
  };
}
