// Chat experiments — deterministic experiment layer (v1.8.0)
// Runs many simulations across seeds, extracts aggregate metrics,
// detects variance / rare-path problems, compares baseline vs tuned,
// and sweeps parameter ranges.
// No LLM calls — all analysis is deterministic from structured data.
// Nothing mutates without explicit confirmation.

import type { DesignSession } from './session.js';
import type { ScenarioMetrics, BalanceFinding } from './chat-balance-analyzer.js';
import { extractMetrics, parseReplayData, analyzeBalance } from './chat-balance-analyzer.js';

// ============================================================
// Types
// ============================================================

/** Specification for a deterministic experiment. */
export type ExperimentSpec = {
  id: string;
  label: string;
  scenarioId?: string;
  runs: number;
  seedStart?: number;
  /** Explicit seeds. When non-empty, takes priority over seedStart/runs and is truncated to MAX_EXPERIMENT_RUNS. */
  seedList?: number[];
  tickLimit?: number;
  focusMetrics?: string[];
  parameterOverrides?: Record<string, number | string | boolean>;
};

/** Provenance source tag recorded on replays and experiment summaries (F-555e8bd1). */
export type RunProvenanceSource = 'simulation' | 'advance-round' | 'synthetic' | 'unknown';
export type ExperimentProvenanceSource = RunProvenanceSource | 'mixed';

export type RunProvenance = {
  source: RunProvenanceSource;
  provenance: RunProvenanceSource;
  simulationMode?: 'full-round' | 'advance-round';
  packSource?: 'in-memory' | 'disk' | 'none';
  packPath?: string;
  packId?: string;
  syntheticFallback: boolean;
};

export type ExperimentProvenance = {
  source: ExperimentProvenanceSource;
  provenance: ExperimentProvenanceSource;
  simulationMode?: 'full-round' | 'advance-round';
  packSource?: 'in-memory' | 'disk' | 'none';
  packPath?: string;
  packId?: string;
  syntheticFallback: boolean;
  sources: RunProvenanceSource[];
};

/** Result of a single experiment run. */
export type ExperimentRunResult = {
  runIndex: number;
  seed: number;
  replayPath?: string;
  metrics: ScenarioMetrics;
  summary: string;
  provenance?: RunProvenance;
  error?: string;
};

/** Aggregate metrics across many runs. */
export type AggregateMetrics = {
  means: Record<string, number>;
  mins: Record<string, number>;
  maxes: Record<string, number>;
  variances: Record<string, number>;
  rates: Record<string, number>;
};

/** Variance finding — structured issue from aggregate analysis. */
export type VarianceFinding = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  metric: string;
  summary: string;
  likelyCause?: string;
  suggestion?: string;
};

/** Full experiment summary. */
export type ExperimentSummary = {
  spec: ExperimentSpec;
  runs: ExperimentRunResult[];
  aggregate: AggregateMetrics;
  varianceFindings: VarianceFinding[];
  // Populated only when runs > 0 and successful
  completedRuns: number;
  failedRuns: number;
  /** Aggregated replay provenance across successful runs (F-555e8bd1). */
  provenance?: ExperimentProvenance;
};

/** Comparison between two experiment summaries. */
export type ExperimentComparison = {
  improvements: string[];
  regressions: string[];
  unchanged: string[];
  verdict: string;
  metricDiffs: Record<string, { before: number; after: number; delta: number }>;
  /** Provenance/comparability warnings emitted when comparing mismatched sources (F-555e8bd1). */
  warnings?: string[];
};

/** Parameter sweep specification. */
export type ParameterSweepSpec = {
  param: string;
  /** Sweep axis. Truncated so values.length * runsPerPoint stays at MAX_EXPERIMENT_RUNS. */
  values: Array<number | string | boolean>;
  baseExperiment: ExperimentSpec;
};

/** One point in a parameter sweep. */
export type SweepPoint = {
  value: number | string | boolean;
  summary: ExperimentSummary;
};

/** Full parameter sweep result. */
export type ParameterSweepResult = {
  param: string;
  points: SweepPoint[];
  recommendation?: string;
};

/** Experiment plan step. */
export type ExperimentPlanStep = {
  id: number;
  description: string;
  command: string;
  params: Record<string, string>;
  status: 'pending' | 'executed' | 'failed' | 'skipped';
  result?: string;
};

/** Full experiment plan. */
export type ExperimentPlan = {
  goal: string;
  steps: ExperimentPlanStep[];
  estimatedRuns: number;
  expectedOutputs: string[];
};

// ============================================================
// Tunable parameter whitelist
// ============================================================

const TUNABLE_PARAMS: Record<string, { min: number; max: number; unit: string }> = {
  rumorClarity:        { min: 0.0, max: 1.0, unit: 'ratio' },
  alertGain:           { min: 0.0, max: 1.0, unit: 'ratio' },
  hostilityDecay:      { min: 0.0, max: 1.0, unit: 'ratio/tick' },
  escalationThreshold: { min: 0.0, max: 1.0, unit: 'ratio' },
  stabilityReactivity: { min: 0.0, max: 1.0, unit: 'ratio' },
  escalationGain:      { min: 0.0, max: 1.0, unit: 'ratio' },
  encounterDifficulty: { min: 0.0, max: 1.0, unit: 'ratio' },
};

export function getTunableParams(): Record<string, { min: number; max: number; unit: string }> {
  return { ...TUNABLE_PARAMS };
}

export function isTunableParam(param: string): boolean {
  return param in TUNABLE_PARAMS;
}

// ============================================================
// Seed derivation — deterministic
// ============================================================

/**
 * Upper bound on how many runs a single experiment will derive seeds for,
 * on how many points a parameter sweep will generate, and on the product
 * values.length * runsPerPoint executed by runParameterSweep.
 * `spec.runs`, `spec.seedList`, `generateSweepValues(from,to,step)`, and
 * `sweepSpec.values` are consumer-supplied (CLI flag, chat param, sweep
 * config). A typo or hostile value like 1e9 / a million-long seedList /
 * `/experiment-sweep rumorClarity 0 1 1e-8` would allocate and run
 * unbounded. Per-axis clamps still compose (1e4 values × 1e4 runs); the
 * product is clamped too. We clamp every path to keep the runner bounded
 * and deterministic.
 */
