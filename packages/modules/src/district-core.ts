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

/** Fixed-point denominator for q1e6 rational district dynamics (1_000_000 === 1.0). */
export const DISTRICT_Q1E6 = 1_000_000;

/** Canonical dynamics version enabling Pillar 3 q1e6 pressure/wear + Schmitt-trigger dwellRounds. */
export const DISTRICT_DYNAMICS_V2 = 2;

export type DistrictState = DistrictMetrics & {
  lastUpdateTick: number;
  eventCount: number;
  /** q1e6 integer pressure (0..1_000_000). Present only when districtDynamicsVersion >= 1. */
  pressureQ?: number;
  /** q1e6 integer structural wear (0..1_000_000). Present only when districtDynamicsVersion >= 1. */
  wearQ?: number;
  /** q1e6 canonical effective stability (0..100_000_000). Present only when districtDynamicsVersion >= 1. */
  effectiveStabilityQ?: number;
  /** Schmitt-trigger dwell counters per candidate ZoneCondition. Present only when districtDynamicsVersion >= 1. */
  dwellRounds?: Record<string, number>;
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
  /**
   * Opt-in living-world dynamics version (Pillar 3, F-a55af12f).
   * - Omit or 0: legacy v4.1 byte-identical behavior (zero extra fields).
   * - >= 1 (canonical `2`): enables q1e6 integer pressureQ, wearQ, effectiveStabilityQ,
   *   and Schmitt-trigger dwellRounds inside `world.modules['district-core']`.
   */
  districtDynamicsVersion?: number;
};

