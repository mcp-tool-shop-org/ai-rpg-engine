// Default ReplayProducer — runs the project's Engine for experiment batches.
// Hosts may inject their own producer; this is the in-package seam so
// /experiment-run, /experiment-sweep, and /analyze-balance execute real
// simulations instead of printing plan-only stubs.
//
// F-266fa463: When a well-shaped ContentPack is available (in-memory or loaded
// from disk), boots it via `@ai-rpg-engine/modules` `bootContentPack` and steps
// full player + companion + NPC + `runWorldTick` rounds. Preserves the injected
// Engine constructor seam and `'advance-round'` mode for legacy stubs/tests,
// and snapshots/restores the global status registry around every run.
//
// F-555e8bd1: Emits `{ ticks, metadata }` replay envelopes with explicit
// provenance (`source`/`provenance`, `simulationMode`, `packSource`,
// `packPath`, `packId`, `seed`, `tickLimit`, `syntheticFallback`).
//
// F-785bdba0: Separates input parameter overrides from measured output metrics
// in `deriveTickMetrics()`, reading real district/encounter/event state.

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withinRootRealSync } from './apply-preview.js';
import {
  bootContentPack,
  runSimulationBatch,
  combatCore,
  inventoryCore,
  traversalCore,
  statusCore,
  createCognitionCore,
  createEnvironmentCore,
  createDistrictCore,
  createEncounterSpawn,
  createQuestCore,
  createDialogueCore,
  createProgressionCore,
  createWorldTick,
  createStandardChannels,
  createAbilityCore,
  registerStatusDefinitions,
  getRegisteredStatusIds,
  getStatusDefinition,
  clearStatusRegistry,
  runWorldTick,
  selectActionForEntity,
  getPartyState,
  getActiveCompanions,
  getAllDistrictIds,
  getDistrictState,
  getEncounterSpawnState,
  type BootContentPackOptions,
  type SimulationPolicyId,
  type SimulationBatchInput,
  type SimulationBatchReport,
} from '@ai-rpg-engine/modules';
import {
  Engine as CoreEngine,
  type Engine,
  type RulesetDefinition,
  type WorldState,
} from '@ai-rpg-engine/core';
import {
  applyContentPack as schemaApplyContentPack,
  extractSessionContent as schemaExtractSessionContent,
  type ContentPack,
  type StatusDefinition,
} from '@ai-rpg-engine/content-schema';
import type { ReplayProducer } from './chat-experiments.js';

const DEFAULT_TICK_LIMIT = 30;
const MAX_TICK_LIMIT = 1000;

export type SimulationMode = 'full-round' | 'advance-round';
export type ReplayProvenanceSource = 'simulation' | 'advance-round' | 'synthetic';

export type ReplayMetadata = {
  source: ReplayProvenanceSource;
  provenance: ReplayProvenanceSource;
  simulationMode?: SimulationMode;
  packSource?: 'in-memory' | 'disk' | 'none';
  packPath?: string;
  packId?: string;
  policy?: SimulationPolicyId;
  seed: number;
  tickLimit: number;
  syntheticFallback: boolean;
  parameterOverrides?: Record<string, number | string | boolean>;
};

export type ReplayEnvelope = {
  ticks: Array<{
    tick: number;
    events?: Array<{
      tick: number;
      type: string;
      source?: string;
      target?: string;
      actorId?: string;
      payload?: Record<string, unknown>;
    }>;
    alertPressure: number;
    rumorSpread: number;
    hostility: number;
    encounterActive: boolean;
    metrics: Record<string, number>;
  }>;
  metadata: ReplayMetadata;
};

export type EngineLike = {
  store: { state: { globals: Record<string, string | number | boolean> } };
  advanceRound: (rounds?: number) => unknown[];
  queryEvents: () => Array<{ tick: number; type: string; actorId?: string; payload?: Record<string, unknown> }>;
};

export type EngineConstructor = new (options: {
  manifest: {
    id: string;
    title: string;
    version: string;
    engineVersion: string;
    ruleset: string;
    modules: string[];
    contentPacks: string[];
  };
  seed?: number;
  modules?: unknown[];
  ruleset?: RulesetDefinition;
}) => EngineLike;

export type DefaultReplayProducerOptions = {
  projectRoot?: string;
  /** Sidecar pack JSON (emit-pack --write path, or `--content`). */
  contentPath?: string;
  /** In-memory ContentPack draft (takes precedence over disk lookup when provided). */
  pack?: unknown;
  /**
   * Simulation stepping mode.
   * - `'full-round'` (default when a well-shaped ContentPack is available and no custom Engine is injected):
   *   boots via `@ai-rpg-engine/modules` `bootContentPack` and steps full player + companion + NPC + `runWorldTick` rounds.
   * - `'advance-round'`: legacy `Engine` + `advanceRound(1)` path (used automatically for injected `Engine` stubs).
   */
  simulationMode?: SimulationMode;
  /** Player action policy in full-round simulation (default `'explore'`). */
  policy?: SimulationPolicyId;
  /** Inject Engine so hosts/tests can swap without hitting core. */
  Engine?: EngineConstructor;
  /** Inject applyContentPack so tests can observe pack load without core. */
  applyContentPack?: (engine: EngineLike, pack: unknown) => void;
  /** Explicitly opt in to synthetic linear tick fallback when Engine simulation throws. Default: false (fail closed). */
  allowSyntheticFallback?: boolean;
  /**
   * Legacy compatibility opt-in: allow input parameter override keys
   * (`alertGain`, `rumorClarity`, `escalationGain`) to be read as fallback
   * output metrics in `deriveTickMetrics()`. Default: false (F-785bdba0).
   */
  legacyGlobalMetricFallback?: boolean;
};