export const MAX_EXPERIMENT_RUNS = 10_000;

/**
 * Upper bound on curve `values[]` retained on each ExperimentRunResult
 * (F-e435ea71). Aggregates only use scalar keys; tick-series from
 * extractMetrics (up to MAX_REPLAY_TICKS × MAX_METRIC_NAMES) must not be
 * kept across MAX_EXPERIMENT_RUNS. 0 = drop curves entirely (scalars only).
 */
export const MAX_RETAINED_CURVE_VALUES = 0;

/**
 * Coerce a consumer-supplied run count to a safe, non-negative integer in
 * [0, MAX_EXPERIMENT_RUNS]. Non-finite values (NaN) become 0; Infinity and
 * absurdly large values are capped; fractional values are floored.
 */
function clampRuns(runs: number): number {
  if (!Number.isFinite(runs)) {
    // Infinity is "as many as allowed"; NaN/-Infinity collapse to 0.
    return runs === Infinity ? MAX_EXPERIMENT_RUNS : 0;
  }
  const floored = Math.floor(runs);
  if (floored <= 0) return 0;
  return Math.min(floored, MAX_EXPERIMENT_RUNS);
}

/** Producer calls one runExperiment(spec) will make (seedList or clamped runs). */
function runsPerPoint(spec: ExperimentSpec): number {
  if (spec.seedList && spec.seedList.length > 0) {
    return Math.min(spec.seedList.length, MAX_EXPERIMENT_RUNS);
  }
  return clampRuns(spec.runs);
}

export function deriveSeeds(spec: ExperimentSpec): number[] {
  if (spec.seedList && spec.seedList.length > 0) {
    return spec.seedList.slice(0, MAX_EXPERIMENT_RUNS);
  }
  const start = spec.seedStart ?? 1;
  const count = clampRuns(spec.runs);
  return Array.from({ length: count }, (_, i) => start + i);
}

// ============================================================
// Scenario metrics extraction (from replay-like data)
// ============================================================

/**
 * Extract ScenarioMetrics from replay data.
 * Delegates to the existing extractMetrics/parseReplayData from balance analyzer.
 */
export function extractScenarioMetrics(replayData: string): ScenarioMetrics {
  try {
    const parsed = parseReplayData(replayData);
    if (!parsed) return emptyMetrics();
    return extractMetrics(parsed);
  } catch {
    return emptyMetrics();
  }
}

/**
 * Build a per-run summary line from metrics.
 */
function summarizeRun(metrics: ScenarioMetrics, seed: number): string {
  const parts: string[] = [`seed=${seed}`];
  parts.push(`ticks=${metrics.totalTicks}`);
  if (metrics.escalationTick !== null) {
    parts.push(`escalation@${metrics.escalationTick}`);
  }
  if (metrics.rumorSpreadReach > 0) {
    parts.push(`rumor_reach=${metrics.rumorSpreadReach}`);
  }
  if (metrics.encounterDuration > 0) {
    parts.push(`enc_dur=${metrics.encounterDuration.toFixed(1)}`);
  }
  if (metrics.factionHostilityPeak > 0) {
    parts.push(`hostility_peak=${metrics.factionHostilityPeak.toFixed(2)}`);
  }
  return parts.join(', ');
}

// ============================================================
// Experiment runner (deterministic, in-process)
// ============================================================

/**
 * A replay producer function.
 * Given a seed and optional parameter overrides, returns replay JSON.
 * The experiment runner itself doesn't simulate — the caller provides this.
 */
export type ReplayProducer = (
  seed: number,
  parameterOverrides?: Record<string, number | string | boolean>,
  tickLimit?: number,
) => string;

/**
 * Async-capable replay producer function (F-97169104).
 * Accepts an optional AbortSignal for cooperative cancellation.
 */
export type AsyncReplayProducer = (
  seed: number,
  parameterOverrides?: Record<string, number | string | boolean>,
  tickLimit?: number,
  signal?: AbortSignal,
) => Promise<string> | string;

export type AnyReplayProducer = ReplayProducer | AsyncReplayProducer;

export type ExperimentProgress = {
  completed: number;
  total: number;
  seed: number;
  runIndex: number;
  failed: boolean;
};

export type AsyncExperimentOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: ExperimentProgress) => void;
  /** Yield to the event loop between runs (default true). */
  yieldBetweenRuns?: boolean;
};

export type SweepProgress = {
  pointIndex: number;
  totalPoints: number;
  value: number | string | boolean;
  runCompleted: number;
  runTotal: number;
  overallCompleted: number;
  overallTotal: number;
};

export type AsyncSweepOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: SweepProgress) => void;
  /** Yield to the event loop between runs (default true). */
  yieldBetweenRuns?: boolean;
};

function isKnownProvenanceSource(v: unknown): v is RunProvenanceSource {
  return v === 'simulation' || v === 'advance-round' || v === 'synthetic' || v === 'unknown';
}

function extractRunProvenance(metadata?: Record<string, unknown>): RunProvenance | undefined {
  if (!metadata) return undefined;
  const rawSource = metadata.source ?? metadata.provenance;
  const syntheticFallback = metadata.syntheticFallback === true || rawSource === 'synthetic';
  const source: RunProvenanceSource = isKnownProvenanceSource(rawSource)
    ? rawSource
    : (syntheticFallback ? 'synthetic' : 'unknown');
  const simulationMode = metadata.simulationMode === 'full-round' || metadata.simulationMode === 'advance-round'
    ? metadata.simulationMode
    : undefined;
  const packSource = metadata.packSource === 'in-memory' || metadata.packSource === 'disk' || metadata.packSource === 'none'
    ? metadata.packSource
    : undefined;
  const packPath = typeof metadata.packPath === 'string' && metadata.packPath.length > 0
    ? metadata.packPath
    : undefined;
  const packId = typeof metadata.packId === 'string' && metadata.packId.length > 0
    ? metadata.packId
    : undefined;

  return {
    source,
    provenance: source,
    ...(simulationMode ? { simulationMode } : {}),
    ...(packSource ? { packSource } : {}),
    ...(packPath ? { packPath } : {}),
    ...(packId ? { packId } : {}),
    syntheticFallback,
  };
}

