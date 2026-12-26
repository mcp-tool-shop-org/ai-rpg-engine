// simulation.ts — Pillar 5 (F-2d7ef059) pure, zero-I/O, fail-closed batch simulation engine.
//
// Exported as `@ai-rpg-engine/modules/simulation` and re-exported from `@ai-rpg-engine/modules`.
// Zero filesystem/network/console I/O. Zero synthetic fallback: boot failure,
// policy throws, or `runWorldTick` `ok: false` abort fail-closed.

import {
  canonicalStateHash,
  type Engine,
  type EntityState,
  type ResolvedEvent,
} from '@ai-rpg-engine/core';
import type { AbilityDefinition, ContentPack } from '@ai-rpg-engine/content-schema/browser';
import { bootContentPack, type BootContentPackOptions } from './host.js';
import { runWorldTick } from './world-tick.js';
import { getTraversableExits } from './movement-gate.js';
import { affiliationOf } from './targeting.js';
import { selectActionForEntity, followerProfile, getCognition } from './cognition-core.js';
import { selectBestAction } from './unified-decision.js';
import { ABILITY_CATALOG_FORMULA, getAvailableAbilities } from './ability-core.js';
import { COMPANION_TAG } from './companion-core.js';

// ---------------------------------------------------------------------------
// Types (Frozen Contract §3.3)
// ---------------------------------------------------------------------------

export type SimulationPolicyId = 'idle' | 'defend' | 'aggressive' | 'explore';

export type SimulationWorldFactory = (
  seed: number,
  overrides?: Record<string, number | string | boolean>,
) =>
  | {
      engine: Engine;
      playerId?: string;
      dispose?: () => void;
    }
  | Engine;

export type SimulationBatchInput = {
  pack?: ContentPack;
  bootOptions?: Omit<BootContentPackOptions, 'seed'>;
  createWorld?: SimulationWorldFactory;
  packId?: string;
  seeds?: readonly number[];
  runs?: number;
  baseSeed?: number;
  maxRounds?: number;
  policy?: SimulationPolicyId;
  parameterOverrides?: Record<string, number | string | boolean>;
};

export type SimulationRunTrace = {
  seed: number;
  policy: SimulationPolicyId;
  roundsExecuted: number;
  outcome: 'survived' | 'defeated' | 'completed' | 'halted';
  playerId: string;
  startZoneId: string | null;
  finalZoneId: string | null;
  visitedZones: string[];
  finalHp: number;
  maxHp: number;
  kills: number;
  damageDealt: number;
  damageTaken: number;
  encountersTriggered: number;
  rumorsSpread: number;
  questsCompleted: number;
  pressuresSpawned: number;
  districtTransitions: number;
  eventCounts: Record<string, number>;
  finalStateHash: string;
};

export type SimulationBatchReport = {
  schemaVersion: '1.0.0';
  provenance: 'simulation';
  packId: string;
  policy: SimulationPolicyId;
  seedCount: number;
  seeds: number[];
  maxRounds: number;
  parameterOverrides?: Record<string, number | string | boolean>;
  runs: SimulationRunTrace[];
  aggregate: {
    survivalRate: number;
    defeatRate: number;
    completionRate: number;
    meanRounds: number;
    meanFinalHpRatio: number;
    meanKills: number;
    meanDamageDealt: number;
    meanDamageTaken: number;
    uniqueZonesVisited: number;
    totalEventsEmitted: number;
  };
};

export type ParameterSweepAxis = {
  key: string;
  values: readonly (number | string | boolean)[];
};

export type ParameterSweepInput = Omit<SimulationBatchInput, 'parameterOverrides'> & {
  axes: readonly ParameterSweepAxis[];
};

export type ParameterSweepCell = {
  overrides: Record<string, number | string | boolean>;
  report: SimulationBatchReport;
};

export type ParameterSweepReport = {
  schemaVersion: '1.0.0';
  packId: string;
  policy: SimulationPolicyId;
  cells: ParameterSweepCell[];
};