export type SimulationPackBatchOptions = Omit<SimulationBatchInput, 'pack'> & {
  projectRoot?: string;
  contentPath?: string;
  pack?: ContentPack;
  bootOptions?: Omit<BootContentPackOptions, 'seed'>;
};

let cachedEngine: EngineConstructor | null | undefined;
let cachedApply: ((engine: unknown, pack: unknown, options?: unknown) => unknown) | null | undefined;
let cachedExtract: ((pack: unknown) => { progressionTrees?: unknown[] }) | null | undefined;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Duck-types a RulesetDefinition (types.ts:571-582 — id/name/version/stats/
 * resources/verbs/... required) closely enough to trust threading it into
 * EngineOptions.ruleset. Mirrors emit-pack.ts's classifyDocument standalone-
 * ruleset check (F-8ec253bf: id/name/stats/resources/verbs) rather than
 * inventing a stricter gate — that check is this codebase's existing
 * convention for "is this really a RulesetDefinition object."
 */
function isWellShapedRulesetDefinition(v: Record<string, unknown>): boolean {
  return typeof v.id === 'string'
    && typeof v.name === 'string'
    && Array.isArray(v.stats)
    && Array.isArray(v.resources)
    && Array.isArray(v.verbs);
}

/**
 * Check whether an unknown pack object looks like a bootable ContentPack
 * (has a non-empty zones array so `bootContentPack` can materialize a world).
 */
function isWellShapedContentPack(v: unknown): v is ContentPack {
  return isRecord(v) && Array.isArray(v.zones) && v.zones.length > 0;
}

function extractPackId(pack: unknown): string | undefined {
  if (!isRecord(pack)) return undefined;
  if (isRecord(pack.meta) && typeof pack.meta.id === 'string' && pack.meta.id.length > 0) {
    return pack.meta.id;
  }
  if (isRecord(pack.manifest) && typeof pack.manifest.id === 'string' && pack.manifest.id.length > 0) {
    return pack.manifest.id;
  }
  if (typeof pack.id === 'string' && pack.id.length > 0) {
    return pack.id;
  }
  return undefined;
}

function snapshotStatusRegistry(): StatusDefinition[] {
  try {
    const ids = getRegisteredStatusIds();
    const defs: StatusDefinition[] = [];
    for (const id of ids) {
      const def = getStatusDefinition(id);
      if (def) defs.push(def);
    }
    return defs;
  } catch {
    return [];
  }
}

function restoreStatusRegistry(snapshot: StatusDefinition[]): void {
  try {
    clearStatusRegistry();
    if (snapshot.length > 0) {
      registerStatusDefinitions(snapshot);
    }
  } catch {
    // Best-effort restore
  }
}

/**
 * Isolate process-global status definitions registered during a simulation run
 * so sequential experiments across different packs never leak definitions
 * (F-266fa463).
 */
function withIsolatedStatusRegistry<T>(fn: () => T): T {
  const snapshot = snapshotStatusRegistry();
  try {
    return fn();
  } finally {
    restoreStatusRegistry(snapshot);
  }
}

function loadEngineSync(): EngineConstructor | null {
  if (cachedEngine !== undefined) return cachedEngine;
  cachedEngine = typeof CoreEngine === 'function'
    ? (CoreEngine as unknown as EngineConstructor)
    : null;
  return cachedEngine;
}

function tryPush(into: unknown[], factory: () => unknown): void {
  try {
    const mod = factory();
    if (mod) into.push(mod);
  } catch {
    // One factory failing must not drop the rest of the playable stack.
  }
}

/**
 * Playable module stack for legacy `'advance-round'` execution. Always registers
 * combat-core + inventory-core + cognition + district-core + encounter-spawn
 * (empty tables so intake can merge anchors). Pack-gated: quest-core,
 * dialogue-core, progression-core (trees from extractSessionContent).
 */