function aggregateProvenance(runs: ExperimentRunResult[]): ExperimentProvenance | undefined {
  const withProv = runs
    .filter((r) => !r.error && r.provenance !== undefined)
    .map((r) => r.provenance!);
  if (withProv.length === 0) return undefined;

  const uniqueSources = Array.from(new Set(withProv.map((p) => p.source)));
  const source: ExperimentProvenanceSource = uniqueSources.length === 1 ? uniqueSources[0] : 'mixed';
  const syntheticFallback = withProv.some((p) => p.syntheticFallback || p.source === 'synthetic');
  const first = withProv[0];
  const allSameMode = withProv.every((p) => p.simulationMode === first.simulationMode);
  const allSamePackSource = withProv.every((p) => p.packSource === first.packSource);
  const allSamePackPath = withProv.every((p) => p.packPath === first.packPath);
  const allSamePackId = withProv.every((p) => p.packId === first.packId);

  return {
    source,
    provenance: source,
    ...(allSameMode && first.simulationMode ? { simulationMode: first.simulationMode } : {}),
    ...(allSamePackSource && first.packSource ? { packSource: first.packSource } : {}),
    ...(allSamePackPath && first.packPath ? { packPath: first.packPath } : {}),
    ...(allSamePackId && first.packId ? { packId: first.packId } : {}),
    syntheticFallback,
    sources: uniqueSources,
  };
}

function processReplayForRun(
  replayData: string,
  runIndex: number,
  seed: number,
): ExperimentRunResult {
  const parsed = parseReplayData(replayData);
  const metrics = retainExperimentMetrics(parsed ? extractMetrics(parsed) : emptyMetrics());
  const provenance = extractRunProvenance(parsed?.metadata);
  return {
    runIndex,
    seed,
    metrics,
    summary: summarizeRun(metrics, seed),
    ...(provenance ? { provenance } : {}),
  };
}