export type BalanceThresholds = {
  minSurvivalRate?: number;
  maxDefeatRate?: number;
  minUniqueZonesVisited?: number;
  maxStallRate?: number;
};

export type BalanceFinding = {
  code: string;
  severity: 'info' | 'warn' | 'fail';
  metric: string;
  observed: number;
  threshold?: number;
  message: string;
};

export type SimulationBalanceAnalysis = {
  schemaVersion: '1.0.0';
  packId: string;
  policy: SimulationPolicyId;
  ok: boolean;
  findings: BalanceFinding[];
  aggregate: SimulationBatchReport['aggregate'];
};

export type CompareSimulationOptions = {
  maxSurvivalDrop?: number;
  maxDefeatIncrease?: number;
};

export type SimulationMetricDelta = {
  metric: keyof SimulationBatchReport['aggregate'];
  baseline: number;
  candidate: number;
  delta: number;
};

export type SimulationComparisonReport = {
  schemaVersion: '1.0.0';
  baselinePackId: string;
  candidatePackId: string;
  regressed: boolean;
  verdict: 'improved' | 'unchanged' | 'regressed';
  deltas: SimulationMetricDelta[];
  regressions: string[];
  warnings: string[];
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const SILENT_LOG = (): void => {};

function isEngineInstance(value: unknown): value is Engine {
  return (
    value !== null &&
    typeof value === 'object' &&
    'store' in value &&
    'submitAction' in value &&
    typeof (value as Engine).submitAction === 'function'
  );
}

function resolveSeeds(input: SimulationBatchInput): number[] {
  if (input.seeds && input.seeds.length > 0) {
    return input.seeds.map((s) => Math.trunc(s));
  }
  if (typeof input.runs === 'number' && input.runs > 0) {
    const base = typeof input.baseSeed === 'number' ? Math.trunc(input.baseSeed) : 1;
    const out: number[] = [];
    for (let i = 0; i < Math.floor(input.runs); i++) {
      out.push(base + i);
    }
    return out;
  }
  return [1, 2, 3];
}

function applyOverridesToWorld(
  engine: Engine,
  overrides: Record<string, number | string | boolean> | undefined,
): void {
  if (!overrides) return;
  for (const [key, value] of Object.entries(overrides)) {
    engine.store.state.globals[key] = value;
  }
}

function hostilesInZone(engine: Engine, actor: EntityState): EntityState[] {
  const world = engine.store.state;
  return Object.values(world.entities)
    .filter(
      (e) =>
        e.id !== actor.id &&
        e.zoneId === actor.zoneId &&
        (e.resources.hp ?? 0) > 0 &&
        affiliationOf(actor, e) === 'enemy',
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function choosePlayerAction(
  engine: Engine,
  player: EntityState,
  policy: SimulationPolicyId,
  visitedZones: Set<string>,
): { verb: string; targetIds?: string[] } {
  const world = engine.store.state;
  const zone = player.zoneId ? world.zones[player.zoneId] : undefined;
  const enemies = hostilesInZone(engine, player);

  if (policy === 'idle') {
    return { verb: 'inspect' };
  }

  if (policy === 'defend') {
    if (enemies.length > 0) {
      return { verb: 'guard' };
    }
    return { verb: 'inspect' };
  }

  if (policy === 'aggressive') {
    if (enemies.length > 0) {
      return { verb: 'attack', targetIds: [enemies[0]!.id] };
    }
    const exits = getTraversableExits(world, zone, player, { enforceHazards: true });
    // Prefer an exit that holds living enemies, else unvisited exit, else first exit
    const enemyExit = exits.find((zId) =>
      Object.values(world.entities).some(
        (e) => e.zoneId === zId && (e.resources.hp ?? 0) > 0 && affiliationOf(player, e) === 'enemy',
      ),
    );
    if (enemyExit) return { verb: 'move', targetIds: [enemyExit] };
    const unvisited = exits.find((zId) => !visitedZones.has(zId));
    if (unvisited) return { verb: 'move', targetIds: [unvisited] };
    return { verb: 'inspect' };
  }

  // Default: 'explore'
  const exits = getTraversableExits(world, zone, player, { enforceHazards: true });
  const unvisited = exits.find((zId) => !visitedZones.has(zId));
  if (unvisited) return { verb: 'move', targetIds: [unvisited] };
  if (enemies.length > 0) {
    return { verb: 'attack', targetIds: [enemies[0]!.id] };
  }
  if (exits.length > 0) {
    return { verb: 'move', targetIds: [exits[engine.tick % exits.length]!] };
  }
  return { verb: 'inspect' };
}

function runActorTurn(engine: Engine, entity: EntityState): void {
  const world = engine.store.state;
  if ((entity.resources.hp ?? 0) <= 0) return;

  // Companions follow real cognition profile (followerProfile / selectActionForEntity)
  if (entity.tags.includes(COMPANION_TAG)) {
    const selection = selectActionForEntity(world, entity.id, { fallbackProfileId: 'follower' });
    if (selection) {
      engine.submitActionAs(entity.id, selection.verb, {
        ...(selection.targetIds ? { targetIds: selection.targetIds } : {}),
      });
      return;
    }
    const cog = getCognition(world, entity.id);
    const followerOpts = followerProfile.evaluate(entity, cog, world);
    if (followerOpts.length > 0) {
      const top = [...followerOpts].sort((a, b) => b.priority - a.priority)[0]!;
      engine.submitActionAs(entity.id, top.verb, {
        ...(top.targetIds ? { targetIds: top.targetIds } : {}),
      });
    }
    return;
  }

  // Living NPCs with AI: prefer unified combat/ability decision when fighting in zone, else cognition profile
  if (!entity.ai) return;
  const hostiles = hostilesInZone(engine, entity);
  if (hostiles.length > 0) {
    const catalog = engine.formulas.has(ABILITY_CATALOG_FORMULA)
      ? (engine.formulas.get(ABILITY_CATALOG_FORMULA)() as AbilityDefinition[])
      : [];
    const abilities = getAvailableAbilities(world, entity.id, catalog);
    const unified = selectBestAction(entity, world, abilities);
    const chosenTargetIds = unified.chosen.targetId ? [unified.chosen.targetId] : undefined;
    if (unified.chosen.verb === 'use-ability' && unified.chosen.abilityId) {
      engine.submitActionAs(entity.id, 'use-ability', {
        toolId: unified.chosen.abilityId,
        ...(chosenTargetIds ? { targetIds: chosenTargetIds } : {}),
      });
      return;
    }
    if (unified.chosen.verb === 'attack' || unified.chosen.verb === 'guard' || unified.chosen.verb === 'disengage') {
      engine.submitActionAs(entity.id, unified.chosen.verb, {
        ...(chosenTargetIds ? { targetIds: chosenTargetIds } : {}),
      });
      return;
    }
  }

  const selection = selectActionForEntity(world, entity.id);
  if (selection) {
    engine.submitActionAs(entity.id, selection.verb, {
      ...(selection.targetIds ? { targetIds: selection.targetIds } : {}),
    });
  }
}

function accumulateEvents(
  events: readonly ResolvedEvent[],
  playerId: string,
  counters: {
    kills: number;
    damageDealt: number;
    damageTaken: number;
    encountersTriggered: number;
    rumorsSpread: number;
    questsCompleted: number;
    pressuresSpawned: number;
    districtTransitions: number;
    eventCounts: Record<string, number>;
  },
): void {
  for (const ev of events) {
    counters.eventCounts[ev.type] = (counters.eventCounts[ev.type] ?? 0) + 1;

    if (ev.type === 'combat.entity.defeated') {
      if (ev.payload.defeatedBy === playerId) counters.kills++;
    } else if (ev.type === 'combat.damage.applied') {
      const dmg = typeof ev.payload.damage === 'number' ? ev.payload.damage : 0;
      if (ev.payload.attackerId === playerId) counters.damageDealt += dmg;
      if (ev.payload.targetId === playerId) counters.damageTaken += dmg;
    } else if (ev.type === 'encounter.spawned') {
      counters.encountersTriggered++;
    } else if (ev.type === 'rumor.belief.propagated' || ev.type === 'rumor.spawned') {
      counters.rumorsSpread++;
    } else if (ev.type === 'quest.completed') {
      counters.questsCompleted++;
    } else if (ev.type === 'pressure.spawned') {
      counters.pressuresSpawned++;
    } else if (ev.type === 'world.zone.state.changed') {
      counters.districtTransitions++;
    }
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

// ---------------------------------------------------------------------------
// Public API (Frozen Contract §3.3)
// ---------------------------------------------------------------------------

/**
 * Execute a deterministic batch of real full-round simulations across seeds.
 * Strictly fail-closed: zero synthetic fallback on boot errors, policy errors,
 * or failed world ticks.
 */
export function runSimulationBatch(input: SimulationBatchInput): SimulationBatchReport {
  if (!input.pack && !input.createWorld) {
    throw new Error('runSimulationBatch requires either `pack` or `createWorld` (zero synthetic fallback).');
  }

  const policy: SimulationPolicyId = input.policy ?? 'explore';
  const maxRounds = Math.max(1, Math.floor(input.maxRounds ?? 20));
  const seeds = resolveSeeds(input);
  const runs: SimulationRunTrace[] = [];
  let resolvedPackId = input.packId ?? '';

  for (const seed of seeds) {
    let engine: Engine;
    let playerId: string;
    let dispose: (() => void) | undefined;

    if (input.createWorld) {
      const created = input.createWorld(seed, input.parameterOverrides);
      if (isEngineInstance(created)) {
        engine = created;
        playerId = engine.store.state.playerId;
      } else {
        engine = created.engine;
        playerId = created.playerId ?? engine.store.state.playerId;
        dispose = created.dispose;
      }
      if (!resolvedPackId) resolvedPackId = engine.store.state.meta.gameId || 'custom-world';
    } else {
      const booted = bootContentPack(input.pack!, {
        ...input.bootOptions,
        seed,
      });
      dispose = booted.dispose;
      if (!booted.playable) {
        const msg = booted.errors.map((e) => `${e.path}: ${e.message}`).join('; ') || 'pack is not playable';
        dispose();
        throw new Error(`runSimulationBatch fail-closed on seed ${seed}: ${msg}`);
      }
      engine = booted.engine;
      playerId = booted.playerId;
      if (!resolvedPackId) resolvedPackId = engine.store.state.meta.gameId || 'content-pack';
      applyOverridesToWorld(engine, input.parameterOverrides);
    }

    try {
      const world = engine.store.state;
      const startZoneId = world.entities[playerId]?.zoneId ?? world.locationId ?? null;
      const visitedZones = new Set<string>();
      if (startZoneId) visitedZones.add(startZoneId);

      const counters = {
        kills: 0,
        damageDealt: 0,
        damageTaken: 0,
        encountersTriggered: 0,
        rumorsSpread: 0,
        questsCompleted: 0,
        pressuresSpawned: 0,
        districtTransitions: 0,
        eventCounts: {} as Record<string, number>,
      };

      let logCursor = world.eventLog.length;
      let roundsExecuted = 0;
      let outcome: SimulationRunTrace['outcome'] = 'survived';

      for (let round = 0; round < maxRounds; round++) {
        const player = engine.store.state.entities[playerId];
        if (!player || (player.resources.hp ?? 0) <= 0) {
          outcome = 'defeated';
          break;
        }

        // 1. Player action
        const choice = choosePlayerAction(engine, player, policy, visitedZones);
        if (playerId === engine.store.state.playerId) {
          engine.submitAction(choice.verb, {
            ...(choice.targetIds ? { targetIds: choice.targetIds } : {}),
          });
        } else {
          engine.submitActionAs(playerId, choice.verb, {
            ...(choice.targetIds ? { targetIds: choice.targetIds } : {}),
          });
        }
        if (player.zoneId) visitedZones.add(player.zoneId);

        // 2. Living companions & NPCs in deterministic entityId order
        const actorIds = Object.keys(engine.store.state.entities)
          .filter((id) => id !== playerId)
          .sort();
        for (const id of actorIds) {
          const entity = engine.store.state.entities[id];
          if (!entity || (entity.resources.hp ?? 0) <= 0) continue;
          if (!entity.tags.includes(COMPANION_TAG) && !entity.ai) continue;
          // Only step actors in player's zone or companions following the player
          if (!entity.tags.includes(COMPANION_TAG) && entity.zoneId !== player.zoneId) continue;
          runActorTurn(engine, entity);
        }

        // 3. World tick (strict fail-closed on ok: false)
        const tickResult = runWorldTick(engine, { log: SILENT_LOG });
        if (!tickResult.ok) {
          throw new Error(
            `runSimulationBatch fail-closed on seed ${seed} round ${round + 1}: world tick failed (${tickResult.error ?? 'unknown error'})`,
          );
        }

        const currentLog = engine.store.state.eventLog;
        if (logCursor > currentLog.length) logCursor = 0;
        accumulateEvents(currentLog.slice(logCursor), playerId, counters);
        logCursor = currentLog.length;

        roundsExecuted++;

        const updatedPlayer = engine.store.state.entities[playerId];
        if (!updatedPlayer || (updatedPlayer.resources.hp ?? 0) <= 0) {
          outcome = 'defeated';
          break;
        }
        if (updatedPlayer.zoneId) visitedZones.add(updatedPlayer.zoneId);

        // Check if all quests completed (when pack defines quests)
        const questEntries = Object.values(engine.store.state.quests ?? {});
        if (questEntries.length > 0 && questEntries.every((q) => q.status === 'completed')) {
          outcome = 'completed';
          break;
        }
      }

      const finalPlayer = engine.store.state.entities[playerId];
      const finalHp = Math.max(0, finalPlayer?.resources.hp ?? 0);
      const maxHp = Math.max(1, finalPlayer?.resources.maxHp ?? Math.max(finalHp, 1));
      const finalZoneId = finalPlayer?.zoneId ?? engine.store.state.locationId ?? null;

      runs.push({
        seed,
        policy,
        roundsExecuted,
        outcome,
        playerId,
        startZoneId,
        finalZoneId,
        visitedZones: [...visitedZones].sort(),
        finalHp,
        maxHp,
        kills: counters.kills,
        damageDealt: counters.damageDealt,
        damageTaken: counters.damageTaken,
        encountersTriggered: counters.encountersTriggered,
        rumorsSpread: counters.rumorsSpread,
        questsCompleted: counters.questsCompleted,
        pressuresSpawned: counters.pressuresSpawned,
        districtTransitions: counters.districtTransitions,
        eventCounts: counters.eventCounts,
        finalStateHash: canonicalStateHash(engine.store.state),
      });
    } finally {
      dispose?.();
    }
  }

  const n = runs.length;
  const survivedCount = runs.filter((r) => r.outcome === 'survived' || r.outcome === 'completed').length;
  const defeatedCount = runs.filter((r) => r.outcome === 'defeated').length;
  const completedCount = runs.filter((r) => r.outcome === 'completed').length;
  const allVisited = new Set<string>();
  let totalEvents = 0;
  let sumRounds = 0;
  let sumHpRatio = 0;
  let sumKills = 0;
  let sumDealt = 0;
  let sumTaken = 0;

  for (const r of runs) {
    sumRounds += r.roundsExecuted;
    sumHpRatio += r.maxHp > 0 ? r.finalHp / r.maxHp : 0;
    sumKills += r.kills;
    sumDealt += r.damageDealt;
    sumTaken += r.damageTaken;
    for (const z of r.visitedZones) allVisited.add(z);
    for (const c of Object.values(r.eventCounts)) totalEvents += c;
  }

  return {
    schemaVersion: '1.0.0',
    provenance: 'simulation',
    packId: resolvedPackId || 'unknown',
    policy,
    seedCount: n,
    seeds: [...seeds],
    maxRounds,
    ...(input.parameterOverrides ? { parameterOverrides: { ...input.parameterOverrides } } : {}),
    runs,
    aggregate: {
      survivalRate: n > 0 ? round4(survivedCount / n) : 0,
      defeatRate: n > 0 ? round4(defeatedCount / n) : 0,
      completionRate: n > 0 ? round4(completedCount / n) : 0,
      meanRounds: n > 0 ? round4(sumRounds / n) : 0,
      meanFinalHpRatio: n > 0 ? round4(sumHpRatio / n) : 0,
      meanKills: n > 0 ? round4(sumKills / n) : 0,
      meanDamageDealt: n > 0 ? round4(sumDealt / n) : 0,
      meanDamageTaken: n > 0 ? round4(sumTaken / n) : 0,
      uniqueZonesVisited: allVisited.size,
      totalEventsEmitted: totalEvents,
    },
  };
}

/**
 * Deterministic Cartesian parameter sweep over identical seed sets.
 */
export function runParameterSweep(input: ParameterSweepInput): ParameterSweepReport {
  const { axes, ...batchBase } = input;
  const policy: SimulationPolicyId = batchBase.policy ?? 'explore';
  let combos: Array<Record<string, number | string | boolean>> = [{}];

  for (const axis of axes) {
    const next: Array<Record<string, number | string | boolean>> = [];
    for (const prev of combos) {
      for (const value of axis.values) {
        next.push({ ...prev, [axis.key]: value });
      }
    }
    combos = next;
  }

  const cells: ParameterSweepCell[] = [];
  let packId = batchBase.packId ?? '';
  for (const overrides of combos) {
    const report = runSimulationBatch({
      ...batchBase,
      parameterOverrides: overrides,
    });
    if (!packId) packId = report.packId;
    cells.push({ overrides, report });
  }

  return {
    schemaVersion: '1.0.0',
    packId: packId || 'unknown',
    policy,
    cells,
  };
}

/**
 * Evaluate structured balance telemetry against optional thresholds.
 */
export function analyzeSimulationBalance(
  report: SimulationBatchReport,
  thresholds?: BalanceThresholds,
): SimulationBalanceAnalysis {
  const findings: BalanceFinding[] = [];
  const agg = report.aggregate;

  if (thresholds?.minSurvivalRate !== undefined && agg.survivalRate < thresholds.minSurvivalRate) {
    findings.push({
      code: 'LOW_SURVIVAL_RATE',
      severity: 'fail',
      metric: 'survivalRate',
      observed: agg.survivalRate,
      threshold: thresholds.minSurvivalRate,
      message: `Survival rate ${agg.survivalRate} is below minimum threshold ${thresholds.minSurvivalRate}.`,
    });
  }

  if (thresholds?.maxDefeatRate !== undefined && agg.defeatRate > thresholds.maxDefeatRate) {
    findings.push({
      code: 'HIGH_DEFEAT_RATE',
      severity: 'fail',
      metric: 'defeatRate',
      observed: agg.defeatRate,
      threshold: thresholds.maxDefeatRate,
      message: `Defeat rate ${agg.defeatRate} exceeds maximum threshold ${thresholds.maxDefeatRate}.`,
    });
  }

  if (
    thresholds?.minUniqueZonesVisited !== undefined &&
    agg.uniqueZonesVisited < thresholds.minUniqueZonesVisited
  ) {
    findings.push({
      code: 'LOW_EXPLORATION_COVERAGE',
      severity: 'fail',
      metric: 'uniqueZonesVisited',
      observed: agg.uniqueZonesVisited,
      threshold: thresholds.minUniqueZonesVisited,
      message: `Visited ${agg.uniqueZonesVisited} unique zone(s), below minimum ${thresholds.minUniqueZonesVisited}.`,
    });
  }

  const stalledRuns = report.runs.filter(
    (r) => r.outcome === 'halted' || (r.roundsExecuted === report.maxRounds && r.kills === 0 && r.visitedZones.length <= 1),
  ).length;
  const stallRate = report.runs.length > 0 ? round4(stalledRuns / report.runs.length) : 0;
  if (thresholds?.maxStallRate !== undefined && stallRate > thresholds.maxStallRate) {
    findings.push({
      code: 'HIGH_STALL_RATE',
      severity: 'fail',
      metric: 'stallRate',
      observed: stallRate,
      threshold: thresholds.maxStallRate,
      message: `Stall rate ${stallRate} exceeds maximum threshold ${thresholds.maxStallRate}.`,
    });
  }

  if (agg.totalEventsEmitted === 0 && report.runs.length > 0) {
    findings.push({
      code: 'ZERO_EVENTS',
      severity: 'warn',
      metric: 'totalEventsEmitted',
      observed: 0,
      message: 'Simulation emitted zero events across all runs.',
    });
  }

  const ok = !findings.some((f) => f.severity === 'fail');
  return {
    schemaVersion: '1.0.0',
    packId: report.packId,
    policy: report.policy,
    ok,
    findings,
    aggregate: agg,
  };
}

const AGGREGATE_METRICS: ReadonlyArray<keyof SimulationBatchReport['aggregate']> = [
  'survivalRate',
  'defeatRate',
  'completionRate',
  'meanRounds',
  'meanFinalHpRatio',
  'meanKills',
  'meanDamageDealt',
  'meanDamageTaken',
  'uniqueZonesVisited',
  'totalEventsEmitted',
];

/**
 * Compare a candidate simulation batch against a baseline batch and report
 * structured deltas and regression verdict.
 */
export function compareSimulations(
  baseline: SimulationBatchReport,
  candidate: SimulationBatchReport,
  options?: CompareSimulationOptions,
): SimulationComparisonReport {
  const maxSurvivalDrop = options?.maxSurvivalDrop ?? 0.25;
  const maxDefeatIncrease = options?.maxDefeatIncrease ?? 0.25;

  const deltas: SimulationMetricDelta[] = AGGREGATE_METRICS.map((metric) => {
    const bVal = baseline.aggregate[metric];
    const cVal = candidate.aggregate[metric];
    return {
      metric,
      baseline: bVal,
      candidate: cVal,
      delta: round4(cVal - bVal),
    };
  });

  const regressions: string[] = [];
  const warnings: string[] = [];

  if (baseline.policy !== candidate.policy) {
    warnings.push(`Comparing different policies: baseline="${baseline.policy}" vs candidate="${candidate.policy}".`);
  }
  if (baseline.seedCount !== candidate.seedCount) {
    warnings.push(`Seed counts differ: baseline=${baseline.seedCount} vs candidate=${candidate.seedCount}.`);
  }

  const survivalDrop = round4(baseline.aggregate.survivalRate - candidate.aggregate.survivalRate);
  if (survivalDrop > maxSurvivalDrop) {
    regressions.push(
      `survivalRate dropped by ${survivalDrop} (exceeds maxSurvivalDrop ${maxSurvivalDrop}).`,
    );
  }

  const defeatIncrease = round4(candidate.aggregate.defeatRate - baseline.aggregate.defeatRate);
  if (defeatIncrease > maxDefeatIncrease) {
    regressions.push(
      `defeatRate increased by ${defeatIncrease} (exceeds maxDefeatIncrease ${maxDefeatIncrease}).`,
    );
  }

  const regressed = regressions.length > 0;
  const improved =
    !regressed &&
    (candidate.aggregate.survivalRate > baseline.aggregate.survivalRate ||
      candidate.aggregate.completionRate > baseline.aggregate.completionRate ||
      candidate.aggregate.uniqueZonesVisited > baseline.aggregate.uniqueZonesVisited ||
      candidate.aggregate.defeatRate < baseline.aggregate.defeatRate);
  const verdict: SimulationComparisonReport['verdict'] = regressed
    ? 'regressed'
    : improved
      ? 'improved'
      : 'unchanged';

  return {
    schemaVersion: '1.0.0',
    baselinePackId: baseline.packId,
    candidatePackId: candidate.packId,
    regressed,
    verdict,
    deltas,
    regressions,
    warnings,
  };
}