function loadPlayableModules(pack: unknown | null): unknown[] {
  const loaded: unknown[] = [];
  tryPush(loaded, () => traversalCore);
  tryPush(loaded, () => statusCore);
  // Status definitions must land in the shared registry before ability-core
  // (or anything else) can resolve status tags by id — registration is a
  // side effect on a process-global registry, not a module factory, so it is
  // guarded with its own try/catch rather than routed through tryPush.
  if (isRecord(pack) && Array.isArray(pack.statuses)) {
    try {
      registerStatusDefinitions(pack.statuses as never);
    } catch {
      // A malformed status definition must not drop the rest of the playable stack.
    }
  }
  const abilities = isRecord(pack) && Array.isArray(pack.abilities) ? pack.abilities : undefined;
  if (abilities) {
    tryPush(loaded, () => createAbilityCore({ abilities: abilities as never }));
  }
  tryPush(loaded, () => combatCore);
  tryPush(loaded, () => inventoryCore);
  tryPush(loaded, () => createCognitionCore());
  tryPush(loaded, () => createEnvironmentCore());
  const districts = isRecord(pack) && Array.isArray(pack.districts) ? pack.districts : [];
  tryPush(loaded, () => createDistrictCore({ districts: districts as never }));
  tryPush(loaded, () => createEncounterSpawn({
    gameId: 'experiment-run',
    encounters: [],
    entityTemplates: [],
    zoneTables: {},
  }));

  const quests = isRecord(pack) && Array.isArray(pack.quests) ? pack.quests : [];
  if (quests.length > 0) {
    tryPush(loaded, () => createQuestCore({ gameId: 'experiment-run', quests: quests as never }));
  }
  const dialogues = isRecord(pack) && Array.isArray(pack.dialogues) ? pack.dialogues : [];
  if (dialogues.length > 0) {
    tryPush(loaded, () => createDialogueCore(dialogues as never));
  }

  let trees: unknown[] = [];
  const extract = loadExtractSync();
  if (pack && extract) {
    try {
      trees = extract(pack).progressionTrees ?? [];
    } catch {
      trees = [];
    }
  }
  tryPush(loaded, () => createProgressionCore({ trees: trees as never }));
  tryPush(loaded, () => createWorldTick());
  return loaded;
}

function loadApplySync(): ((engine: unknown, pack: unknown, options?: unknown) => unknown) | null {
  if (cachedApply !== undefined) return cachedApply;
  cachedApply = typeof schemaApplyContentPack === 'function'
    ? (schemaApplyContentPack as unknown as (engine: unknown, pack: unknown, options?: unknown) => unknown)
    : null;
  return cachedApply;
}

function loadExtractSync(): ((pack: unknown) => { progressionTrees?: unknown[] }) | null {
  if (cachedExtract !== undefined) return cachedExtract;
  cachedExtract = typeof schemaExtractSessionContent === 'function'
    ? (schemaExtractSessionContent as unknown as (pack: unknown) => { progressionTrees?: unknown[] })
    : null;
  return cachedExtract;
}

function loadChannelsSync(): unknown[] {
  try {
    const channels = createStandardChannels();
    return Array.isArray(channels) ? channels : [];
  } catch {
    return [];
  }
}

function clampTicks(tickLimit?: number): number {
  if (tickLimit === undefined || !Number.isFinite(tickLimit)) return DEFAULT_TICK_LIMIT;
  const n = Math.floor(tickLimit);
  if (n < 1) return 1;
  return Math.min(n, MAX_TICK_LIMIT);
}

const PACK_CANDIDATES = [
  'content/pack.json',
  'pack.json',
  'content.json',
];

type ResolvedPack = {
  pack: unknown | null;
  packSource: 'in-memory' | 'disk' | 'none';
  packPath?: string;
  packId?: string;
};

function resolvePackWithPath(
  projectRoot?: string,
  contentPath?: string,
  inMemoryPack?: unknown,
): ResolvedPack {
  if (inMemoryPack !== undefined && isRecord(inMemoryPack)) {
    return {
      pack: inMemoryPack,
      packSource: 'in-memory',
      packId: extractPackId(inMemoryPack),
    };
  }
  if (contentPath) {
    const target = projectRoot ? resolve(projectRoot, contentPath) : contentPath;
    if (projectRoot && !withinRootRealSync(target, projectRoot)) {
      throw new Error(`Refusing contentPath outside project root: ${contentPath}`);
    }
    let stat;
    try {
      stat = lstatSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`Explicit contentPath not found: ${contentPath}`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to load explicit contentPath (${contentPath}): ${msg}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink contentPath: ${contentPath}`);
    }
    let parsed: unknown;
    try {
      const raw = readFileSync(target, 'utf-8');
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to load explicit contentPath (${contentPath}): ${msg}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid explicit contentPath (${contentPath}): expected JSON object`);
    }
    return {
      pack: parsed,
      packSource: 'disk',
      packPath: target,
      packId: extractPackId(parsed),
    };
  }
  const paths: string[] = [];
  if (projectRoot) {
    for (const rel of PACK_CANDIDATES) paths.push(join(projectRoot, rel));
  }
  for (const p of paths) {
    try {
      if (!existsSync(p)) continue;
      if (projectRoot && !withinRootRealSync(p, projectRoot)) continue;
      if (lstatSync(p).isSymbolicLink()) continue;
      const raw = readFileSync(p, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          pack: parsed,
          packSource: 'disk',
          packPath: p,
          packId: extractPackId(parsed),
        };
      }
    } catch {
      // try next candidate
    }
  }
  return { pack: null, packSource: 'none' };
}