type ModuleState = {
  districts: Record<string, DistrictState>;
  zoneToDistrict: Record<string, string>;
  definitions: Record<string, DistrictDefinition>;
  dynamicsVersion?: number;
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
function clampInt(min: number, max: number, value: number): number {
  const n = Math.trunc(value);
  return n < min ? min : n > max ? max : n;
}

function safetyGlobalFor(world: WorldState, districtId: string): number {
  const raw = world.globals?.[`district_${districtId}_safety`];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function stabilityScaleFor(def: DistrictDefinition | undefined, stability: number): 1 | 10 {
  if (def?.stabilityScale === 1 || def?.stabilityScale === 10) return def.stabilityScale;
  if (def?.baseMetrics?.stability !== undefined) return def.baseMetrics.stability > 10 ? 1 : 10;
  return stability <= 10 ? 10 : 1;
}

function computeEffectiveStabilityQ(
  district: DistrictState,
  def: DistrictDefinition | undefined,
  safetyGlobal: number,
): number {
  const scale = stabilityScaleFor(def, district.stability);
  const baseScaled = Math.round(district.stability * scale);
  const wearPenalty = Math.floor(((district.wearQ ?? 0) * 60) / DISTRICT_Q1E6);
  const eff = Math.max(0, Math.min(100, baseScaled + Math.round(safetyGlobal) - wearPenalty));
  return eff * DISTRICT_Q1E6;
}

function seedDistrict(state: ModuleState, def: DistrictDefinition): void {
  state.definitions[def.id] = def;
  const seeded: DistrictState = {
    ...DEFAULT_METRICS,
    ...def.baseMetrics,
    lastUpdateTick: 0,
    eventCount: 0,
  };
  if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
    seeded.pressureQ = 0;
    seeded.wearQ = 0;
    seeded.effectiveStabilityQ = computeEffectiveStabilityQ(seeded, def, 0);
    seeded.dwellRounds = {};
  }
  state.districts[def.id] = seeded;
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
  const dynamicsVersion =
    typeof config.districtDynamicsVersion === 'number' && config.districtDynamicsVersion >= 1
      ? Math.trunc(config.districtDynamicsVersion)
      : undefined;
  const unbinders: Array<() => void> = [];

  const buildInitialState = (): ModuleState => {
    const state: ModuleState = {
      districts: {},
      zoneToDistrict: {},
      definitions: {},
      ...(dynamicsVersion !== undefined ? { dynamicsVersion } : {}),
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
        if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
          const pressureAdd = event.type === 'combat.entity.defeated' ? 180_000 : 45_000;
          const wearAdd = event.type === 'combat.entity.defeated' ? 140_000 : 30_000;
          district.pressureQ = clampInt(0, DISTRICT_Q1E6, (district.pressureQ ?? 0) + pressureAdd);
          district.wearQ = clampInt(0, DISTRICT_Q1E6, (district.wearQ ?? 0) + wearAdd);
          district.effectiveStabilityQ = computeEffectiveStabilityQ(
            district,
            state.definitions[districtId],
            safetyGlobalFor(world, districtId),
          );
        }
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
            if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
              district.pressureQ = clampInt(0, DISTRICT_Q1E6, (district.pressureQ ?? 0) + 60_000);
            }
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
        const moraleDrop = state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1 ? 8 : 3;
        district.morale = Math.max(0, district.morale - moraleDrop);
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
              if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
                district.pressureQ = clampInt(0, DISTRICT_Q1E6, (district.pressureQ ?? 0) + 50_000);
              }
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

/** Return the active district dynamics version (0 when legacy v4.1 mode). */
export function getDistrictDynamicsVersion(world: WorldState): number {
  const raw = (world.modules['district-core'] as ModuleState | undefined)?.dynamicsVersion;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/**
 * Enable or query v2 q1e6 district dynamics on an existing world state, initializing
 * missing q1e6 fields deterministically on every district.
 */
export function enableDistrictDynamics(world: WorldState, version = DISTRICT_DYNAMICS_V2): void {
  const state = getModuleState(world);
  state.dynamicsVersion = Math.max(1, Math.trunc(version));
  for (const [districtId, district] of Object.entries(state.districts)) {
    const def = state.definitions[districtId];
    if (district.pressureQ === undefined) district.pressureQ = 0;
    if (district.wearQ === undefined) district.wearQ = 0;
    if (district.dwellRounds === undefined) district.dwellRounds = {};
    district.effectiveStabilityQ = computeEffectiveStabilityQ(
      district,
      def,
      safetyGlobalFor(world, districtId),
    );
  }
  world.modules['district-core'] = state;
}

/**
 * Accrue exact integer q1e6 pressure/wear and optional morale delta onto a
 * district (activates v2 fields on the district if dynamicsVersion >= 1).
 */
export function accrueDistrictDynamics(
  world: WorldState,
  districtId: string,
  deltas: { pressureQ?: number; wearQ?: number; moraleDelta?: number },
): void {
  const state = getModuleState(world);
  const district = state.districts[districtId];
  if (!district) return;
  if (deltas.pressureQ !== undefined) {
    district.pressureQ = clampInt(0, DISTRICT_Q1E6, (district.pressureQ ?? 0) + deltas.pressureQ);
  }
  if (deltas.wearQ !== undefined) {
    district.wearQ = clampInt(0, DISTRICT_Q1E6, (district.wearQ ?? 0) + deltas.wearQ);
  }
  if (deltas.moraleDelta !== undefined) {
    district.morale = Math.max(0, Math.min(100, district.morale + deltas.moraleDelta));
  }
  if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
    district.dwellRounds ??= {};
    district.effectiveStabilityQ = computeEffectiveStabilityQ(
      district,
      state.definitions[districtId],
      safetyGlobalFor(world, districtId),
    );
  }
}

/**
 * Unified 0..100 effective district stability unifying `district.stability`,
 * `stabilityScale` (1 vs 10), `world.globals['district_<id>_safety']`, and v2 `wearQ`.
 *
 * When legacy v4.1 mode is active (no dynamicsVersion, no safety global, default
 * 0-10 scale), returns `(district.stability ?? 5) * 10` identically.
 */
export function getDistrictEffectiveStability(world: WorldState, districtId: string): number {
  const state = getModuleState(world);
  const district = state.districts[districtId];
  if (!district) return 50;
  const def = state.definitions[districtId];
  const safety = safetyGlobalFor(world, districtId);
  if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
    const effQ = computeEffectiveStabilityQ(district, def, safety);
    return Math.round(effQ / DISTRICT_Q1E6);
  }
  const scale = stabilityScaleFor(def, district.stability);
  return Math.max(0, Math.min(100, Math.round(district.stability * scale + safety)));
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

    // Pillar 3 (F-a55af12f): exact q1e6 integer pressure/wear relaxation & safety unification
    if (state.dynamicsVersion !== undefined && state.dynamicsVersion >= 1) {
      const safety = safetyGlobalFor(world, districtId);
      let pressureQ = district.pressureQ ?? 0;
      let wearQ = district.wearQ ?? 0;

      // Unify split-brain with defeat-fallout's negative district_<id>_safety
      if (safety < 0) {
        const safetyWearFloor = clampInt(0, DISTRICT_Q1E6, Math.round(Math.abs(safety) * 20_000));
        if (wearQ < safetyWearFloor) wearQ = safetyWearFloor;
        const safetyPressureFloor = clampInt(0, DISTRICT_Q1E6, Math.round(Math.abs(safety) * 15_000));
        if (pressureQ < safetyPressureFloor) pressureQ = safetyPressureFloor;
      }

      // Sustained high alertPressure feeds rational pressureQ
      if (district.alertPressure >= 25) {
        pressureQ = clampInt(0, DISTRICT_Q1E6, pressureQ + Math.round(district.alertPressure * 1_200));
      }

      // Sustained high pressure converts into structural wearQ; quiet districts slowly heal
      if (pressureQ >= 400_000) {
        wearQ = clampInt(0, DISTRICT_Q1E6, wearQ + Math.floor((pressureQ - 300_000) / 5));
      } else if (pressureQ < 200_000 && wearQ > 0) {
        wearQ = clampInt(0, DISTRICT_Q1E6, wearQ - 15_000);
      }

      // Deterministic integer relaxation on pressureQ
      pressureQ = clampInt(0, DISTRICT_Q1E6, pressureQ - 35_000);

      district.pressureQ = pressureQ;
      district.wearQ = wearQ;
      district.dwellRounds ??= {};
      district.effectiveStabilityQ = computeEffectiveStabilityQ(district, def, safety);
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
