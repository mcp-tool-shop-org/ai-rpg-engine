// district-core — spatial memory layer
// Districts aggregate zone-level signals into persistent informational state.
// Alert pressure, rumor density, intruder likelihood, surveillance, commerce,
// and morale rise from events and decay over time, giving the world spatial memory.
// v1.4: commerce + morale metrics with baseline-seeking decay

import type {
  EngineModule,
  WorldState,
  ResolvedEvent,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { getZonePropertyOrDefault, hasZoneProperty } from './environment-core.js';
import { resolveEntityFaction, getFactionCognition } from './faction-cognition.js';
import { WorldBindingRegistry } from './world-binding.js';

// --- Types ---

export type DistrictMetrics = {
  /** Rises from combat and hostile events, decays over time */
  alertPressure: number;
  /** Rises from rumor propagation events */
  rumorDensity: number;
  /** Rises from non-faction entity sightings in the district */
  intruderLikelihood: number;
  /** Faction presence strength — higher means more watchful */
  surveillance: number;
  /** Aggregated environmental stability from constituent zones */
  stability: number;
  /** Economic activity — decays toward 50 baseline */
  commerce: number;
  /** Populace spirit — decays toward 50 baseline */
  morale: number;
};

export type DistrictDefinition = {
  id: string;
  name: string;
  zoneIds: string[];
  tags: string[];
  controllingFaction?: string;
  baseMetrics?: Partial<DistrictMetrics>;
  /** Explicit stability scale multiplier onto 0-100 (`10` for 0-10 zone-average districts, `1` for 0-100 authored districts). */
  stabilityScale?: 1 | 10;
};

export type DistrictState = DistrictMetrics & {
  lastUpdateTick: number;
  eventCount: number;
};

export type DistrictDecayConfig = {
  /** Base decay rate per tick (default: 1) */
  decayRate: number;
  /** Minimum metric value (default: 0) */
  floor: number;
};

export type DistrictCoreConfig = {
  districts: DistrictDefinition[];
  decay?: Partial<DistrictDecayConfig>;
};

type ModuleState = {
  districts: Record<string, DistrictState>;
  zoneToDistrict: Record<string, string>;
  definitions: Record<string, DistrictDefinition>;
};

const DEFAULT_METRICS: DistrictMetrics = {
  alertPressure: 0,
  rumorDensity: 0,
  intruderLikelihood: 0,
  surveillance: 0,
  stability: 5,
  commerce: 50,
  morale: 50,
};

const DEFAULT_DECAY: DistrictDecayConfig = {
  decayRate: 1,
  floor: 0,
};

// --- Seeding ---------------------------------------------------------------

/**
 * Write one district definition into a district-core state object.
 *
 * The single definition of what "a district in world state" means. Used by
 * {@link createDistrictCore} at construction and by
 * {@link ingestDistrictDefinitions} at content intake, so a district that
 * arrives from an exported pack is byte-identical to one a pack authored in
 * code. Duplicating this loop in the intake path is exactly how the two would
 * drift apart.
 */
function seedDistrict(state: ModuleState, def: DistrictDefinition): void {
  state.definitions[def.id] = def;
  state.districts[def.id] = {
    ...DEFAULT_METRICS,
    ...def.baseMetrics,
    lastUpdateTick: 0,
    eventCount: 0,
  };
  for (const zoneId of def.zoneIds) {
    state.zoneToDistrict[zoneId] = def.id;
  }
}

/**
 * Route district definitions into an ALREADY-BOOTED world (C1's intake seam).
 *
 * This module keeps its definitions in world state rather than in a construction
 * closure, which is the whole reason `districts` is routable post-boot at all —
 * `getModuleState(world)` is what every reader here calls, so a write lands and
 * is seen. (Its two siblings in C0's "three cheap wire gaps" are not so lucky:
 * progression-core closure-captures its tree Map, and buildCatalog is consumed
 * before a world exists. See `MODULE_INTAKE_KEYS` in content-schema.)
 *
 * Re-ingesting an existing id replaces it, matching `addZone`/`addEntity`.
 * Returns the number of definitions written.
 *
 * @param store a `WorldStore` — typed structurally so this module does not have
 *   to import the class and invert nothing.
 */
export function ingestDistrictDefinitions(
  store: { state: WorldState; setModuleState?: (id: string, value: unknown) => void },
  defs: readonly DistrictDefinition[],
): number {
  if (defs.length === 0) return 0;
  const world = store.state;
  const existing = world.modules['district-core'] as ModuleState | undefined;
  const state: ModuleState = existing ?? { districts: {}, zoneToDistrict: {}, definitions: {} };
  for (const def of defs) seedDistrict(state, structuredClone(def) as DistrictDefinition);
  // The namespace is normally present (registerNamespace ran at init). Writing it
  // back covers the case where a caller applies content to a world whose
  // district-core namespace was never initialised — without this, every write
  // would land on a throwaway object and vanish silently.
  world.modules['district-core'] = state;
  return defs.length;
}

// --- Module ---

const decayConfigByWorld = new WorldBindingRegistry<DistrictDecayConfig>();

export function createDistrictCore(config: DistrictCoreConfig): EngineModule {
  const decayConfig: DistrictDecayConfig = { ...DEFAULT_DECAY, ...config.decay };
  const unbinders: Array<() => void> = [];

  const buildInitialState = (): ModuleState => {
    const state: ModuleState = {
      districts: {},
      zoneToDistrict: {},
      definitions: {},
    };
    for (const def of config.districts) seedDistrict(state, structuredClone(def));
    return state;
  };

  return {
    id: 'district-core',
    version: '0.1.0',
    dependsOn: ['environment-core'],

    register(ctx) {
      unbinders.push(decayConfigByWorld.bind(ctx, decayConfig));
      ctx.persistence.registerNamespace('district-core', (world: WorldState) => {
        decayConfigByWorld.setWorld(world, decayConfig);
        return buildInitialState();
      });

      // Combat raises alert pressure in the district
      ctx.events.on('combat.*', (event, world) => {
        const districtId = getEventDistrictId(event, world);
        if (!districtId) return;
        const state = getModuleState(world);
        const district = state.districts[districtId];
        if (!district) return;

        const delta = event.type === 'combat.entity.defeated' ? 8 : 4;
        district.alertPressure = Math.min(100, district.alertPressure + delta);
        district.eventCount++;
        district.lastUpdateTick = event.tick;
      });

      // Zone entry raises intruder likelihood if entity is not from controlling faction
      ctx.events.on('world.zone.entered', (event, world) => {
        const zoneId = event.payload.zoneId as string;
        const districtId = getDistrictForZone(world, zoneId);
        if (!districtId) return;

        const state = getModuleState(world);
        const district = state.districts[districtId];
        const def = state.definitions[districtId];
        if (!district || !def) return;

        const actorId = event.actorId;
        if (!actorId) return;

        // Non-faction members raise intruder likelihood
        if (def.controllingFaction) {
          const actorFaction = resolveEntityFaction(world, actorId);
          if (actorFaction !== def.controllingFaction) {
            district.intruderLikelihood = Math.min(100, district.intruderLikelihood + 10);
          }
        }

        district.eventCount++;
        district.lastUpdateTick = event.tick;
      });

      // Combat defeats depress morale
      ctx.events.on('combat.entity.defeated', (event, world) => {
        const districtId = getEventDistrictId(event, world);
        if (!districtId) return;
        const state = getModuleState(world);
        const district = state.districts[districtId];
        if (!district) return;
        district.morale = Math.max(0, district.morale - 3);
      });

      // Trade activity boosts commerce
      ctx.events.on('inventory.item.received', (event, world) => {
        const districtId = getEventDistrictId(event, world);
        if (!districtId) return;
        const state = getModuleState(world);
        const district = state.districts[districtId];
        if (!district) return;
        district.commerce = Math.min(100, district.commerce + 3);
        district.lastUpdateTick = event.tick;
      });

      // Social interaction lifts morale
      ctx.events.on('dialogue.choice.selected', (event, world) => {
        const districtId = getEventDistrictId(event, world);
        if (!districtId) return;
        const state = getModuleState(world);
        const district = state.districts[districtId];
        if (!district) return;
        district.morale = Math.min(100, district.morale + 1);
      });

      // Rumor events raise rumor density
      ctx.events.on('rumor.belief.propagated', (event, world) => {
        const factionId = event.payload.factionId as string;
        // Find districts controlled by this faction
        const state = getModuleState(world);
        for (const [dId, def] of Object.entries(state.definitions)) {
          if (def.controllingFaction === factionId) {
            const district = state.districts[dId];
            if (district) {
              district.rumorDensity = Math.min(100, district.rumorDensity + 5);
              district.lastUpdateTick = event.tick;
            }
          }
        }
      });

      // District tick: decay metrics, update surveillance, sync stability
      ctx.actions.registerVerb('district-tick', (_action, world) => {
        processDistrictTick(world, decayConfig);
        return [];
      });
    },

    init(ctx) {
      const world = ctx.getWorld?.();
      if (world) decayConfigByWorld.setWorld(world, decayConfig);
    },

    teardown() {
      for (const unbind of unbinders.splice(0)) unbind();
    },
  };
}

// --- State Access ---

function getModuleState(world: WorldState): ModuleState {
  return (world.modules['district-core'] ?? {
    districts: {},
    zoneToDistrict: {},
    definitions: {},
  }) as ModuleState;
}

/** Get the district a zone belongs to */
export function getDistrictForZone(world: WorldState, zoneId: string): string | undefined {
  return getModuleState(world).zoneToDistrict[zoneId];
}

/** Get district state */
export function getDistrictState(world: WorldState, districtId: string): DistrictState | undefined {
  return getModuleState(world).districts[districtId];
}

/** Get district definition */
export function getDistrictDefinition(world: WorldState, districtId: string): DistrictDefinition | undefined {
  return getModuleState(world).definitions[districtId];
}

/** Get all district IDs */
export function getAllDistrictIds(world: WorldState): string[] {
  return Object.keys(getModuleState(world).districts);
}

/** Get a specific district metric */
export function getDistrictMetric(
  world: WorldState,
  districtId: string,
  metric: keyof DistrictMetrics,
): number {
  const state = getModuleState(world).districts[districtId];
  return state?.[metric] ?? 0;
}

/** Manually modify a district metric */
export function modifyDistrictMetric(
  world: WorldState,
  districtId: string,
  metric: keyof DistrictMetrics,
  delta: number,
): void {
  const state = getModuleState(world).districts[districtId];
  if (!state) return;
  state[metric] = Math.max(0, Math.min(100, state[metric] + delta));
}

// --- District-Aware Hooks (A4) ---

/**
 * Check if a district is on high alert.
 * Useful for AI intent selection — patrol tendency increases in alert districts.
 */
export function isDistrictOnAlert(world: WorldState, districtId: string): boolean {
  const state = getModuleState(world).districts[districtId];
  return (state?.alertPressure ?? 0) > 30;
}

/**
 * Get the combined threat level of a district.
 * Factors: alert pressure, intruder likelihood, rumor density.
 */
export function getDistrictThreatLevel(world: WorldState, districtId: string): number {
  const state = getModuleState(world).districts[districtId];
  if (!state) return 0;
  const base = state.alertPressure * 0.4 +
    state.intruderLikelihood * 0.35 +
    state.rumorDensity * 0.25;
  // Low morale amplifies perceived threat
  const moralePenalty = state.morale < 30 ? (30 - state.morale) * 0.1 : 0;
  return Math.min(100, Math.round(base + moralePenalty));
}

// --- Tick Processing ---

export function processDistrictTick(world: WorldState, decayConfig?: DistrictDecayConfig): void {
  const effectiveDecay = decayConfig ?? decayConfigByWorld.get(world) ?? DEFAULT_DECAY;
  const state = getModuleState(world);

  for (const [districtId, district] of Object.entries(state.districts)) {
    const def = state.definitions[districtId];
    if (!def) continue;

    // Decay metrics toward floor
    district.alertPressure = Math.max(
      effectiveDecay.floor,
      district.alertPressure - effectiveDecay.decayRate,
    );
    district.rumorDensity = Math.max(
      effectiveDecay.floor,
      district.rumorDensity - effectiveDecay.decayRate * 0.5,
    );
    district.intruderLikelihood = Math.max(
      effectiveDecay.floor,
      district.intruderLikelihood - effectiveDecay.decayRate * 0.8,
    );

    // Commerce: baseline-seeking decay toward 50
    const commerceDecay = effectiveDecay.decayRate * 0.5;
    if (district.commerce > 50) {
      district.commerce = Math.max(50, district.commerce - commerceDecay);
    } else if (district.commerce < 50) {
      district.commerce = Math.min(50, district.commerce + commerceDecay);
    }

    // Morale: baseline-seeking decay toward 50
    const moraleDecay = effectiveDecay.decayRate * 0.5;
    if (district.morale > 50) {
      district.morale = Math.max(50, district.morale - moraleDecay);
    } else if (district.morale < 50) {
      district.morale = Math.min(50, district.morale + moraleDecay);
    }

    // Surveillance: presence sets a [0, 100] floor; accumulated deltas above
    // baseline decay gently toward presence baseline rather than being clobbered (F-9958cf1c).
    if (def.controllingFaction) {
      let factionPresence = 0;
      for (const zoneId of def.zoneIds) {
        for (const entity of Object.values(world.entities)) {
          if (entity.zoneId === zoneId && entity.ai) {
            const faction = resolveEntityFaction(world, entity.id);
            if (faction === def.controllingFaction) {
              factionPresence++;
            }
          }
        }
      }
      const presenceTarget = Math.min(100, factionPresence * 15);
      if (district.surveillance < presenceTarget) {
        district.surveillance = presenceTarget;
      } else if (district.surveillance > presenceTarget) {
        district.surveillance = Math.max(
          presenceTarget,
          district.surveillance - effectiveDecay.decayRate,
        );
      }
      district.surveillance = Math.max(0, Math.min(100, district.surveillance));
    }

    // Stability: average stability of constituent zones whenever at least one
    // zone defines stability, preserving explicit 0 instead of `|| 5` (F-9958cf1c).
    let totalStability = 0;
    let zoneCount = 0;
    let anyZoneHasStability = false;
    for (const zoneId of def.zoneIds) {
      if (world.zones[zoneId]) {
        if (hasZoneProperty(world, zoneId, 'stability')) anyZoneHasStability = true;
        totalStability += getZonePropertyOrDefault(world, zoneId, 'stability', 5);
        zoneCount++;
      }
    }
    if (zoneCount > 0 && anyZoneHasStability) {
      district.stability = totalStability / zoneCount;
    }

    // District-aware faction hook: high intruder likelihood boosts faction alert
    if (def.controllingFaction && district.intruderLikelihood > 20) {
      const factionCog = getFactionCognition(world, def.controllingFaction);
      const boost = Math.round(district.intruderLikelihood * 0.1);
      factionCog.alertLevel = Math.min(100, factionCog.alertLevel + boost);
    }
  }
}

// --- Internal Helpers ---

function getEventDistrictId(event: ResolvedEvent, world: WorldState): string | undefined {
  const zoneId = getEventZoneId(event, world);
  if (!zoneId) return undefined;
  return getDistrictForZone(world, zoneId);
}

function getEventZoneId(event: ResolvedEvent, world: WorldState): string | undefined {
  if (event.payload.zoneId) return event.payload.zoneId as string;
  if (event.actorId) return world.entities[event.actorId]?.zoneId;
  if (event.targetIds?.[0]) return world.entities[event.targetIds[0]]?.zoneId;
  return undefined;
}