/** Load emit-pack output / sidecar / conventional content/pack.json. Sync: ReplayProducer is sync. */
export function loadProjectPack(
  projectRoot?: string,
  contentPath?: string,
): unknown | null {
  return resolvePackWithPath(projectRoot, contentPath).pack;
}

function syntheticReplay(
  seed: number,
  overrides: Record<string, number | string | boolean> | undefined,
  ticks: number,
  resolvedPack: ResolvedPack,
  options: DefaultReplayProducerOptions,
): string {
  const alertBase = overrides?.alertGain !== undefined ? Number(overrides.alertGain) : 0.3;
  const rumorBase = overrides?.rumorClarity !== undefined ? Number(overrides.rumorClarity) : 0.5;
  const hostilityBase = overrides?.escalationGain !== undefined ? Number(overrides.escalationGain) : 0.1;
  const tickData: ReplayEnvelope['ticks'] = [];
  for (let t = 0; t < ticks; t++) {
    const alertPressure = alertBase + (t / ticks) * 0.4 + (seed % 3) * 0.05;
    const rumorSpread = rumorBase + (t / ticks) * 0.3;
    const hostility = hostilityBase + (t / ticks) * 0.3 + (seed % 5) * 0.02;
    const encounterActive = t >= 10 && t <= 10 + 5 + (seed % 3);
    tickData.push({
      tick: t,
      alertPressure,
      rumorSpread,
      hostility,
      encounterActive,
      metrics: {
        alertPressure,
        rumorSpread,
        hostility,
      },
    });
  }
  const envelope: ReplayEnvelope = {
    ticks: tickData,
    metadata: {
      source: 'synthetic',
      provenance: 'synthetic',
      ...(options.simulationMode ? { simulationMode: options.simulationMode } : {}),
      packSource: resolvedPack.packSource,
      ...(resolvedPack.packPath ? { packPath: resolvedPack.packPath } : {}),
      ...(resolvedPack.packId ? { packId: resolvedPack.packId } : {}),
      seed,
      tickLimit: ticks,
      syntheticFallback: true,
      ...(overrides ? { parameterOverrides: overrides } : {}),
    },
  };
  return JSON.stringify(envelope);
}