function finalizeExperimentSummary(
  spec: ExperimentSpec,
  runs: ExperimentRunResult[],
  failedRuns: number,
): ExperimentSummary {
  const successfulRuns = runs.filter(r => !r.error);
  const aggregate = computeAggregate(successfulRuns.map(r => r.metrics));
  const varianceFindings = detectVarianceFindings(aggregate, successfulRuns.length);
  const provenance = aggregateProvenance(runs);

  return {
    spec,
    runs,
    aggregate,
    varianceFindings,
    completedRuns: successfulRuns.length,
    failedRuns,
    ...(provenance ? { provenance } : {}),
  };
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const msg = typeof signal?.reason === 'string' && signal.reason.length > 0
    ? signal.reason
    : 'Experiment aborted';
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Run a deterministic experiment.
 * The replayProducer is injected — the experiment runner doesn't invent simulation behavior.
 */
export function runExperiment(
  spec: ExperimentSpec,
  replayProducer: ReplayProducer,
): ExperimentSummary {
  const seeds = deriveSeeds(spec);
  const runs: ExperimentRunResult[] = [];
  let failedRuns = 0;

  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    try {
      const replayData = replayProducer(seed, spec.parameterOverrides, spec.tickLimit);
      runs.push(processReplayForRun(replayData, i, seed));
    } catch (err) {
      failedRuns++;
      runs.push({
        runIndex: i,
        seed,
        metrics: emptyMetrics(),
        summary: `seed=${seed}: FAILED`,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return finalizeExperimentSummary(spec, runs, failedRuns);
}

/**
 * Additive async, abortable, progress-reporting experiment runner (F-97169104).
 * Accepts either synchronous `ReplayProducer` or `AsyncReplayProducer`.
 */
export async function runExperimentAsync(
  spec: ExperimentSpec,
  replayProducer: AnyReplayProducer,
  options: AsyncExperimentOptions = {},
): Promise<ExperimentSummary> {
  const { signal, onProgress, yieldBetweenRuns = true } = options;
  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const seeds = deriveSeeds(spec);
  const runs: ExperimentRunResult[] = [];
  let failedRuns = 0;

  for (let i = 0; i < seeds.length; i++) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const seed = seeds[i];
    let failed = false;
    try {
      const replayData = await replayProducer(seed, spec.parameterOverrides, spec.tickLimit, signal);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      runs.push(processReplayForRun(replayData, i, seed));
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err instanceof Error ? err : createAbortError(signal);
      }
      failed = true;
      failedRuns++;
      runs.push({
        runIndex: i,
        seed,
        metrics: emptyMetrics(),
        summary: `seed=${seed}: FAILED`,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    onProgress?.({
      completed: i + 1,
      total: seeds.length,
      seed,
      runIndex: i,
      failed,
    });

    if (yieldBetweenRuns && i + 1 < seeds.length) {
      await yieldTurn();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
    }
  }

  return finalizeExperimentSummary(spec, runs, failedRuns);
}

// ============================================================
// Aggregate metrics computation
// ============================================================

const NUMERIC_METRIC_KEYS = [
  'totalTicks', 'encounterDuration', 'rumorSpreadReach',
  'factionHostilityPeak', 'encounterTicks', 'escalationPhases',
] as const;

const NULLABLE_TICK_KEYS = ['escalationTick'] as const;

function emptyMetrics(): ScenarioMetrics {
  return {
    totalTicks: 0,
    escalationTick: null,
    rumorSpreadReach: 0,
    encounterDuration: 0,
    factionHostilityPeak: 0,
    curves: [],
    encounterTicks: 0,
    escalationPhases: 0,
  };
}

/**
 * Keep scalars only on ExperimentRunResult. extractMetrics builds
 * curves[].values of length totalTicks; storing those across runs is
 * O(ticks × names × runs) and is never read by computeAggregate /
 * detectVarianceFindings / compareExperiments / summarizeRun.
 */
function retainExperimentMetrics(metrics: ScenarioMetrics): ScenarioMetrics {
  return {
    totalTicks: metrics.totalTicks,
    escalationTick: metrics.escalationTick,
    rumorSpreadReach: metrics.rumorSpreadReach,
    encounterDuration: metrics.encounterDuration,
    factionHostilityPeak: metrics.factionHostilityPeak,
    curves: MAX_RETAINED_CURVE_VALUES <= 0
      ? []
      : metrics.curves.map((c) => ({
        ...c,
        values: c.values.slice(0, MAX_RETAINED_CURVE_VALUES),
      })),
    encounterTicks: metrics.encounterTicks,
    escalationPhases: metrics.escalationPhases,
  };
}

export function computeAggregate(metricsArray: ScenarioMetrics[]): AggregateMetrics {
  if (metricsArray.length === 0) {
    return { means: {}, mins: {}, maxes: {}, variances: {}, rates: {} };
  }

  const n = metricsArray.length;
  const means: Record<string, number> = {};
  const mins: Record<string, number> = {};
  const maxes: Record<string, number> = {};
  const variances: Record<string, number> = {};
  const rates: Record<string, number> = {};

  // Compute for standard numeric metrics
  for (const key of NUMERIC_METRIC_KEYS) {
    const values = metricsArray.map(m => m[key]);
    const sum = values.reduce((a, b) => a + b, 0);
    const mean = sum / n;
    means[key] = mean;
    mins[key] = Math.min(...values);
    maxes[key] = Math.max(...values);
    const sumSqDiff = values.reduce((a, v) => a + (v - mean) ** 2, 0);
    variances[key] = sumSqDiff / n;
  }

  // Nullable tick metrics — compute from non-null values
  for (const key of NULLABLE_TICK_KEYS) {
    const validValues = metricsArray
      .map(m => m[key])
      .filter((v): v is number => v !== null);
    if (validValues.length > 0) {
      const sum = validValues.reduce((a, b) => a + b, 0);
      const mean = sum / validValues.length;
      means[key] = mean;
      mins[key] = Math.min(...validValues);
      maxes[key] = Math.max(...validValues);
      const sumSqDiff = validValues.reduce((a, v) => a + (v - mean) ** 2, 0);
      variances[key] = sumSqDiff / validValues.length;
    }
    // Rate: how often this metric fires
    rates[`${key}Rate`] = validValues.length / n;
  }

  // Survival rate (derived: if escalationTick is null, didn't escalate → "survived")
  const survivedCount = metricsArray.filter(m => m.escalationTick === null).length;
  rates['survivalRate'] = survivedCount / n;

  // Escalation rate
  rates['escalationRate'] = 1 - rates['survivalRate'];

  return { means, mins, maxes, variances, rates };
}

// ============================================================
// Variance analysis (heuristic)
// ============================================================

type VarianceRule = {
  code: string;
  metric: string;
  check: (agg: AggregateMetrics, runCount: number) => VarianceFinding | null;
};

const VARIANCE_RULES: VarianceRule[] = [
  {
    code: 'high_variance_encounter_duration',
    metric: 'encounterDuration',
    check: (agg) => {
      const variance = agg.variances['encounterDuration'] ?? 0;
      const mean = agg.means['encounterDuration'] ?? 0;
      if (mean === 0) return null;
      const cv = Math.sqrt(variance) / mean;
      if (cv > 0.5) {
        return {
          code: 'high_variance_encounter_duration',
          severity: cv > 0.8 ? 'high' : 'medium',
          metric: 'encounterDuration',
          summary: `Encounter duration varies widely (CV=${cv.toFixed(2)}, mean=${mean.toFixed(1)})`,
          likelyCause: 'Encounter triggers or exit conditions may be inconsistent across seeds',
          suggestion: 'Review encounter escalation thresholds and exit conditions',
        };
      }
      return null;
    },
  },
  {
    code: 'rare_escalation_trigger',
    metric: 'escalationTick',
    check: (agg) => {
      const rate = agg.rates['escalationRate'] ?? 0;
      if (rate > 0 && rate < 0.3) {
        return {
          code: 'rare_escalation_trigger',
          severity: 'medium',
          metric: 'escalationTick',
          summary: `Escalation triggers rarely (${(rate * 100).toFixed(0)}% of runs)`,
          likelyCause: 'Alert gain or escalation threshold may be miscalibrated',
          suggestion: 'Consider increasing alert gain or lowering escalation threshold',
        };
      }
      return null;
    },
  },
  {
    code: 'unstable_rumor_spread',
    metric: 'rumorSpreadReach',
    check: (agg) => {
      const variance = agg.variances['rumorSpreadReach'] ?? 0;
      const mean = agg.means['rumorSpreadReach'] ?? 0;
      if (mean === 0) return null;
      const cv = Math.sqrt(variance) / mean;
      if (cv > 0.4) {
        return {
          code: 'unstable_rumor_spread',
          severity: cv > 0.7 ? 'high' : 'medium',
          metric: 'rumorSpreadReach',
          summary: `Rumor spread reach is unstable (CV=${cv.toFixed(2)}, mean=${mean.toFixed(1)})`,
          likelyCause: 'Rumor propagation may depend too heavily on seed-dependent paths',
          suggestion: 'Add redundant rumor paths or increase rumor clarity',
        };
      }
      return null;
    },
  },
  {
    code: 'survival_outcomes_too_swingy',
    metric: 'survivalRate',
    check: (agg) => {
      const rate = agg.rates['survivalRate'] ?? 0;
      // Swingy = not clearly high or low (between 0.3–0.7 means unpredictable)
      if (rate >= 0.3 && rate <= 0.7) {
        return {
          code: 'survival_outcomes_too_swingy',
          severity: 'high',
          metric: 'survivalRate',
          summary: `Survival rate is unpredictable (${(rate * 100).toFixed(0)}% — neither safe nor deadly)`,
          likelyCause: 'Encounter lethality or escape mechanics may be seed-sensitive',
          suggestion: 'Tune encounter difficulty or add consistent escape paths',
        };
      }
      return null;
    },
  },
  {
    code: 'high_variance_hostility_peak',
    metric: 'factionHostilityPeak',
    check: (agg) => {
      const variance = agg.variances['factionHostilityPeak'] ?? 0;
      const mean = agg.means['factionHostilityPeak'] ?? 0;
      if (mean === 0) return null;
      const cv = Math.sqrt(variance) / mean;
      if (cv > 0.45) {
        return {
          code: 'high_variance_hostility_peak',
          severity: cv > 0.7 ? 'high' : 'medium',
          metric: 'factionHostilityPeak',
          summary: `Faction hostility peak varies widely (CV=${cv.toFixed(2)}, mean=${mean.toFixed(2)})`,
          likelyCause: 'Faction hostility escalation may lack consistent drivers',
          suggestion: 'Review hostility decay and event-driven hostility changes',
        };
      }
      return null;
    },
  },
  {
    code: 'escalation_timing_unstable',
    metric: 'escalationTick',
    check: (agg) => {
      const variance = agg.variances['escalationTick'] ?? 0;
      const mean = agg.means['escalationTick'] ?? 0;
      if (mean === 0) return null;
      const cv = Math.sqrt(variance) / mean;
      if (cv > 0.4) {
        return {
          code: 'escalation_timing_unstable',
          severity: cv > 0.7 ? 'high' : 'medium',
          metric: 'escalationTick',
          summary: `Escalation timing is unstable (CV=${cv.toFixed(2)}, mean tick=${mean.toFixed(1)})`,
          likelyCause: 'Alert pressure accumulation depends too much on event ordering',
          suggestion: 'Increase base alert gain or reduce variability in alert events',
        };
      }
      return null;
    },
  },
];

export function detectVarianceFindings(
  aggregate: AggregateMetrics,
  runCount: number,
): VarianceFinding[] {
  if (runCount < 2) return [];
  const findings: VarianceFinding[] = [];
  for (const rule of VARIANCE_RULES) {
    const finding = rule.check(aggregate, runCount);
    if (finding) findings.push(finding);
  }
  return findings;
}

// ============================================================
// Experiment comparison
// ============================================================

export function compareExperiments(
  before: ExperimentSummary,
  after: ExperimentSummary,
): ExperimentComparison {
  const improvements: string[] = [];
  const regressions: string[] = [];
  const unchanged: string[] = [];
  const metricDiffs: Record<string, { before: number; after: number; delta: number }> = {};

  // Compare means across all shared metrics
  const allKeys = new Set([
    ...Object.keys(before.aggregate.means),
    ...Object.keys(after.aggregate.means),
  ]);

  for (const key of allKeys) {
    const bVal = before.aggregate.means[key] ?? 0;
    const aVal = after.aggregate.means[key] ?? 0;
    const delta = aVal - bVal;
    metricDiffs[key] = { before: bVal, after: aVal, delta };

    const threshold = Math.max(0.05, Math.abs(bVal) * 0.1);
    if (Math.abs(delta) <= threshold) {
      unchanged.push(`${key}: stable (${bVal.toFixed(2)} → ${aVal.toFixed(2)})`);
    } else if (isImprovementDirection(key, delta)) {
      improvements.push(`${key}: improved (${bVal.toFixed(2)} → ${aVal.toFixed(2)})`);
    } else {
      regressions.push(`${key}: regressed (${bVal.toFixed(2)} → ${aVal.toFixed(2)})`);
    }
  }

  // Compare rates
  const allRateKeys = new Set([
    ...Object.keys(before.aggregate.rates),
    ...Object.keys(after.aggregate.rates),
  ]);

  for (const key of allRateKeys) {
    const bVal = before.aggregate.rates[key] ?? 0;
    const aVal = after.aggregate.rates[key] ?? 0;
    const delta = aVal - bVal;
    metricDiffs[key] = { before: bVal, after: aVal, delta };

    if (Math.abs(delta) <= 0.05) {
      unchanged.push(`${key}: stable (${(bVal * 100).toFixed(0)}% → ${(aVal * 100).toFixed(0)}%)`);
    } else if (isImprovementDirection(key, delta)) {
      improvements.push(`${key}: improved (${(bVal * 100).toFixed(0)}% → ${(aVal * 100).toFixed(0)}%)`);
    } else {
      regressions.push(`${key}: regressed (${(bVal * 100).toFixed(0)}% → ${(aVal * 100).toFixed(0)}%)`);
    }
  }

  // Compare variance findings
  const beforeFindings = before.varianceFindings.length;
  const afterFindings = after.varianceFindings.length;
  if (afterFindings < beforeFindings) {
    improvements.push(`Variance findings reduced: ${beforeFindings} → ${afterFindings}`);
  } else if (afterFindings > beforeFindings) {
    regressions.push(`Variance findings increased: ${beforeFindings} → ${afterFindings}`);
  }

  // Provenance comparability checks (F-555e8bd1)
  const warnings: string[] = [];
  if (before.provenance || after.provenance) {
    const beforeSource = before.provenance?.source ?? 'unknown';
    const afterSource = after.provenance?.source ?? 'unknown';
    if (beforeSource !== afterSource) {
      warnings.push(
        `Provenance mismatch: comparing "${beforeSource}" baseline against "${afterSource}" candidate — metric differences may reflect simulation mode changes rather than content tuning.`,
      );
    } else if (before.provenance?.syntheticFallback && after.provenance?.syntheticFallback) {
      warnings.push(
        'Both baseline and candidate used synthetic fallback ticks (not live engine simulation).',
      );
    }
    if (
      before.provenance?.packId
      && after.provenance?.packId
      && before.provenance.packId !== after.provenance.packId
    ) {
      warnings.push(
        `Pack mismatch: baseline ran pack "${before.provenance.packId}" while candidate ran pack "${after.provenance.packId}".`,
      );
    }
  }

  // Verdict
  let verdict: string;
  if (improvements.length > 0 && regressions.length === 0) {
    verdict = 'Clear improvement';
  } else if (regressions.length > 0 && improvements.length === 0) {
    verdict = 'Clear regression';
  } else if (improvements.length > 0 && regressions.length > 0) {
    verdict = 'Mixed results — some improvements, some regressions';
  } else {
    verdict = 'No significant changes';
  }

  return { improvements, regressions, unchanged, verdict, metricDiffs, warnings };
}

/**
 * Heuristic: which direction is "better" for a metric?
 * Positive delta = improvement for some, regression for others.
 */
function isImprovementDirection(metric: string, delta: number): boolean {
  // Lower is better for these
  const lowerIsBetter = ['encounterDuration', 'factionHostilityPeak', 'encounterTicks'];
  if (lowerIsBetter.some(m => metric.includes(m))) {
    return delta < 0;
  }
  // Higher survival/escalation rate is generally better if intentional
  // For rates, more escalation = more dramatic (better for paranoia goals)
  if (metric === 'survivalRate') return delta > 0;
  // For most metrics, higher = more dynamic = generally positive
  return delta > 0;
}

// ============================================================
// Parameter sweep
// ============================================================

export type SweepArgsValidation =
  | {
    ok: true;
    param: string;
    from: number;
    to: number;
    step: number;
    runs: number;
    values: number[];
    effectiveValues: number[];
    totalRuns: number;
    truncated: boolean;
  }
  | { ok: false; error: string };

/**
 * Shared parameter-sweep argument validation for REPL `/experiment-sweep` and
 * `experimentSweepTool` (F-d3a8b565). Explicitly rejects non-tunable params,
 * NaN / non-finite bounds, `step <= 0`, `to < from`, and invalid run counts,
 * then builds bounded values via `generateSweepValues()` respecting `MAX_EXPERIMENT_RUNS`.
 */
export function parseAndValidateSweepArgs(input: {
  param?: string;
  from?: string | number;
  to?: string | number;
  step?: string | number;
  runs?: string | number;
}): SweepArgsValidation {
  const param = input.param?.trim();
  if (!param) {
    return {
      ok: false,
      error: 'Missing parameter name. Example: rumorClarity 0.4 0.8 0.1',
    };
  }
  if (!isTunableParam(param)) {
    const names = Object.keys(TUNABLE_PARAMS).join(', ');
    return {
      ok: false,
      error: `Parameter "${param}" is not tunable. Tunable: ${names}`,
    };
  }

  const from = typeof input.from === 'number'
    ? input.from
    : parseFloat(input.from ?? '0.3');
  const to = typeof input.to === 'number'
    ? input.to
    : parseFloat(input.to ?? '0.8');
  const step = typeof input.step === 'number'
    ? input.step
    : parseFloat(input.step ?? '0.1');

  if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(step)) {
    return {
      ok: false,
      error: 'from/to/step must be finite numbers. Example: rumorClarity 0.4 0.8 0.1',
    };
  }
  if (step <= 0) {
    return {
      ok: false,
      error: `Step must be a positive number (> 0), got ${step}.`,
    };
  }
  if (to < from) {
    return {
      ok: false,
      error: `Sweep end (${to}) must be greater than or equal to start (${from}).`,
    };
  }

  let runs: number;
  if (input.runs === undefined) {
    runs = 5;
  } else if (typeof input.runs === 'number') {
    if (!Number.isSafeInteger(input.runs) || input.runs < 1 || input.runs > 1000) {
      return { ok: false, error: 'Run count must be an integer between 1 and 1000.' };
    }
    runs = input.runs;
  } else {
    const rawRuns = input.runs.trim();
    const parsedRuns = /^\d+$/.test(rawRuns) ? parseInt(rawRuns, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsedRuns) || parsedRuns < 1 || parsedRuns > 1000) {
      return { ok: false, error: 'Run count must be an integer between 1 and 1000.' };
    }
    runs = parsedRuns;
  }

  const values = generateSweepValues(from, to, step);
  const maxValues = Math.max(1, Math.floor(MAX_EXPERIMENT_RUNS / runs));
  const effectiveValues = values.slice(0, Math.min(MAX_EXPERIMENT_RUNS, maxValues));
  const truncated = effectiveValues.length < values.length;

  return {
    ok: true,
    param,
    from,
    to,
    step,
    runs,
    values,
    effectiveValues,
    totalRuns: effectiveValues.length * runs,
    truncated,
  };
}

export function generateSweepValues(
  from: number,
  to: number,
  step: number,
): number[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(step)) return [];
  if (step <= 0) return [from];
  const values: number[] = [];
  // Use epsilon to handle floating-point edge cases.
  // Cap at MAX_EXPERIMENT_RUNS so a tiny step cannot allocate millions.
  for (let v = from; v <= to + step * 0.001 && values.length < MAX_EXPERIMENT_RUNS; v += step) {
    values.push(Math.round(v * 1000) / 1000);
    // Reject a step too small to advance `v` (would inf-loop / exceed the cap).
    if (!Number.isFinite(v) || v + step === v) break;
  }
  return values;
}

export function runParameterSweep(
  sweepSpec: ParameterSweepSpec,
  replayProducer: ReplayProducer,
): ParameterSweepResult {
  const points: SweepPoint[] = [];
  // F-ed01752b — per-axis slice still allows values.length * runs to hit 1e8.
  // Cap the product so a 10000-value sweep with runs>1 cannot execute 10000 batches.
  const perPoint = runsPerPoint(sweepSpec.baseExperiment);
  const maxValues = perPoint <= 0
    ? MAX_EXPERIMENT_RUNS
    : Math.max(1, Math.floor(MAX_EXPERIMENT_RUNS / perPoint));
  const values = sweepSpec.values.slice(0, Math.min(MAX_EXPERIMENT_RUNS, maxValues));

  for (const value of values) {
    const experimentSpec: ExperimentSpec = {
      ...sweepSpec.baseExperiment,
      id: `${sweepSpec.baseExperiment.id}_${sweepSpec.param}_${value}`,
      label: `${sweepSpec.param}=${value}`,
      parameterOverrides: {
        ...(sweepSpec.baseExperiment.parameterOverrides ?? {}),
        [sweepSpec.param]: value,
      },
    };
    const summary = runExperiment(experimentSpec, replayProducer);
    points.push({ value, summary });
  }

  const recommendation = generateSweepRecommendation(sweepSpec.param, points);

  return { param: sweepSpec.param, points, recommendation };
}

/**
 * Additive async, abortable, progress-reporting parameter sweep runner (F-97169104).
 */
export async function runParameterSweepAsync(
  sweepSpec: ParameterSweepSpec,
  replayProducer: AnyReplayProducer,
  options: AsyncSweepOptions = {},
): Promise<ParameterSweepResult> {
  const { signal, onProgress, yieldBetweenRuns = true } = options;
  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const points: SweepPoint[] = [];
  const perPoint = runsPerPoint(sweepSpec.baseExperiment);
  const maxValues = perPoint <= 0
    ? MAX_EXPERIMENT_RUNS
    : Math.max(1, Math.floor(MAX_EXPERIMENT_RUNS / perPoint));
  const values = sweepSpec.values.slice(0, Math.min(MAX_EXPERIMENT_RUNS, maxValues));
  const overallTotal = values.length * perPoint;
  let overallCompleted = 0;

  for (let pointIndex = 0; pointIndex < values.length; pointIndex++) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const value = values[pointIndex];
    const experimentSpec: ExperimentSpec = {
      ...sweepSpec.baseExperiment,
      id: `${sweepSpec.baseExperiment.id}_${sweepSpec.param}_${value}`,
      label: `${sweepSpec.param}=${value}`,
      parameterOverrides: {
        ...(sweepSpec.baseExperiment.parameterOverrides ?? {}),
        [sweepSpec.param]: value,
      },
    };
    const summary = await runExperimentAsync(experimentSpec, replayProducer, {
      signal,
      yieldBetweenRuns,
      onProgress: onProgress
        ? (p) => {
          overallCompleted++;
          onProgress({
            pointIndex,
            totalPoints: values.length,
            value,
            runCompleted: p.completed,
            runTotal: p.total,
            overallCompleted,
            overallTotal,
          });
        }
        : undefined,
    });
    points.push({ value, summary });
  }

  const recommendation = generateSweepRecommendation(sweepSpec.param, points);

  return { param: sweepSpec.param, points, recommendation };
}

function generateSweepRecommendation(param: string, points: SweepPoint[]): string | undefined {
  if (points.length < 2) return undefined;

  // Find the point with fewest variance findings, then lowest mean encounter duration as tiebreaker
  let bestIdx = 0;
  let bestScore = Infinity;

  for (let i = 0; i < points.length; i++) {
    const summary = points[i].summary;
    const varianceCount = summary.varianceFindings.length;
    const avgEncDur = summary.aggregate.means['encounterDuration'] ?? 0;
    // Score: prioritize fewer variance findings, then lower encounter flakiness
    const totalVariance = Object.values(summary.aggregate.variances).reduce((a, b) => a + b, 0);
    const score = varianceCount * 1000 + totalVariance;
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const bestValue = points[bestIdx].value;
  const bestVF = points[bestIdx].summary.varianceFindings.length;
  return `Recommended ${param}=${bestValue} (fewest variance findings: ${bestVF}, lowest aggregate variance)`;
}

// ============================================================
// Experiment plans
// ============================================================

type PlanTemplate = {
  pattern: RegExp;
  build: (goal: string, session: DesignSession | null) => ExperimentPlan;
};

const PLAN_TEMPLATES: PlanTemplate[] = [
  {
    pattern: /compare|baseline.*tuned|tuned.*baseline|before.*after|a.*vs.*b/i,
    build: (goal, _session) => ({
      goal,
      steps: [
        { id: 1, description: 'Run baseline experiment', command: 'experiment run --label baseline --runs 20', params: { label: 'baseline', runs: '20' }, status: 'pending' },
        { id: 2, description: 'Run tuned experiment', command: 'experiment run --label tuned --runs 20', params: { label: 'tuned', runs: '20' }, status: 'pending' },
        { id: 3, description: 'Compare aggregate metrics', command: 'experiment compare baseline tuned', params: { before: 'baseline', after: 'tuned' }, status: 'pending' },
        { id: 4, description: 'Surface variance findings', command: 'experiment findings', params: {} as Record<string, string>, status: 'pending' },
        { id: 5, description: 'Suggest next tuning action', command: 'tune', params: {} as Record<string, string>, status: 'pending' },
      ],
      estimatedRuns: 40,
      expectedOutputs: ['baseline summary', 'tuned summary', 'comparison report', 'variance findings'],
    }),
  },
  {
    pattern: /sweep|range|parameter/i,
    build: (goal, _session) => {
      const paramMatch = goal.match(/(?:sweep|range)\s+(\w+)/i);
      const param = paramMatch?.[1] ?? 'rumorClarity';
      return {
        goal,
        steps: [
          { id: 1, description: `Sweep ${param} across range`, command: `experiment sweep --param ${param} --from 0.3 --to 0.8 --step 0.1 --runs 10`, params: { param, from: '0.3', to: '0.8', step: '0.1', runs: '10' }, status: 'pending' },
          { id: 2, description: 'Review per-value aggregates', command: 'experiment sweep-results', params: {} as Record<string, string>, status: 'pending' },
          { id: 3, description: 'Identify stable range', command: 'experiment findings', params: {} as Record<string, string>, status: 'pending' },
        ],
        estimatedRuns: 60,
        expectedOutputs: ['sweep results', 'per-value aggregates', 'stable range recommendation'],
      };
    },
  },
  {
    // Default: simple batch-run experiment
    pattern: /.*/,
    build: (goal, _session) => ({
      goal,
      steps: [
        { id: 1, description: 'Run experiment batch', command: 'experiment run --runs 20', params: { runs: '20' }, status: 'pending' },
        { id: 2, description: 'Analyze aggregate metrics', command: 'experiment summary', params: {} as Record<string, string>, status: 'pending' },
        { id: 3, description: 'Detect variance findings', command: 'experiment findings', params: {} as Record<string, string>, status: 'pending' },
      ],
      estimatedRuns: 20,
      expectedOutputs: ['experiment summary', 'aggregate metrics', 'variance findings'],
    }),
  },
];

export function generateExperimentPlan(
  goal: string,
  session: DesignSession | null = null,
): ExperimentPlan {
  for (const template of PLAN_TEMPLATES) {
    if (template.pattern.test(goal)) {
      return template.build(goal, session);
    }
  }
  // Fallback (shouldn't reach due to .* catch-all)
  return PLAN_TEMPLATES[PLAN_TEMPLATES.length - 1].build(goal, session);
}

// ============================================================
// Formatting
// ============================================================

export function formatProvenanceLine(provenance: ExperimentProvenance): string {
  const details: string[] = [];
  if (provenance.simulationMode) details.push(provenance.simulationMode);
  if (provenance.packId) {
    details.push(`pack: ${provenance.packId}`);
  } else if (provenance.packPath) {
    details.push(`pack: ${provenance.packPath}`);
  } else if (provenance.packSource && provenance.packSource !== 'none') {
    details.push(`pack: ${provenance.packSource}`);
  }
  if (provenance.syntheticFallback) details.push('synthetic fallback');
  return details.length > 0
    ? `${provenance.source} (${details.join(', ')})`
    : provenance.source;
}

export function formatExperimentSummary(summary: ExperimentSummary): string {
  const lines: string[] = [];
  lines.push(`Experiment: ${summary.spec.label} (${summary.spec.id})`);
  lines.push(`Runs: ${summary.completedRuns} completed, ${summary.failedRuns} failed`);
  if (summary.provenance) {
    lines.push(`Source: ${formatProvenanceLine(summary.provenance)}`);
    if (summary.provenance.syntheticFallback || summary.provenance.source === 'synthetic') {
      lines.push('WARNING: Synthetic fallback ticks were used — results do not reflect live engine simulation.');
    }
  }

  if (Object.keys(summary.aggregate.means).length > 0) {
    lines.push('');
    lines.push('Aggregate Metrics:');
    for (const [key, mean] of Object.entries(summary.aggregate.means)) {
      const min = summary.aggregate.mins[key] ?? 0;
      const max = summary.aggregate.maxes[key] ?? 0;
      const variance = summary.aggregate.variances[key] ?? 0;
      lines.push(`  ${key}: mean=${mean.toFixed(2)}, min=${min.toFixed(2)}, max=${max.toFixed(2)}, variance=${variance.toFixed(3)}`);
    }
  }

  if (Object.keys(summary.aggregate.rates).length > 0) {
    lines.push('');
    lines.push('Rates:');
    for (const [key, rate] of Object.entries(summary.aggregate.rates)) {
      lines.push(`  ${key}: ${(rate * 100).toFixed(0)}%`);
    }
  }

  if (summary.varianceFindings.length > 0) {
    lines.push('');
    lines.push(`Variance Findings (${summary.varianceFindings.length}):`);
    for (const f of summary.varianceFindings) {
      lines.push(`  [${f.severity}] ${f.code}: ${f.summary}`);
      if (f.suggestion) lines.push(`    → ${f.suggestion}`);
    }
  }

  return lines.join('\n');
}

export function formatExperimentComparison(comparison: ExperimentComparison): string {
  const lines: string[] = [];
  lines.push(`Verdict: ${comparison.verdict}`);

  if (comparison.warnings && comparison.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warn of comparison.warnings) lines.push(`  ! ${warn}`);
  }

  if (comparison.improvements.length > 0) {
    lines.push('');
    lines.push('Improved:');
    for (const imp of comparison.improvements) lines.push(`  + ${imp}`);
  }

  if (comparison.regressions.length > 0) {
    lines.push('');
    lines.push('Regressed:');
    for (const reg of comparison.regressions) lines.push(`  - ${reg}`);
  }

  if (comparison.unchanged.length > 0) {
    lines.push('');
    lines.push('Unchanged:');
    for (const unc of comparison.unchanged) lines.push(`  = ${unc}`);
  }

  return lines.join('\n');
}

export function formatParameterSweepResult(result: ParameterSweepResult): string {
  const lines: string[] = [];
  lines.push(`Parameter Sweep: ${result.param}`);
  lines.push(`Points: ${result.points.length}`);

  const uniqueProvenanceLines: string[] = [];
  const seenProvenance = new Set<string>();
  let hasSynthetic = false;
  let hasMissingProvenance = false;
  for (const point of result.points) {
    const prov = point.summary.provenance;
    if (!prov) {
      hasMissingProvenance = true;
      continue;
    }
    if (prov.syntheticFallback || prov.source === 'synthetic') {
      hasSynthetic = true;
    }
    const formatted = formatProvenanceLine(prov);
    if (!seenProvenance.has(formatted)) {
      seenProvenance.add(formatted);
      uniqueProvenanceLines.push(formatted);
    }
  }
  const hasMixedProvenance =
    uniqueProvenanceLines.length > 1 || (uniqueProvenanceLines.length > 0 && hasMissingProvenance);

  if (uniqueProvenanceLines.length > 0) {
    lines.push(`Source: ${uniqueProvenanceLines.join('; ')}`);
    if (hasSynthetic) {
      lines.push('WARNING: Synthetic fallback ticks were used — results do not reflect live engine simulation.');
    }
  }

  for (const point of result.points) {
    const s = point.summary;
    const varFindings = s.varianceFindings.length;
    const meansStr = Object.entries(s.aggregate.means)
      .slice(0, 3)
      .map(([k, v]) => `${k}=${v.toFixed(2)}`)
      .join(', ');
    const provMarker = hasMixedProvenance
      ? (s.provenance ? ` [${formatProvenanceLine(s.provenance)}]` : ' [unknown source]')
      : '';
    lines.push(`  ${result.param}=${point.value}: ${s.completedRuns}/${s.spec.runs} runs, ${varFindings} variance findings, ${meansStr}${provMarker}`);
  }

  if (result.recommendation) {
    lines.push('');
    lines.push(result.recommendation);
  }

  return lines.join('\n');
}

export function formatExperimentPlan(plan: ExperimentPlan): string {
  const lines: string[] = [];
  lines.push(`Experiment Plan: ${plan.goal}`);
  lines.push(`Estimated runs: ${plan.estimatedRuns}`);
  lines.push('');
  lines.push('Steps:');
  for (const step of plan.steps) {
    const icon = step.status === 'executed' ? '●'
      : step.status === 'failed' ? '✗'
      : step.status === 'skipped' ? '○'
      : '◇';
    lines.push(`  ${icon} ${step.id}. ${step.description}`);
    lines.push(`     ${step.command}`);
  }
  if (plan.expectedOutputs.length > 0) {
    lines.push('');
    lines.push('Expected outputs:');
    for (const out of plan.expectedOutputs) {
      lines.push(`  • ${out}`);
    }
  }
  return lines.join('\n');
}

export function formatRunResults(runs: ExperimentRunResult[]): string {
  const lines: string[] = [];
  lines.push(`Run Results (${runs.length}):`);
  for (const run of runs) {
    const icon = run.error ? '✗' : '●';
    lines.push(`  ${icon} [${run.runIndex}] ${run.summary}`);
  }
  return lines.join('\n');
}
