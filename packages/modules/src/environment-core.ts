// environment-core — zones as active simulation participants
// Light, noise, stability, hazards react to events and affect mechanics.
// Environment is not decorative — it participates.

import type {
  EngineModule,
  ModuleRegistrationContext,
  WorldState,
  ZoneState,
  EntityState,
  ResolvedEvent,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { TYPED_HAZARD_STATE_KEY, rebaseTypedHazardCursor } from './hazard-interpreter.js';
import { latestCompactedEventId } from './event-cursor.js';
import { WorldBindingRegistry } from './world-binding.js';

// --- Types ---

/** A rule that modifies zone properties in response to events */
export type EnvironmentRule = {
  id: string;
  /** Event pattern to react to */
  eventPattern: string;
  /** Which zone property to modify */
  property: string;
  /** How much to change by (or function of event) */
  delta: number | ((event: ResolvedEvent, zone: ZoneState, world: WorldState) => number);
  /** Optional: decay back toward a baseline over time */
  decay?: { rate: number; baseline: number };
};

/** A hazard that triggers effects on entities */
export type HazardDefinition = {
  id: string;
  /** Event pattern that triggers the hazard check */
  triggerOn: string;
  /** Condition: does this hazard activate? */
  condition: (zone: ZoneState, entity: EntityState, world: WorldState) => boolean;
  /** What happens when the hazard activates */
  effect: (zone: ZoneState, entity: EntityState, world: WorldState, tick: number) => ResolvedEvent[];
};

/** Passive zone tick effect (runs every tick for affected zones) */
export type ZoneTickEffect = {
  id: string;
  /** Condition: which zones get this effect? */
  condition: (zone: ZoneState, world: WorldState) => boolean;
  /** Apply the effect */
  apply: (zone: ZoneState, world: WorldState, tick: number) => ResolvedEvent[];
};

export type EnvironmentCoreConfig = {
  /** Rules that modify zone properties in response to events */
  rules?: EnvironmentRule[];
  /** Hazard definitions */
  hazards?: HazardDefinition[];
  /** Passive zone tick effects */
  tickEffects?: ZoneTickEffect[];
  /** Ring-buffer cap for persisted hazardLog entries (default: 200). */
  maxHazardLog?: number;
};

const DEFAULT_MAX_HAZARD_LOG = 200;

/** Per-world tickEffects registry so world-tick can drive environment tickEffects too. */
const tickEffectsByWorld = new WorldBindingRegistry<ZoneTickEffect[]>();

export type EnvironmentState = {
  /** Zone property overrides/dynamic values: zoneId → property → value */
  dynamics: Record<string, Record<string, number>>;
  /** Active decay timers */
  decays: DecayTimer[];
  /** Hazard activation log */
  hazardLog: HazardEvent[];
};

export type DecayTimer = {
  zoneId: string;
  property: string;
  rate: number;
  baseline: number;
};

export type HazardEvent = {
  hazardId: string;
  zoneId: string;
  entityId: string;
  tick: number;
};

// --- Module ---

export function createEnvironmentCore(config?: EnvironmentCoreConfig): EngineModule {
  const rules = config?.rules ?? [];
  const hazards = config?.hazards ?? [];
  const tickEffects = config?.tickEffects ?? [];
  const maxHazardLog = config?.maxHazardLog ?? DEFAULT_MAX_HAZARD_LOG;
  const unbinders: Array<() => void> = [];

  // Add built-in rules
  const allRules: EnvironmentRule[] = [
    ...getBuiltinRules(),
    ...rules,
  ];

  return {
    id: 'environment-core',
    version: '0.1.0',

    register(ctx) {
      if (tickEffects.length > 0) {
        unbinders.push(tickEffectsByWorld.bind(ctx, tickEffects));
      }
      ctx.persistence.registerNamespace('environment-core', (world: WorldState) => {
        if (tickEffects.length > 0) tickEffectsByWorld.setWorld(world, tickEffects);
        return {
          dynamics: {},
          decays: [],
          hazardLog: [],
        } as EnvironmentState;
      });

      // ⚠ C3/P3 — the TYPED-HAZARD cursor namespace, registered HERE at boot.
      //
      // Found by measurement, and it is `encounter-spawn`'s P8-WL-006 lesson from
      // the other side. The cursor baselines to the CURRENT eventLog length on
      // first access, so that a restored save whose namespace is absent does not
      // re-scan the whole historical log and re-apply every hazard the player ever
      // walked into. But if nothing registers the namespace at boot, the FIRST
      // access happens inside the step itself — after the round's
      // `world.zone.entered` events already exist — and the cursor baselines past
      // them, so the delta is empty and the hazard never fires. Silently.
      //
      // A factory default, not a static object, for exactly the reason
      // `freshEncounterSpawnState` is one: the baseline depends on the world the
      // namespace joins (0 for a fresh world, the full length for a legacy save).
      ctx.persistence.registerNamespace(TYPED_HAZARD_STATE_KEY, (world: WorldState) => {
        const latestCompaction = latestCompactedEventId(world.eventLog);
        return {
          cursor: world.eventLog.length,
          lastTimedTick: world.meta.tick,
          ...(latestCompaction ? { lastCompactedEventId: latestCompaction } : {}),
        };
      });

      // F-01a0af2b / F-2606b318 / F-0ea3776a: rebase the typed-hazards eventLog cursor on log
      // compaction and record event.id (or boundary fallback watermark) so fallback checks never double-subtract.
      ctx.events.on('event.log.compacted', (event, world) => {
        const dropped = typeof event.payload.droppedCount === 'number' ? event.payload.droppedCount : 0;
        rebaseTypedHazardCursor(world, dropped, event.id, event);
      });

      // Register environment rules
      for (const rule of allRules) {
        ctx.events.on(rule.eventPattern, (event, world) => {
          applyEnvironmentRule(rule, event, world);
        });
      }

      // Register hazard checks
      for (const hazard of hazards) {
        ctx.events.on(hazard.triggerOn, (event, world) => {
          checkHazard(hazard, event, world, ctx, maxHazardLog);
        });
      }

      // ⚠ C3/P3 — TYPED hazards are NOT registered here, and measuring why is the
      // finding rather than an inconvenience.
      //
      // `config.hazards` above is closure-captured and gets one listener PER
      // hazard inside this `register()`, so a post-boot write cannot add a
      // listener: the same structural class as `progressionTrees`, which C1
      // measured and reported rather than pretended. An event listener also only
      // receives `world`, not the engine, so it cannot reach the `emitEvent` choke
      // point a player-visible hazard needs.
      //
      // So typed hazards run from the WORLD TICK, scanning the eventLog delta for
      // `world.zone.entered` through a persisted cursor — the pattern
      // `runEncounterSpawnStep` already proved, which has the engine handle and one
      // canonical emit path. See `hazard-interpreter.ts`.

      // Register 'environment-tick' verb for tick processing (decays + tick effects)
      ctx.actions.registerVerb('environment-tick', (action, world) => {
        processDecays(world);
        return processEnvironmentTick(world, tickEffects, action.issuedAtTick);
      });
    },

    init(ctx) {
      const world = ctx.getWorld?.();
      if (tickEffects.length > 0 && world) tickEffectsByWorld.setWorld(world, tickEffects);
    },

    teardown() {
      for (const unbind of unbinders.splice(0)) unbind();
    },
  };
}

// --- State Access ---

function getEnvironmentState(world: WorldState, attach = false): EnvironmentState {
  const existing = world.modules['environment-core'] as EnvironmentState | undefined;
  if (existing) return existing;
  const fresh: EnvironmentState = {
    dynamics: {},
    decays: [],
    hazardLog: [],
  };
  if (attach) {
    world.modules['environment-core'] = fresh;
  }
  return fresh;
}

// --- Zone Property Access ---

/** Check whether a zone carries an explicit or dynamic property (distinguishing 0 from unset). */
export function hasZoneProperty(world: WorldState, zoneId: string, property: string): boolean {
  const zone = world.zones[zoneId];
  if (!zone) return false;
  const state = getEnvironmentState(world);
  if (state.dynamics[zoneId]?.[property] !== undefined) return true;
  return (zone as Record<string, unknown>)[property] !== undefined;
}

/** Get effective zone property value, preserving explicit 0 and falling back only when undefined. */
export function getZonePropertyOrDefault(
  world: WorldState,
  zoneId: string,
  property: string,
  defaultValue: number,
): number {
  const zone = world.zones[zoneId];
  if (!zone) return defaultValue;

  const state = getEnvironmentState(world);
  const dynamic = state.dynamics[zoneId]?.[property];
  if (dynamic !== undefined) return dynamic;

  const base = (zone as Record<string, unknown>)[property] as number | undefined;
  return base ?? defaultValue;
}

/** Get effective zone property value (base + dynamic override) */
export function getZoneProperty(world: WorldState, zoneId: string, property: string): number {
  return getZonePropertyOrDefault(world, zoneId, property, 0);
}

/** Set a dynamic zone property (overrides base) */
export function setZoneProperty(
  world: WorldState,
  zoneId: string,
  property: string,
  value: number,
): void {
  const state = getEnvironmentState(world, true);
  if (!state.dynamics[zoneId]) {
    state.dynamics[zoneId] = {};
  }
  state.dynamics[zoneId][property] = value;
}

/** Modify a zone property by delta */
export function modifyZoneProperty(
  world: WorldState,
  zoneId: string,
  property: string,
  delta: number,
): number {
  const current = getZoneProperty(world, zoneId, property);
  const newValue = current + delta;
  setZoneProperty(world, zoneId, property, newValue);
  return newValue;
}

/** Process environmental decay (call between actions or on tick) */
export function processEnvironmentDecays(world: WorldState): void {
  processDecays(world);
}

/** Run environmental decay + any configured passive zone tickEffects for a round. */
export function runEnvironmentTickStep(world: WorldState, tick: number): ResolvedEvent[] {
  processDecays(world);
  const effects = tickEffectsByWorld.get(world);
  if (!effects || effects.length === 0) return [];
  return processEnvironmentTick(world, effects, tick);
}

/** Get all active hazard events for a zone */
export function getHazardLog(world: WorldState, zoneId?: string): HazardEvent[] {
  const state = getEnvironmentState(world);
  if (zoneId) return state.hazardLog.filter((h) => h.zoneId === zoneId);
  return state.hazardLog;
}

/** Check if a zone has a specific tag */
export function zoneHasTag(world: WorldState, zoneId: string, tag: string): boolean {
  return world.zones[zoneId]?.tags.includes(tag) ?? false;
}

/** Get all entities in a zone */
export function entitiesInZone(world: WorldState, zoneId: string): EntityState[] {
  return Object.values(world.entities).filter((e) => e.zoneId === zoneId);
}

// --- Built-in Rules ---

function getBuiltinRules(): EnvironmentRule[] {
  return [
    // Combat raises noise in the zone
    {
      id: 'combat-noise',
      eventPattern: 'combat.contact.hit',
      property: 'noise',
      delta: 3,
      decay: { rate: 1, baseline: 0 },
    },
    // Missed attacks still make noise
    {
      id: 'combat-miss-noise',
      eventPattern: 'combat.contact.miss',
      property: 'noise',
      delta: 2,
      decay: { rate: 1, baseline: 0 },
    },
    // Entity defeat is very noticeable
    {
      id: 'defeat-noise',
      eventPattern: 'combat.entity.defeated',
      property: 'noise',
      delta: 5,
      decay: { rate: 2, baseline: 0 },
    },
    // Zone entry adds minor noise
    {
      id: 'entry-noise',
      eventPattern: 'world.zone.entered',
      property: 'noise',
      delta: 1,
      decay: { rate: 1, baseline: 0 },
    },
  ];
}

// --- Internal ---

function applyEnvironmentRule(
  rule: EnvironmentRule,
  event: ResolvedEvent,
  world: WorldState,
): void {
  const zoneId = getEventZoneId(event, world);
  if (!zoneId) return;

  const zone = world.zones[zoneId];
  if (!zone) return;

  const delta = typeof rule.delta === 'function'
    ? rule.delta(event, zone, world)
    : rule.delta;

  modifyZoneProperty(world, zoneId, rule.property, delta);

  // Register decay if configured
  if (rule.decay) {
    const state = getEnvironmentState(world, true);
    // Only add decay if one doesn't already exist for this zone+property
    const existing = state.decays.find(
      (d) => d.zoneId === zoneId && d.property === rule.property,
    );
    if (!existing) {
      state.decays.push({
        zoneId,
        property: rule.property,
        rate: rule.decay.rate,
        baseline: rule.decay.baseline,
      });
    }
  }
}

function checkHazard(
  hazard: HazardDefinition,
  event: ResolvedEvent,
  world: WorldState,
  ctx: ModuleRegistrationContext,
  maxHazardLog: number,
): void {
  const zoneId = getEventZoneId(event, world);
  if (!zoneId) return;

  const zone = world.zones[zoneId];
  if (!zone) return;

  // Check all entities in the zone
  for (const entity of Object.values(world.entities)) {
    if (entity.zoneId !== zoneId) continue;
    if (hazard.condition(zone, entity, world)) {
      const produced = hazard.effect(zone, entity, world, event.tick);
      if (Array.isArray(produced)) {
        for (const ev of produced) {
          ctx.events.emit(ev);
        }
      }
      const state = getEnvironmentState(world, true);
      state.hazardLog.push({
        hazardId: hazard.id,
        zoneId,
        entityId: entity.id,
        tick: event.tick,
      });
      while (state.hazardLog.length > maxHazardLog) {
        state.hazardLog.shift();
      }
    }
  }
}

function processDecays(world: WorldState): void {
  const existing = world.modules['environment-core'] as EnvironmentState | undefined;
  if (!existing || existing.decays.length === 0) return;
  const state = existing;
  const toRemove: number[] = [];

  for (let i = 0; i < state.decays.length; i++) {
    const decay = state.decays[i];
    const current = getZoneProperty(world, decay.zoneId, decay.property);

    // Drop invalid or stalled decay timers (F-637d5f98): zero/negative or non-finite rate,
    // or non-finite current/baseline values that would stall or diverge forever.
    if (
      !Number.isFinite(decay.rate) ||
      decay.rate <= 0 ||
      !Number.isFinite(decay.baseline) ||
      !Number.isFinite(current)
    ) {
      if (Number.isFinite(decay.baseline) && !Number.isFinite(current)) {
        setZoneProperty(world, decay.zoneId, decay.property, decay.baseline);
      }
      toRemove.push(i);
      continue;
    }

    if (Math.abs(current - decay.baseline) < 0.01) {
      // Close enough to baseline, remove the decay timer
      setZoneProperty(world, decay.zoneId, decay.property, decay.baseline);
      toRemove.push(i);
      continue;
    }

    // Move toward baseline
    const direction = current > decay.baseline ? -1 : 1;
    const step = Math.min(decay.rate, Math.abs(current - decay.baseline));
    modifyZoneProperty(world, decay.zoneId, decay.property, direction * step);
  }

  // Remove completed decays (reverse to maintain indices)
  for (let i = toRemove.length - 1; i >= 0; i--) {
    state.decays.splice(toRemove[i], 1);
  }
}

function processEnvironmentTick(
  world: WorldState,
  tickEffects: ZoneTickEffect[],
  tick: number,
): ResolvedEvent[] {
  const events: ResolvedEvent[] = [];

  for (const zone of Object.values(world.zones)) {
    for (const effect of tickEffects) {
      if (effect.condition(zone, world)) {
        events.push(...effect.apply(zone, world, tick));
      }
    }
  }

  return events;
}

function getEventZoneId(event: ResolvedEvent, world: WorldState): string | undefined {
  if (event.payload.zoneId) return event.payload.zoneId as string;
  if (event.actorId) return world.entities[event.actorId]?.zoneId;
  if (event.targetIds?.[0]) return world.entities[event.targetIds[0]]?.zoneId;
  return undefined;
}