function numGlobal(
  globals: Record<string, string | number | boolean>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const v = globals[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

function eventRatio(
  events: Array<{ tick: number; type: string }>,
  tick: number,
  pattern: RegExp,
): number {
  const matching = events.filter((e) => e.tick <= tick && pattern.test(e.type)).length;
  return matching / Math.max(tick + 1, 1);
}

function extractEventTarget(event: { payload?: Record<string, unknown> }): string | undefined {
  const payload = event.payload;
  if (!payload || !isRecord(payload)) return undefined;
  for (const key of [
    'targetFactionId',
    'toFactionId',
    'factionId',
    'targetId',
    'target',
    'recipientId',
    'districtId',
    'zoneId',
  ]) {
    const val = payload[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function readDistrictAggregate(world?: WorldState): {
  alertPressure?: number;
  rumorSpread?: number;
  districtStability?: number;
} {
  if (!world) return {};
  try {
    const ids = getAllDistrictIds(world);
    if (ids.length === 0) return {};
    let maxAlert = 0;
    let maxRumor = 0;
    let stabilitySum = 0;
    let count = 0;
    for (const id of ids) {
      const state = getDistrictState(world, id);
      if (!state) continue;
      count++;
      if (typeof state.alertPressure === 'number' && Number.isFinite(state.alertPressure)) {
        maxAlert = Math.max(maxAlert, state.alertPressure);
      }
      if (typeof state.rumorDensity === 'number' && Number.isFinite(state.rumorDensity)) {
        maxRumor = Math.max(maxRumor, state.rumorDensity);
      }
      if (typeof state.stability === 'number' && Number.isFinite(state.stability)) {
        stabilitySum += state.stability;
      }
    }
    if (count === 0) return {};
    return {
      ...(maxAlert > 0 ? { alertPressure: Math.min(1, maxAlert / 100) } : {}),
      ...(maxRumor > 0 ? { rumorSpread: Math.min(1, maxRumor / 100) } : {}),
      districtStability: Math.min(1, Math.max(0, (stabilitySum / count) / 100)),
    };
  } catch {
    return {};
  }
}

function hasLiveEncounter(world?: WorldState): boolean {
  if (!world) return false;
  try {
    const spawnState = getEncounterSpawnState(world);
    for (const entry of Object.values(spawnState.liveByZone)) {
      if (entry.entityIds.some((id) => (world.entities[id]?.resources.hp ?? 0) > 0)) {
        return true;
      }
    }
  } catch {
    // encounter-spawn module may not be registered
  }
  return false;
}

function deriveTickMetrics(
  globals: Record<string, string | number | boolean>,
  tickEvents: Array<{ tick: number; type: string; payload?: Record<string, unknown> }>,
  allEvents: Array<{ tick: number; type: string; payload?: Record<string, unknown> }>,
  tick: number,
  world?: WorldState,
  legacyGlobalMetricFallback = false,
): {
  alertPressure: number;
  rumorSpread: number;
  hostility: number;
  encounterActive: boolean;
  districtStability?: number;
} {
  // F-785bdba0: Never conflate input tuning overrides (alertGain, rumorClarity,
  // escalationGain) with measured output metrics unless legacyGlobalMetricFallback
  // is explicitly opted in.
  const alertKeys = legacyGlobalMetricFallback
    ? ['alertPressure', 'alert', 'alertGain']
    : ['alertPressure', 'alert'];
  const rumorKeys = legacyGlobalMetricFallback
    ? ['rumorSpread', 'rumorClarity', 'rumorDensity']
    : ['rumorSpread', 'rumorDensity'];
  const hostilityKeys = legacyGlobalMetricFallback
    ? ['hostility', 'factionHostility', 'escalationGain']
    : ['hostility', 'factionHostility'];

  const districtAgg = readDistrictAggregate(world);

  const alertPressure = numGlobal(globals, alertKeys)
    ?? districtAgg.alertPressure
    ?? eventRatio(allEvents, tick, /alert|escalat|pressure\.escalated|defeat\.region\.violence-escalated/i);
  const rumorSpread = numGlobal(globals, rumorKeys)
    ?? districtAgg.rumorSpread
    ?? eventRatio(allEvents, tick, /rumor|gossip/i);
  const hostility = numGlobal(globals, hostilityKeys)
    ?? eventRatio(allEvents, tick, /hostil|threat|combat\.(damage|contact|entity\.defeated)|faction\.action/i);
  const districtStability = numGlobal(globals, ['districtStability', 'stability'])
    ?? districtAgg.districtStability;

  const encounterActive = hasLiveEncounter(world)
    || tickEvents.some((e) =>
      e.type === 'encounter.spawned'
      || e.type === 'encounter_active'
      || e.type === 'encounter_tick'
      || e.type === 'combat.ambush.triggered'
      || /^combat\.(contact|damage|entity\.defeated)/.test(e.type)
      || /encounter/i.test(e.type),
    )
    || globals.encounterActive === true;

  return {
    alertPressure,
    rumorSpread,
    hostility,
    encounterActive,
    ...(districtStability !== undefined ? { districtStability } : {}),
  };
}

function stepPlayerTurn(
  engine: Engine,
  playerId: string,
  policy: SimulationPolicyId,
  seed: number,
  round: number,
  visitedZones: Set<string>,
): void {
  const world = engine.world;
  const player = world.entities[playerId];
  if (!player || (player.resources.hp ?? 1) <= 0) return;
  if (player.zoneId) visitedZones.add(player.zoneId);

  const verbs = new Set(engine.getAvailableActions());
  const currentZone = player.zoneId ? world.zones[player.zoneId] : undefined;
  const hostilesInZone = Object.values(world.entities)
    .filter((e) =>
      e.id !== playerId
      && e.zoneId === player.zoneId
      && (e.resources.hp ?? 0) > 0
      && (e.type === 'enemy' || e.tags.includes('enemy') || e.tags.includes('hostile')),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  try {
    if (policy === 'idle') {
      if (verbs.has('inspect') && currentZone) {
        engine.submitAction('inspect', { targetIds: [currentZone.id] });
      }
      return;
    }

    if (policy === 'defend') {
      if (verbs.has('guard')) {
        engine.submitAction('guard');
        return;
      }
      if (verbs.has('brace')) {
        engine.submitAction('brace');
        return;
      }
      if (verbs.has('inspect') && currentZone) {
        engine.submitAction('inspect', { targetIds: [currentZone.id] });
      }
      return;
    }

    if (hostilesInZone.length > 0 && verbs.has('attack')) {
      engine.submitAction('attack', { targetIds: [hostilesInZone[0].id] });
      return;
    }

    if (currentZone && currentZone.neighbors.length > 0 && verbs.has('move')) {
      const unvisited = currentZone.neighbors.filter((z) => !visitedZones.has(z));
      const pool = unvisited.length > 0 ? unvisited : currentZone.neighbors;
      const nextZoneId = pool[Math.abs(seed + round) % pool.length];
      engine.submitAction('move', { targetIds: [nextZoneId] });
      const movedPlayer = engine.world.entities[playerId];
      if (movedPlayer?.zoneId) visitedZones.add(movedPlayer.zoneId);
      return;
    }

    if (verbs.has('inspect') && currentZone) {
      engine.submitAction('inspect', { targetIds: [currentZone.id] });
    }
  } catch {
    // Rejected or unavailable player action is non-fatal during simulation stepping
  }
}

function stepCompanionTurns(
  engine: Engine,
  playerId: string,
): Set<string> {
  const companionIds = new Set<string>();
  try {
    const world = engine.store.state;
    const party = getPartyState(world);
    const active = getActiveCompanions(party);
    const verbs = new Set(engine.getAvailableActions());
    for (const comp of active) {
      companionIds.add(comp.npcId);
      const entity = world.entities[comp.npcId];
      if (!entity || (entity.resources.hp ?? 0) <= 0) continue;
      const selection = selectActionForEntity(world, comp.npcId);
      if (selection && selection.verb && selection.verb !== 'wait' && selection.verb !== 'idle' && verbs.has(selection.verb)) {
        try {
          engine.submitActionAs(comp.npcId, selection.verb, {
            ...(selection.targetIds ? { targetIds: selection.targetIds } : {}),
          });
        } catch {
          // non-fatal
        }
      } else {
        // Fallback: if companion is in player's zone with a hostile, assist with attack
        const player = world.entities[playerId];
        if (player && entity.zoneId === player.zoneId && verbs.has('attack')) {
          const foe = Object.values(world.entities).find(
            (e) =>
              e.id !== playerId
              && !companionIds.has(e.id)
              && e.zoneId === entity.zoneId
              && (e.resources.hp ?? 0) > 0
              && (e.type === 'enemy' || e.tags.includes('enemy') || e.tags.includes('hostile')),
          );
          if (foe) {
            try {
              engine.submitActionAs(comp.npcId, 'attack', { targetIds: [foe.id] });
            } catch {
              // non-fatal
            }
          }
        }
      }
    }
  } catch {
    // Companion module may not be active in minimal packs
  }
  return companionIds;
}

function stepNpcTurns(
  engine: Engine,
  playerId: string,
  companionIds: Set<string>,
): void {
  const world = engine.store.state;
  const verbs = new Set(engine.getAvailableActions());
  const npcs = Object.values(world.entities)
    .filter((e) =>
      e.id !== playerId
      && e.type !== 'player'
      && !companionIds.has(e.id)
      && (e.resources.hp ?? 0) > 0
      && Boolean(e.ai),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const npc of npcs) {
    const selection = selectActionForEntity(world, npc.id);
    if (!selection || !selection.verb || selection.verb === 'wait' || selection.verb === 'idle') {
      continue;
    }
    if (!verbs.has(selection.verb)) continue;
    try {
      engine.submitActionAs(npc.id, selection.verb, {
        ...(selection.targetIds ? { targetIds: selection.targetIds } : {}),
      });
    } catch {
      // Rejected NPC actions are non-fatal
    }
  }
}

/**
 * Full-round simulation path (F-266fa463): boots a well-shaped ContentPack
 * through `@ai-rpg-engine/modules`'s `bootContentPack` and steps complete
 * player + companion + NPC + `runWorldTick` + `advanceRound(1)` rounds.
 */
function runFullRoundReplay(
  resolvedPack: ResolvedPack,
  seed: number,
  overrides: Record<string, number | string | boolean> | undefined,
  ticks: number,
  options: DefaultReplayProducerOptions,
): string | null {
  const pack = resolvedPack.pack as ContentPack;
  const policy: SimulationPolicyId = options.policy ?? 'explore';
  const rulesetDefinition: RulesetDefinition | undefined =
    isRecord(pack) && isRecord(pack.ruleset) && isWellShapedRulesetDefinition(pack.ruleset)
      ? (pack.ruleset as unknown as RulesetDefinition)
      : undefined;

  const booted = bootContentPack(pack, {
    seed,
    ...(rulesetDefinition ? { ruleset: rulesetDefinition } : {}),
    gate: false,
  });

  try {
    if (!booted.ok || !booted.playable) {
      if (options.simulationMode === 'full-round') {
        const reason = booted.errors.length > 0
          ? booted.errors.map((e) => e.message).join('; ')
          : 'pack is not playable (no valid start zone or player)';
        throw new Error(`bootContentPack failed: ${reason}`);
      }
      return null;
    }

    const engine = booted.engine;
    const playerId = booted.playerId;

    if (overrides) {
      for (const [key, value] of Object.entries(overrides)) {
        engine.store.state.globals[key] = value;
      }
    }

    const visitedZones = new Set<string>();
    if (booted.startZoneId) visitedZones.add(booted.startZoneId);

    const tickData: ReplayEnvelope['ticks'] = [];

    for (let t = 0; t < ticks; t++) {
      const prevEventCount = engine.world.eventLog.length;

      stepPlayerTurn(engine, playerId, policy, seed, t, visitedZones);
      const companionIds = stepCompanionTurns(engine, playerId);
      stepNpcTurns(engine, playerId, companionIds);

      try {
        runWorldTick(engine);
      } catch {
        // World-tick failure is isolated per round
      }
      engine.advanceRound(1);

      const allEvents = engine.world.eventLog;
      const roundEvents = allEvents.slice(prevEventCount);
      const normalizedRoundEvents = roundEvents.map((e) => {
        const target = extractEventTarget(e);
        return {
          tick: t,
          type: e.type,
          ...(e.actorId ? { source: e.actorId, actorId: e.actorId } : {}),
          ...(target ? { target } : {}),
          ...(e.payload ? { payload: e.payload } : {}),
        };
      });

      const derived = deriveTickMetrics(
        engine.store.state.globals ?? {},
        normalizedRoundEvents,
        allEvents,
        t,
        engine.store.state,
        options.legacyGlobalMetricFallback === true,
      );

      tickData.push({
        tick: t,
        events: normalizedRoundEvents,
        alertPressure: derived.alertPressure,
        rumorSpread: derived.rumorSpread,
        hostility: derived.hostility,
        encounterActive: derived.encounterActive,
        metrics: {
          alertPressure: derived.alertPressure,
          rumorSpread: derived.rumorSpread,
          hostility: derived.hostility,
          ...(derived.districtStability !== undefined
            ? { districtStability: derived.districtStability }
            : {}),
        },
      });
    }

    const envelope: ReplayEnvelope = {
      ticks: tickData,
      metadata: {
        source: 'simulation',
        provenance: 'simulation',
        simulationMode: 'full-round',
        packSource: resolvedPack.packSource,
        ...(resolvedPack.packPath ? { packPath: resolvedPack.packPath } : {}),
        ...(resolvedPack.packId ? { packId: resolvedPack.packId } : {}),
        policy,
        seed,
        tickLimit: ticks,
        syntheticFallback: false,
        ...(overrides ? { parameterOverrides: overrides } : {}),
      },
    };
    return JSON.stringify(envelope);
  } finally {
    booted.dispose();
  }
}

function runEngineReplay(
  EngineCtor: EngineConstructor,
  resolvedPack: ResolvedPack,
  seed: number,
  overrides: Record<string, number | string | boolean> | undefined,
  ticks: number,
  options: DefaultReplayProducerOptions,
): string {
  const pack = resolvedPack.pack;
  const modules = loadPlayableModules(pack);
  // Bind the pack's own ruleset id when it has one (content-schema's
  // SessionContent.ruleset doc comment: "Bind it at Engine construction").
  // pack.ruleset is a full RulesetDefinition object ({id, name, stats, ...}
  // — intake.ts:1005-1018, refs.ts ContentPack.ruleset), not a bare string,
  // so the manifest's string ruleset field binds pack.ruleset.id. A bare
  // string is also accepted defensively. Overlay-only packs omit ruleset
  // and keep the 'test' fallback.
  const ruleset = !isRecord(pack) || pack.ruleset === undefined
    ? 'test'
    : typeof pack.ruleset === 'string'
      ? pack.ruleset
      : isRecord(pack.ruleset) && typeof pack.ruleset.id === 'string'
        ? pack.ruleset.id
        : 'test';
  // Thread the full RulesetDefinition into EngineOptions.ruleset when well-shaped.
  const rulesetDefinition: RulesetDefinition | undefined =
    isRecord(pack) && isRecord(pack.ruleset) && isWellShapedRulesetDefinition(pack.ruleset)
      ? (pack.ruleset as unknown as RulesetDefinition)
      : undefined;
  const engine = new EngineCtor({
    manifest: {
      id: 'experiment-run',
      title: 'Experiment',
      version: '0.0.0',
      engineVersion: '0.1.0',
      ruleset,
      modules: [],
      contentPacks: [],
    },
    seed,
    ...(modules.length > 0 ? { modules } : {}),
    ...(rulesetDefinition ? { ruleset: rulesetDefinition } : {}),
  });
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      engine.store.state.globals[key] = value;
    }
  }
  if (pack) {
    const apply = options.applyContentPack ?? ((eng: EngineLike, p: unknown) => {
      const real = loadApplySync();
      if (!real) return;
      const channels = loadChannelsSync();
      real(eng, p, channels.length > 0 ? { channels } : undefined);
    });
    if (apply) {
      apply(engine, pack);
    }
  }
  const world = (engine as unknown as { world?: WorldState }).world;
  const tickData: ReplayEnvelope['ticks'] = [];
  for (let t = 0; t < ticks; t++) {
    engine.advanceRound(1);
    let events: Array<{ tick: number; type: string; actorId?: string; payload?: Record<string, unknown> }> = [];
    try {
      events = engine.queryEvents() ?? [];
    } catch {
      events = [];
    }
    const tickEvents = events.filter((e) => e.tick === t).map((e) => {
      const target = extractEventTarget(e);
      return {
        tick: e.tick,
        type: e.type,
        ...(e.actorId ? { source: e.actorId, actorId: e.actorId } : {}),
        ...(target ? { target } : {}),
        ...(e.payload ? { payload: e.payload } : {}),
      };
    });
    const derived = deriveTickMetrics(
      engine.store.state.globals ?? {},
      tickEvents,
      events,
      t,
      world,
      options.legacyGlobalMetricFallback === true,
    );
    tickData.push({
      tick: t,
      events: tickEvents,
      alertPressure: derived.alertPressure,
      rumorSpread: derived.rumorSpread,
      hostility: derived.hostility,
      encounterActive: derived.encounterActive,
      metrics: {
        alertPressure: derived.alertPressure,
        rumorSpread: derived.rumorSpread,
        hostility: derived.hostility,
        ...(derived.districtStability !== undefined
          ? { districtStability: derived.districtStability }
          : {}),
      },
    });
  }
  const envelope: ReplayEnvelope = {
    ticks: tickData,
    metadata: {
      source: 'advance-round',
      provenance: 'advance-round',
      simulationMode: 'advance-round',
      packSource: resolvedPack.packSource,
      ...(resolvedPack.packPath ? { packPath: resolvedPack.packPath } : {}),
      ...(resolvedPack.packId ? { packId: resolvedPack.packId } : {}),
      seed,
      tickLimit: ticks,
      syntheticFallback: false,
      ...(overrides ? { parameterOverrides: overrides } : {}),
    },
  };
  return JSON.stringify(envelope);
}

/**
 * Run a native `@ai-rpg-engine/modules` `runSimulationBatch` directly against
 * an in-memory or project-disk ContentPack with status-registry isolation
 * (F-266fa463).
 */
export function runSimulationPackBatch(
  options: SimulationPackBatchOptions,
): SimulationBatchReport {
  const resolvedPack = resolvePackWithPath(options.projectRoot, options.contentPath, options.pack);
  if (!isWellShapedContentPack(resolvedPack.pack) && !options.createWorld) {
    throw new Error(
      'Cannot run simulation batch: no well-shaped ContentPack available (provide pack, projectRoot/contentPath, or createWorld)',
    );
  }
  const { projectRoot: _projectRoot, contentPath: _contentPath, pack: _pack, ...batchInput } = options;
  return withIsolatedStatusRegistry(() =>
    runSimulationBatch({
      ...batchInput,
      ...(isWellShapedContentPack(resolvedPack.pack) ? { pack: resolvedPack.pack } : {}),
      ...(batchInput.packId ?? resolvedPack.packId ? { packId: batchInput.packId ?? resolvedPack.packId } : {}),
    }),
  );
}

/**
 * Default ReplayProducer used by /experiment-run, /experiment-sweep,
 * /analyze-balance, and the experiment tools.
 *
 * When a well-shaped ContentPack is available (in-memory `options.pack` or
 * project disk pack) and no custom `Engine` constructor is injected, boots it
 * via `@ai-rpg-engine/modules` `bootContentPack` and steps full player +
 * companion + NPC + `runWorldTick` rounds. Preserves the injected `Engine` seam
 * and `'advance-round'` mode for legacy tests/stubs, isolates global status
 * registry mutations around every run, and emits `{ ticks, metadata }` replay
 * envelopes with explicit provenance.
 */
export function createDefaultReplayProducer(
  options: DefaultReplayProducerOptions = {},
): ReplayProducer {
  return (seed, overrides, tickLimit) => {
    const ticks = clampTicks(tickLimit);
    // Sandbox violations in contentPath must always fail closed, never fall back.
    const resolvedPack = resolvePackWithPath(options.projectRoot, options.contentPath, options.pack);

    const hasCustomSeam = Boolean(options.Engine || options.applyContentPack);
    const useFullRound = options.simulationMode === 'full-round'
      || (!options.simulationMode && !hasCustomSeam && isWellShapedContentPack(resolvedPack.pack));

    try {
      return withIsolatedStatusRegistry(() => {
        if (useFullRound) {
          if (!isWellShapedContentPack(resolvedPack.pack)) {
            throw new Error(
              'Cannot run full-round simulation: no well-shaped ContentPack available (provide options.pack or a project content/pack.json with zones)',
            );
          }
          if (typeof bootContentPack === 'function') {
            const fullRoundJson = runFullRoundReplay(resolvedPack, seed, overrides, ticks, options);
            if (fullRoundJson !== null) {
              return fullRoundJson;
            }
          } else if (options.simulationMode === 'full-round') {
            throw new Error(
              'Cannot run full-round simulation: bootContentPack is unavailable in @ai-rpg-engine/modules',
            );
          }
        }

        const EngineCtor = options.Engine ?? loadEngineSync();
        if (!EngineCtor) {
          throw new Error(
            'Cannot run replay: @ai-rpg-engine/core Engine failed to load (pass allowSyntheticFallback: true to opt into synthetic ticks)',
          );
        }
        return runEngineReplay(EngineCtor, resolvedPack, seed, overrides, ticks, options);
      });
    } catch (err) {
      if (options.allowSyntheticFallback) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[replay-producer] WARNING: simulation failed (${message}); returning synthetic fallback ticks`);
        return syntheticReplay(seed, overrides, ticks, resolvedPack, options);
      }
      throw err;
    }
  };
}

/**
 * Prefetch `@ai-rpg-engine/core` via dynamic import so the first experiment
 * run does not pay a sync require. Optional — createDefaultReplayProducer
 * still works without it.
 */
export async function preloadDefaultReplayProducer(
  options: DefaultReplayProducerOptions = {},
): Promise<ReplayProducer> {
  if (!options.Engine && cachedEngine === undefined) {
    try {
      const core = await import('@ai-rpg-engine/core');
      if (typeof core.Engine === 'function') {
        cachedEngine = core.Engine as unknown as EngineConstructor;
      }
    } catch {
      // loadEngineSync will try createRequire; failing both yields synthetic
    }
  }
  return createDefaultReplayProducer(options);
}
