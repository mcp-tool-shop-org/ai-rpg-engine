// simulate.ts — Pillar 5 stateless simulation, balance analysis, and regression comparison CLI.
//
// Exposes:
//   - `runSimulate(args, deps)` -> `ai-rpg-engine simulate <pack-id|module-path|pack.json>`
//   - `runAnalyze(args, deps)`  -> `ai-rpg-engine analyze <report.json|pack-id|module-path|pack.json>`
//   - `runCompare(args, deps)`  -> `ai-rpg-engine compare <baseline> <candidate>`
//
// All three return a numeric exit code (`0 | 1`) and never call `process.exit`
// directly (matching `runValidate` / `runAuditContent`), accept injectable
// `{ log, error }` sinks, enforce bounded regular-file reads, sanitize all
// human diagnostics, and support `--json`, `--ascii`/`--plain`, and `--help`.

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  sanitizeDiagnosticText,
  type UnresolvedAiProfilePolicy,
} from '@ai-rpg-engine/content-schema';
import {
  runSimulationBatch,
  runParameterSweep,
  analyzeSimulationBalance,
  compareSimulations,
  type BalanceThresholds,
  type CompareSimulationOptions,
  type ParameterSweepAxis,
  type ParameterSweepReport,
  type SimulationBalanceAnalysis,
  type SimulationBatchInput,
  type SimulationBatchReport,
  type SimulationComparisonReport,
  type SimulationPolicyId,
} from '@ai-rpg-engine/modules/simulation';
import {
  applyGlyphPunctuation,
  clipToWidth,
  detectAsciiOnly,
  frameRule,
  glyphsFor,
  resolveRenderWidth,
  withGlyphs,
  wrapToWidth,
} from '@ai-rpg-engine/terminal-ui';
import { allPacks } from './packs.js';
import { loadExternalPack, PackLoadError } from './external-pack.js';
import { CLI_JSON_FILE_MAX_BYTES, readBoundedRegularFileSync } from './bounded-read.js';
import { parseJsonFlag } from './cli-flags.js';
import { bootJsonContentPackFile, isJsonPackPath } from './content-boot.js';

export interface SimulateDeps {
  log: (msg: string) => void;
  error: (msg: string) => void;
}

const defaultDeps: SimulateDeps = {
  log: (m) => console.log(m),
  error: (m) => console.error(m),
};

const MAX_SEED = 2147483647;
const MAX_RUNS = 10_000;
const MAX_ROUNDS = 10_000;
const VALID_POLICIES: ReadonlySet<SimulationPolicyId> = new Set([
  'idle',
  'defend',
  'aggressive',
  'explore',
]);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const AGGREGATE_METRICS = [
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
] as const;

type AggregateMetricKey = (typeof AGGREGATE_METRICS)[number];

let simAtomicSeq = 0;

function writeFileAtomicSync(dest: string, content: string): void {
  const resolved = path.resolve(dest);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${resolved}.tmp-${process.pid}-${++simAtomicSeq}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
}

function looksLikePath(token: string): boolean {
  return /[\\/]/.test(token) || token.startsWith('.') || /^[A-Za-z]:/.test(token) || isJsonPackPath(token);
}

type FlagTokenScan = {
  valueSlots: Set<number>;
  valuesByFlag: Map<string, string[]>;
  missingValueFlag?: string;
  duplicateFlag?: string;
  unknownFlag?: string;
  positionals: string[];
};

function scanArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
  repeatableFlags: ReadonlySet<string> = new Set(),
): FlagTokenScan {
  const valueSlots = new Set<number>();
  const valuesByFlag = new Map<string, string[]>();
  const positionals: string[] = [];
  let missingValueFlag: string | undefined;
  let duplicateFlag: string | undefined;
  let unknownFlag: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;

    if (valueFlags.has(flagName)) {
      const existing = valuesByFlag.get(flagName);
      if (existing && !repeatableFlags.has(flagName) && duplicateFlag === undefined) {
        duplicateFlag = flagName;
      }
      let raw: string | undefined;
      if (eqIdx >= 0) {
        raw = arg.slice(eqIdx + 1);
      } else if (i + 1 < args.length) {
        const next = args[i + 1];
        const nextEq = next.indexOf('=');
        const nextFlag = nextEq >= 0 ? next.slice(0, nextEq) : next;
        if (!valueFlags.has(nextFlag) && !booleanFlags.has(next)) {
          raw = next;
          valueSlots.add(i + 1);
          i++;
        }
      }
      if (raw === undefined || raw.trim() === '' || (eqIdx < 0 && raw.startsWith('-') && !/^-\d/.test(raw))) {
        if (missingValueFlag === undefined) missingValueFlag = flagName;
      } else {
        if (existing) existing.push(raw);
        else valuesByFlag.set(flagName, [raw]);
      }
      continue;
    }

    if (booleanFlags.has(arg)) {
      continue;
    }

    if (unknownFlag === undefined) {
      unknownFlag = arg;
    }
  }

  return {
    valueSlots,
    valuesByFlag,
    missingValueFlag,
    duplicateFlag,
    unknownFlag,
    positionals,
  };
}

function hasBoolean(args: readonly string[], valueSlots: ReadonlySet<number>, flag: string): boolean {
  return args.some((a, i) => !valueSlots.has(i) && a === flag);
}

function parseWholeInt(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

function parseRate(raw: string): number | null {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

function parseFiniteNumber(raw: string): number | null {
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseSeedsCsv(raw: string): number[] | null {
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) return null;
  const seeds: number[] = [];
  for (const part of parts) {
    const n = parseWholeInt(part, 0, MAX_SEED);
    if (n === null) return null;
    seeds.push(n);
  }
  return seeds;
}

function coerceSweepValue(raw: string): number | string | boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

function parseSweepSpec(raw: string): ParameterSweepAxis | null {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) return null;
  const key = raw.slice(0, eqIdx).trim();
  if (!key || DANGEROUS_KEYS.has(key) || !/^[A-Za-z0-9._-]+$/.test(key)) return null;
  const valueStr = raw.slice(eqIdx + 1);
  const parts = valueStr.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) return null;
  return {
    key,
    values: parts.map(coerceSweepValue),
  };
}

type CommonSimOptions = {
  seeds?: number[];
  runs?: number;
  baseSeed?: number;
  maxRounds?: number;
  policy?: SimulationPolicyId;
  hostPackId?: string;
  manifestPath?: string;
  startZoneId?: string;
  unresolvedAiProfile: UnresolvedAiProfilePolicy;
};

type CommonSimParseResult =
  | { ok: true; opts: CommonSimOptions }
  | { ok: false; code: string; message: string; hint: string };

function parseCommonSimFlags(
  valuesByFlag: Map<string, string[]>,
  prefix: string,
): CommonSimParseResult {
  let seeds: number[] | undefined;
  const seedsRaw = valuesByFlag.get('--seeds')?.[0];
  if (seedsRaw !== undefined) {
    const parsed = parseSeedsCsv(seedsRaw);
    if (!parsed) {
      return {
        ok: false,
        code: `${prefix}_INVALID_SEEDS`,
        message: `--seeds must be comma-separated integers (0-${MAX_SEED}), got "${seedsRaw}".`,
        hint: 'Example: --seeds 1,2,3 or --seeds=42,43.',
      };
    }
    seeds = parsed;
  }

  let runs: number | undefined;
  const runsRaw = valuesByFlag.get('--runs')?.[0];
  if (runsRaw !== undefined) {
    const parsed = parseWholeInt(runsRaw, 1, MAX_RUNS);
    if (parsed === null) {
      return {
        ok: false,
        code: `${prefix}_INVALID_RUNS`,
        message: `--runs must be an integer in 1..${MAX_RUNS}, got "${runsRaw}".`,
        hint: 'Example: --runs 10 --seed-start 100.',
      };
    }
    runs = parsed;
  }

  if (seeds !== undefined && runs !== undefined) {
    return {
      ok: false,
      code: `${prefix}_CONFLICTING_SEEDS`,
      message: 'Cannot combine --seeds with --runs.',
      hint: 'Pass either --seeds <csv> or --runs <n> (with optional --seed-start <n>).',
    };
  }

  let baseSeed: number | undefined;
  const seedStartRaw = valuesByFlag.get('--seed-start')?.[0] ?? valuesByFlag.get('--base-seed')?.[0];
  if (valuesByFlag.has('--seed-start') && valuesByFlag.has('--base-seed')) {
    return {
      ok: false,
      code: `${prefix}_DUPLICATE_FLAG`,
      message: 'Cannot combine --seed-start with --base-seed.',
      hint: 'Pass --seed-start <n> once.',
    };
  }
  if (seedStartRaw !== undefined) {
    const parsed = parseWholeInt(seedStartRaw, 0, MAX_SEED);
    if (parsed === null) {
      return {
        ok: false,
        code: `${prefix}_INVALID_SEED`,
        message: `--seed-start must be an integer (0-${MAX_SEED}), got "${seedStartRaw}".`,
        hint: 'Example: --runs 5 --seed-start 100.',
      };
    }
    baseSeed = parsed;
  }

  let maxRounds: number | undefined;
  const roundsRaw = valuesByFlag.get('--rounds')?.[0];
  if (roundsRaw !== undefined) {
    const parsed = parseWholeInt(roundsRaw, 1, MAX_ROUNDS);
    if (parsed === null) {
      return {
        ok: false,
        code: `${prefix}_INVALID_ROUNDS`,
        message: `--rounds must be an integer in 1..${MAX_ROUNDS}, got "${roundsRaw}".`,
        hint: 'Example: --rounds 25.',
      };
    }
    maxRounds = parsed;
  }

  let policy: SimulationPolicyId | undefined;
  const policyRaw = valuesByFlag.get('--policy')?.[0];
  if (policyRaw !== undefined) {
    if (!VALID_POLICIES.has(policyRaw as SimulationPolicyId)) {
      return {
        ok: false,
        code: `${prefix}_INVALID_POLICY`,
        message: `--policy must be one of idle, defend, aggressive, explore; got "${policyRaw}".`,
        hint: 'Example: --policy explore or --policy aggressive.',
      };
    }
    policy = policyRaw as SimulationPolicyId;
  }

  let unresolvedAiProfile: UnresolvedAiProfilePolicy = 'fail';
  const profileRaw = valuesByFlag.get('--unresolved-ai-profile')?.[0];
  if (profileRaw !== undefined) {
    if (profileRaw !== 'fail' && profileRaw !== 'warn') {
      return {
        ok: false,
        code: `${prefix}_INVALID_UNRESOLVED_AI_PROFILE`,
        message: `--unresolved-ai-profile must be "fail" or "warn", got "${profileRaw}".`,
        hint: 'Pass --unresolved-ai-profile fail (default) or --unresolved-ai-profile warn.',
      };
    }
    unresolvedAiProfile = profileRaw;
  }

  const hostPackId = valuesByFlag.get('--host')?.[0];
  const manifestPath = valuesByFlag.get('--manifest')?.[0];
  const startZoneId = valuesByFlag.get('--start')?.[0];

  return {
    ok: true,
    opts: {
      ...(seeds !== undefined ? { seeds } : {}),
      ...(runs !== undefined ? { runs } : {}),
      ...(baseSeed !== undefined ? { baseSeed } : {}),
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(policy !== undefined ? { policy } : {}),
      ...(hostPackId !== undefined ? { hostPackId } : {}),
      ...(manifestPath !== undefined ? { manifestPath } : {}),
      ...(startZoneId !== undefined ? { startZoneId } : {}),
      unresolvedAiProfile,
    },
  };
}

type ResolvedTarget =
  | { ok: true; input: SimulationBatchInput }
  | { ok: false; code: string; message: string; hint: string; details?: string[] };

async function resolveSimulationTarget(
  target: string,
  opts: CommonSimOptions,
  prefix: string,
): Promise<ResolvedTarget> {
  const commonFields = {
    ...(opts.seeds !== undefined ? { seeds: opts.seeds } : {}),
    ...(opts.runs !== undefined ? { runs: opts.runs } : {}),
    ...(opts.baseSeed !== undefined ? { baseSeed: opts.baseSeed } : {}),
    ...(opts.maxRounds !== undefined ? { maxRounds: opts.maxRounds } : {}),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
  };

  // 1. Bundled starter ID
  const bundled = allPacks.find((p) => p.meta.id === target);
  if (bundled) {
    return {
      ok: true,
      input: {
        packId: bundled.meta.id,
        createWorld: (seed: number) => ({ engine: bundled.createGame(seed) }),
        ...commonFields,
      },
    };
  }

  // 2. Raw JSON ContentPack file via `@ai-rpg-engine/modules/host` (`bootContentPack`)
  if (isJsonPackPath(target)) {
    const probeSeed = opts.seeds?.[0] ?? opts.baseSeed ?? 1;
    const booted = bootJsonContentPackFile(target, {
      seed: probeSeed,
      hostPackId: opts.hostPackId,
      manifestPath: opts.manifestPath,
      startZoneId: opts.startZoneId,
      unresolvedAiProfile: opts.unresolvedAiProfile,
      emitInitialZoneEntry: true,
    });
    if (!booted.ok) {
      const details: string[] = [];
      if (booted.gateReport) details.push(...booted.gateReport.split('\n'));
      if (booted.errors) {
        for (const e of booted.errors) details.push(`${e.path}: ${e.message}`);
      }
      return {
        ok: false,
        code: `${prefix}_${booted.code}`,
        message: booted.message,
        hint: booted.hint,
        ...(details.length > 0 ? { details } : {}),
      };
    }
    const { pack, bootOptions, loadedPack } = booted;
    booted.booted.dispose();
    return {
      ok: true,
      input: {
        pack,
        bootOptions,
        packId: loadedPack.meta.id,
        ...commonFields,
      },
    };
  }

  // 3. External built JS/ESM pack module
  if (!looksLikePath(target)) {
    return {
      ok: false,
      code: `${prefix}_PACK_UNKNOWN`,
      message: `Unknown pack "${target}".`,
      hint: `Available starters: ${allPacks.map((p) => p.meta.id).join(', ')}. Or pass a path to a built module or .json ContentPack.`,
    };
  }

  try {
    const ext = await loadExternalPack(target);
    return {
      ok: true,
      input: {
        packId: ext.meta.id,
        createWorld: (seed: number) => ({ engine: ext.createGame(seed) }),
        ...commonFields,
      },
    };
  } catch (err) {
    if (err instanceof PackLoadError) {
      return {
        ok: false,
        code: `${prefix}_${err.code}`,
        message: err.message,
        hint: err.hint,
      };
    }
    throw err;
  }
}

type SavedReportProbe =
  | { kind: 'not-report' }
  | { kind: 'valid'; report: SimulationBatchReport }
  | { kind: 'invalid'; message: string; hint: string };

function isValidBatchReport(data: unknown): data is SimulationBatchReport {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const r = data as Record<string, unknown>;
  if (r.schemaVersion !== '1.0.0') return false;
  if (r.provenance !== 'simulation') return false;
  if (typeof r.packId !== 'string' || r.packId.trim().length === 0) return false;
  if (typeof r.policy !== 'string' || !VALID_POLICIES.has(r.policy as SimulationPolicyId)) return false;
  if (typeof r.seedCount !== 'number' || !Number.isFinite(r.seedCount) || r.seedCount < 0) return false;
  if (!Array.isArray(r.seeds) || !r.seeds.every((s) => typeof s === 'number' && Number.isFinite(s))) return false;
  if (typeof r.maxRounds !== 'number' || !Number.isFinite(r.maxRounds) || r.maxRounds < 0) return false;
  if (!Array.isArray(r.runs)) return false;
  if (!r.aggregate || typeof r.aggregate !== 'object' || Array.isArray(r.aggregate)) return false;
  const agg = r.aggregate as Record<string, unknown>;
  for (const metric of AGGREGATE_METRICS) {
    if (typeof agg[metric] !== 'number' || !Number.isFinite(agg[metric])) return false;
  }
  return true;
}

function probeSavedSimulationReport(filePath: string): SavedReportProbe {
  if (!isJsonPackPath(filePath)) return { kind: 'not-report' };
  let raw: string;
  try {
    raw = readBoundedRegularFileSync(filePath, CLI_JSON_FILE_MAX_BYTES);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      kind: 'invalid',
      message: `Could not read "${filePath}": ${reason}`,
      hint: 'Pass a readable JSON simulation report or ContentPack file.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      kind: 'invalid',
      message: `Invalid JSON in "${filePath}": ${reason}`,
      hint: 'Verify the file is valid UTF-8 JSON produced by `simulate --json` or a valid ContentPack.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      kind: 'invalid',
      message: `"${filePath}" must contain a JSON object.`,
      hint: 'Pass a `simulate --json` report or a JSON ContentPack object.',
    };
  }

  const rec = parsed as Record<string, unknown>;
  if (Array.isArray(rec.cells) && !('zones' in rec) && !('entities' in rec)) {
    return {
      kind: 'invalid',
      message: `"${filePath}" is a parameter sweep report, not a single SimulationBatchReport.`,
      hint: 'Pass a single batch report generated with `ai-rpg-engine simulate <target> --json --out report.json` (without `--sweep`).',
    };
  }

  const looksLikeSimReport =
    rec.provenance === 'simulation'
    || 'aggregate' in rec
    || ('runs' in rec && !('zones' in rec) && !('entities' in rec));

  if (!looksLikeSimReport) {
    return { kind: 'not-report' };
  }

  if (!isValidBatchReport(parsed)) {
    return {
      kind: 'invalid',
      message: `"${filePath}" is not a valid SimulationBatchReport (schemaVersion 1.0.0).`,
      hint: 'Generate a report with `ai-rpg-engine simulate <target> --json --out report.json`.',
    };
  }

  return { kind: 'valid', report: parsed };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtNum(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

function fmtSigned(v: number): string {
  const s = fmtNum(v);
  return v > 0 ? `+${s}` : s;
}

function emitError(
  json: boolean,
  deps: SimulateDeps,
  glyphOpts: { ascii?: boolean } | undefined,
  code: string,
  message: string,
  hint: string,
  details?: string[],
): number {
  if (json) {
    deps.log(JSON.stringify({ ok: false, code, message, hint, ...(details && details.length > 0 ? { details } : {}) }));
    return 1;
  }
  const g = glyphsFor(glyphOpts);
  const clean = (s: string) => applyGlyphPunctuation(sanitizeDiagnosticText(s, 1024), glyphOpts);
  deps.error(`${g.errorMark} [${clean(code)}] ${clean(message)}`);
  if (details) {
    for (const d of details) deps.error(`  ${clean(d)}`);
  }
  deps.error(`  Hint: ${clean(hint)}`);
  return 1;
}

function formatSimulationHuman(report: SimulationBatchReport, width: number): string[] {
  const rule = frameRule({ width });
  const lines: string[] = [
    rule,
    `  ${clipToWidth(`SIMULATION REPORT ${glyphsFor().emDash} ${report.packId}`, Math.max(1, width - 2))}`,
    rule,
  ];
  const push = (text: string) => {
    lines.push(...wrapToWidth(`  ${text}`, width));
  };
  push(`Policy: ${report.policy}  Seeds: ${report.seedCount} (${report.seeds.join(', ')})  Max rounds: ${report.maxRounds}`);
  const agg = report.aggregate;
  push(`Survival: ${fmtPct(agg.survivalRate)}  Defeat: ${fmtPct(agg.defeatRate)}  Completion: ${fmtPct(agg.completionRate)}`);
  push(`Mean rounds: ${fmtNum(agg.meanRounds)}  Mean HP ratio: ${fmtPct(agg.meanFinalHpRatio)}`);
  push(`Mean kills: ${fmtNum(agg.meanKills)}  Dmg dealt: ${fmtNum(agg.meanDamageDealt)}  Dmg taken: ${fmtNum(agg.meanDamageTaken)}`);
  push(`Unique zones: ${agg.uniqueZonesVisited}  Events: ${agg.totalEventsEmitted}`);
  lines.push(rule);
  return lines;
}

function formatSweepHuman(sweep: ParameterSweepReport, width: number): string[] {
  const rule = frameRule({ width });
  const g = glyphsFor();
  const lines: string[] = [
    rule,
    `  ${clipToWidth(`PARAMETER SWEEP ${g.emDash} ${sweep.packId}`, Math.max(1, width - 2))}`,
    rule,
  ];
  const push = (text: string) => {
    lines.push(...wrapToWidth(`  ${text}`, width));
  };
  push(`Policy: ${sweep.policy}  Cells: ${sweep.cells.length}`);
  for (let i = 0; i < sweep.cells.length; i++) {
    const cell = sweep.cells[i];
    const overrideText = Object.entries(cell.overrides)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(', ');
    const agg = cell.report.aggregate;
    push(
      `[${i + 1}] ${overrideText} ${g.midDot} surv ${fmtPct(agg.survivalRate)} ${g.midDot} def ${fmtPct(agg.defeatRate)} ${g.midDot} rounds ${fmtNum(agg.meanRounds)} ${g.midDot} kills ${fmtNum(agg.meanKills)}`,
    );
  }
  lines.push(rule);
  return lines;
}

function formatAnalysisHuman(analysis: SimulationBalanceAnalysis, ok: boolean, width: number): string[] {
  const rule = frameRule({ width });
  const g = glyphsFor();
  const statusMark = ok ? g.okMark : g.errorMark;
  const lines: string[] = [
    rule,
    `  ${clipToWidth(`BALANCE ANALYSIS ${g.emDash} ${analysis.packId}`, Math.max(1, width - 2))}`,
    rule,
  ];
  const push = (text: string) => {
    lines.push(...wrapToWidth(`  ${text}`, width));
  };
  push(`Verdict: ${statusMark} ${ok ? 'PASS' : 'FAIL'}  Policy: ${analysis.policy}`);
  const agg = analysis.aggregate;
  push(`Survival: ${fmtPct(agg.survivalRate)}  Defeat: ${fmtPct(agg.defeatRate)}  Zones: ${agg.uniqueZonesVisited}`);
  if (analysis.findings.length === 0) {
    push('Findings: none');
  } else {
    push(`Findings (${analysis.findings.length}):`);
    for (const f of analysis.findings) {
      const mark = f.severity === 'fail' ? g.errorMark : f.severity === 'warn' ? g.warningMark : g.bullet;
      push(`${mark} [${f.severity.toUpperCase()}] ${f.code} (${f.metric}=${fmtNum(f.observed)}): ${f.message}`);
    }
  }
  lines.push(rule);
  return lines;
}

function formatComparisonHuman(
  comparison: SimulationComparisonReport,
  customRegressions: string[],
  regressed: boolean,
  width: number,
): string[] {
  const rule = frameRule({ width });
  const g = glyphsFor();
  const mark = regressed ? g.errorMark : g.okMark;
  const lines: string[] = [
    rule,
    `  ${clipToWidth(`SIMULATION COMPARE ${g.emDash} ${comparison.baselinePackId} ${g.arrow} ${comparison.candidatePackId}`, Math.max(1, width - 2))}`,
    rule,
  ];
  const push = (text: string) => {
    lines.push(...wrapToWidth(`  ${text}`, width));
  };
  push(`Verdict: ${mark} ${regressed ? 'regressed' : comparison.verdict}`);
  for (const d of comparison.deltas) {
    push(`${d.metric}: ${fmtNum(d.baseline)} ${g.arrow} ${fmtNum(d.candidate)} (${fmtSigned(d.delta)})`);
  }
  const allRegressions = [...comparison.regressions, ...customRegressions];
  if (allRegressions.length > 0) {
    push(`Regressions (${allRegressions.length}):`);
    for (const r of allRegressions) push(`${g.errorMark} ${r}`);
  }
  if (comparison.warnings.length > 0) {
    push(`Warnings (${comparison.warnings.length}):`);
    for (const w of comparison.warnings) push(`${g.warningMark} ${w}`);
  }
  lines.push(rule);
  return lines;
}

// ---------------------------------------------------------------------------
// 1. `ai-rpg-engine simulate`
// ---------------------------------------------------------------------------

const SIMULATE_VALUE_FLAGS = new Set([
  '--seeds',
  '--runs',
  '--seed-start',
  '--base-seed',
  '--rounds',
  '--policy',
  '--sweep',
  '--host',
  '--manifest',
  '--start',
  '--unresolved-ai-profile',
  '--out',
]);

const SIMULATE_BOOLEAN_FLAGS = new Set(['--json', '--ascii', '--plain', '--help', '-h']);
const SIMULATE_REPEATABLE_FLAGS = new Set(['--sweep']);

function printSimulateHelp(log: (msg: string) => void): void {
  log('Usage: ai-rpg-engine simulate <pack-id|module-path|pack.json> [options]');
  log('');
  log('Run a deterministic batch simulation (or parameter sweep) over a bundled starter,');
  log('external built JS/ESM module, or raw .json ContentPack file.');
  log('');
  log('Options:');
  log('  --seeds <csv>                  comma-separated seeds (0..2147483647), e.g. 1,2,3');
  log('  --runs <n>                     number of runs starting at --seed-start (default 1)');
  log('  --seed-start <n>               starting seed when using --runs (alias: --base-seed)');
  log('  --rounds <n>                   maximum rounds per run (default 20)');
  log('  --policy <id>                  idle | defend | aggressive | explore (default explore)');
  log('  --sweep <key=v1,v2,...>        repeatable parameter sweep axis');
  log('  --host <pack-id>               host starter ruleset for .json ContentPack targets');
  log('  --manifest <manifest.json>     gate manifest for .json ContentPack targets');
  log('  --start <zone-id>              starting zone for .json ContentPack targets');
  log('  --unresolved-ai-profile fail|warn  AI profile policy for .json ContentPack (default fail)');
  log('  --out <path>                   atomically write JSON report to <path>');
  log('  --json                         print machine-readable JSON report to stdout');
  log('  --ascii, --plain               emit 7-bit ASCII glyphs');
  log('  --help, -h                     show this help');
}

export async function runSimulate(args: string[], deps: SimulateDeps = defaultDeps): Promise<number> {
  const scan = scanArgs(args, SIMULATE_VALUE_FLAGS, SIMULATE_BOOLEAN_FLAGS, SIMULATE_REPEATABLE_FLAGS);
  const forceAscii =
    hasBoolean(args, scan.valueSlots, '--ascii') || hasBoolean(args, scan.valueSlots, '--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const jsonFlag = parseJsonFlag(args, scan.valueSlots);
  const json = jsonFlag.ok && jsonFlag.json;
  const logHuman = (m: string) => deps.log(applyGlyphPunctuation(sanitizeDiagnosticText(m, 1024), glyphOpts));

  if (hasBoolean(args, scan.valueSlots, '--help') || hasBoolean(args, scan.valueSlots, '-h')) {
    printSimulateHelp(logHuman);
    return 0;
  }

  if (!jsonFlag.ok) {
    return emitError(
      false,
      deps,
      glyphOpts,
      'SIMULATE_UNKNOWN_FLAG',
      `Unknown flag "${jsonFlag.token}".`,
      '--json is a boolean flag and does not take a value.',
    );
  }
  if (scan.unknownFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_UNKNOWN_FLAG',
      `Unknown flag "${scan.unknownFlag}".`,
      'Run `ai-rpg-engine simulate --help` to see supported options.',
    );
  }
  if (scan.duplicateFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_DUPLICATE_FLAG',
      `Duplicate flag "${scan.duplicateFlag}".`,
      `Pass ${scan.duplicateFlag} at most once (only --sweep is repeatable).`,
    );
  }
  if (scan.missingValueFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_MISSING_VALUE',
      `Flag "${scan.missingValueFlag}" requires a value.`,
      'Run `ai-rpg-engine simulate --help` for examples.',
    );
  }

  if (scan.positionals.length === 0) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_TARGET_MISSING',
      'Missing <pack-id|module-path|pack.json>.',
      `Pass a starter id (${allPacks.map((p) => p.meta.id).slice(0, 4).join(', ')}, ...), a built module path, or a .json ContentPack.`,
    );
  }
  if (scan.positionals.length > 1) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_UNEXPECTED_ARG',
      `Unexpected extra argument "${scan.positionals[1]}".`,
      'simulate accepts exactly one target.',
    );
  }

  const common = parseCommonSimFlags(scan.valuesByFlag, 'SIMULATE');
  if (!common.ok) {
    return emitError(json, deps, glyphOpts, common.code, common.message, common.hint);
  }

  const sweepSpecs = scan.valuesByFlag.get('--sweep') ?? [];
  const axes: ParameterSweepAxis[] = [];
  for (const spec of sweepSpecs) {
    const parsed = parseSweepSpec(spec);
    if (!parsed) {
      return emitError(
        json,
        deps,
        glyphOpts,
        'SIMULATE_INVALID_SWEEP',
        `Invalid --sweep specification "${spec}".`,
        'Use --sweep <key=v1,v2,...> with a valid key and comma-separated values.',
      );
    }
    axes.push(parsed);
  }

  const outPath = scan.valuesByFlag.get('--out')?.[0];
  const resolved = await resolveSimulationTarget(scan.positionals[0], common.opts, 'SIMULATE');
  if (!resolved.ok) {
    return emitError(json, deps, glyphOpts, resolved.code, resolved.message, resolved.hint, resolved.details);
  }

  let report: SimulationBatchReport | ParameterSweepReport;
  try {
    report = axes.length > 0
      ? runParameterSweep({ ...resolved.input, axes })
      : runSimulationBatch(resolved.input);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return emitError(
      json,
      deps,
      glyphOpts,
      'SIMULATE_EXECUTION_FAILED',
      `Simulation failed: ${reason}`,
      'Check pack validity, seeds, and parameters.',
    );
  }

  if (outPath !== undefined) {
    try {
      writeFileAtomicSync(outPath, JSON.stringify(report, null, 2) + '\n');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return emitError(
        json,
        deps,
        glyphOpts,
        'SIMULATE_OUT_FAILED',
        `Could not write report to "${outPath}": ${reason}`,
        'Check directory permissions and disk space.',
      );
    }
  }

  if (json) {
    deps.log(JSON.stringify(report));
    return 0;
  }

  const ascii = forceAscii || detectAsciiOnly();
  const width = resolveRenderWidth();
  withGlyphs(ascii, () => {
    const lines = 'cells' in report
      ? formatSweepHuman(report, width)
      : formatSimulationHuman(report, width);
    for (const line of lines) logHuman(line);
    if (outPath !== undefined) {
      logHuman(`  Wrote report to ${path.resolve(outPath)}`);
    }
  });
  return 0;
}

// ---------------------------------------------------------------------------
// 2. `ai-rpg-engine analyze`
// ---------------------------------------------------------------------------

const ANALYZE_VALUE_FLAGS = new Set([
  '--seeds',
  '--runs',
  '--seed-start',
  '--base-seed',
  '--rounds',
  '--policy',
  '--host',
  '--manifest',
  '--start',
  '--unresolved-ai-profile',
  '--min-survival',
  '--max-defeat',
  '--min-zones',
  '--max-stall',
  '--threshold',
]);

const ANALYZE_BOOLEAN_FLAGS = new Set([
  '--fail-on-warning',
  '--json',
  '--ascii',
  '--plain',
  '--help',
  '-h',
]);
const ANALYZE_REPEATABLE_FLAGS = new Set(['--threshold']);

function printAnalyzeHelp(log: (msg: string) => void): void {
  log('Usage: ai-rpg-engine analyze <report.json|pack-id|module-path|pack.json> [options]');
  log('');
  log('Compute balance diagnostics over a saved `simulate --json` report or directly');
  log('simulate a pack target. Exits 1 when balance gates fail, 0 when clean.');
  log('');
  log('Options:');
  log('  --min-survival <0..1>          minimum survival rate threshold');
  log('  --max-defeat <0..1>            maximum defeat rate threshold');
  log('  --min-zones <n>                minimum unique zones visited');
  log('  --max-stall <0..1>             maximum stall rate threshold');
  log('  --threshold <metric=value>     repeatable threshold (minSurvivalRate, maxDefeatRate, ...)');
  log('  --fail-on-warning              exit 1 on warning-severity findings as well as failures');
  log('  --seeds / --runs / --rounds / --policy  simulation controls when target is a pack');
  log('  --host / --manifest / --start / --unresolved-ai-profile  .json ContentPack options');
  log('  --json                         print machine-readable JSON analysis to stdout');
  log('  --ascii, --plain               emit 7-bit ASCII glyphs');
  log('  --help, -h                     show this help');
}

function applyAnalyzeThresholdSpec(
  spec: string,
  thresholds: BalanceThresholds,
): { ok: true } | { ok: false; message: string } {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return { ok: false, message: `Invalid --threshold "${spec}" (expected metric=value).` };
  const key = spec.slice(0, eqIdx).trim();
  const rawVal = spec.slice(eqIdx + 1).trim();
  switch (key) {
    case 'minSurvivalRate':
    case 'min-survival': {
      const v = parseRate(rawVal);
      if (v === null) return { ok: false, message: `Threshold ${key} must be in 0..1, got "${rawVal}".` };
      thresholds.minSurvivalRate = v;
      return { ok: true };
    }
    case 'maxDefeatRate':
    case 'max-defeat': {
      const v = parseRate(rawVal);
      if (v === null) return { ok: false, message: `Threshold ${key} must be in 0..1, got "${rawVal}".` };
      thresholds.maxDefeatRate = v;
      return { ok: true };
    }
    case 'minUniqueZonesVisited':
    case 'min-zones': {
      const v = parseWholeInt(rawVal, 0, 10_000);
      if (v === null) return { ok: false, message: `Threshold ${key} must be a non-negative integer, got "${rawVal}".` };
      thresholds.minUniqueZonesVisited = v;
      return { ok: true };
    }
    case 'maxStallRate':
    case 'max-stall': {
      const v = parseRate(rawVal);
      if (v === null) return { ok: false, message: `Threshold ${key} must be in 0..1, got "${rawVal}".` };
      thresholds.maxStallRate = v;
      return { ok: true };
    }
    default:
      return {
        ok: false,
        message: `Unknown analyze threshold metric "${key}". Expected minSurvivalRate, maxDefeatRate, minUniqueZonesVisited, or maxStallRate.`,
      };
  }
}

export async function runAnalyze(args: string[], deps: SimulateDeps = defaultDeps): Promise<number> {
  const scan = scanArgs(args, ANALYZE_VALUE_FLAGS, ANALYZE_BOOLEAN_FLAGS, ANALYZE_REPEATABLE_FLAGS);
  const forceAscii =
    hasBoolean(args, scan.valueSlots, '--ascii') || hasBoolean(args, scan.valueSlots, '--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const jsonFlag = parseJsonFlag(args, scan.valueSlots);
  const json = jsonFlag.ok && jsonFlag.json;
  const logHuman = (m: string) => deps.log(applyGlyphPunctuation(sanitizeDiagnosticText(m, 1024), glyphOpts));

  if (hasBoolean(args, scan.valueSlots, '--help') || hasBoolean(args, scan.valueSlots, '-h')) {
    printAnalyzeHelp(logHuman);
    return 0;
  }

  if (!jsonFlag.ok) {
    return emitError(
      false,
      deps,
      glyphOpts,
      'ANALYZE_UNKNOWN_FLAG',
      `Unknown flag "${jsonFlag.token}".`,
      '--json is a boolean flag and does not take a value.',
    );
  }
  if (scan.unknownFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'ANALYZE_UNKNOWN_FLAG',
      `Unknown flag "${scan.unknownFlag}".`,
      'Run `ai-rpg-engine analyze --help` to see supported options.',
    );
  }
  if (scan.duplicateFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'ANALYZE_DUPLICATE_FLAG',
      `Duplicate flag "${scan.duplicateFlag}".`,
      `Pass ${scan.duplicateFlag} at most once.`,
    );
  }
  if (scan.missingValueFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'ANALYZE_MISSING_VALUE',
      `Flag "${scan.missingValueFlag}" requires a value.`,
      'Run `ai-rpg-engine analyze --help` for examples.',
    );
  }
  if (scan.positionals.length === 0) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'ANALYZE_TARGET_MISSING',
      'Missing <report.json|pack-id|module-path|pack.json>.',
      'Pass a saved simulation report JSON or a pack target.',
    );
  }
  if (scan.positionals.length > 1) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'ANALYZE_UNEXPECTED_ARG',
      `Unexpected extra argument "${scan.positionals[1]}".`,
      'analyze accepts exactly one target.',
    );
  }

  const common = parseCommonSimFlags(scan.valuesByFlag, 'ANALYZE');
  if (!common.ok) {
    return emitError(json, deps, glyphOpts, common.code, common.message, common.hint);
  }

  const thresholds: BalanceThresholds = {};
  const minSurvRaw = scan.valuesByFlag.get('--min-survival')?.[0];
  if (minSurvRaw !== undefined) {
    const v = parseRate(minSurvRaw);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_THRESHOLD', `--min-survival must be in 0..1, got "${minSurvRaw}".`, 'Example: --min-survival 0.5.');
    }
    thresholds.minSurvivalRate = v;
  }
  const maxDefRaw = scan.valuesByFlag.get('--max-defeat')?.[0];
  if (maxDefRaw !== undefined) {
    const v = parseRate(maxDefRaw);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_THRESHOLD', `--max-defeat must be in 0..1, got "${maxDefRaw}".`, 'Example: --max-defeat 0.5.');
    }
    thresholds.maxDefeatRate = v;
  }
  const minZonesRaw = scan.valuesByFlag.get('--min-zones')?.[0];
  if (minZonesRaw !== undefined) {
    const v = parseWholeInt(minZonesRaw, 0, 10_000);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_THRESHOLD', `--min-zones must be a non-negative integer, got "${minZonesRaw}".`, 'Example: --min-zones 2.');
    }
    thresholds.minUniqueZonesVisited = v;
  }
  const maxStallRaw = scan.valuesByFlag.get('--max-stall')?.[0];
  if (maxStallRaw !== undefined) {
    const v = parseRate(maxStallRaw);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_THRESHOLD', `--max-stall must be in 0..1, got "${maxStallRaw}".`, 'Example: --max-stall 0.5.');
    }
    thresholds.maxStallRate = v;
  }
  for (const spec of scan.valuesByFlag.get('--threshold') ?? []) {
    const applied = applyAnalyzeThresholdSpec(spec, thresholds);
    if (!applied.ok) {
      return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_THRESHOLD', applied.message, 'Example: --threshold minSurvivalRate=0.5.');
    }
  }

  const target = scan.positionals[0];
  let report: SimulationBatchReport;
  const probe = probeSavedSimulationReport(target);
  if (probe.kind === 'invalid') {
    return emitError(json, deps, glyphOpts, 'ANALYZE_INVALID_REPORT', probe.message, probe.hint);
  }
  if (probe.kind === 'valid') {
    report = probe.report;
  } else {
    const resolved = await resolveSimulationTarget(target, common.opts, 'ANALYZE');
    if (!resolved.ok) {
      return emitError(json, deps, glyphOpts, resolved.code, resolved.message, resolved.hint, resolved.details);
    }
    try {
      report = runSimulationBatch(resolved.input);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return emitError(json, deps, glyphOpts, 'ANALYZE_EXECUTION_FAILED', `Simulation failed: ${reason}`, 'Verify pack target and flags.');
    }
  }

  const analysis = analyzeSimulationBalance(report, thresholds);
  const failOnWarning = hasBoolean(args, scan.valueSlots, '--fail-on-warning');
  const hasFail = !analysis.ok || analysis.findings.some((f) => f.severity === 'fail');
  const hasWarnTrip = failOnWarning && analysis.findings.some((f) => f.severity === 'warn');
  const passed = !(hasFail || hasWarnTrip);

  if (json) {
    deps.log(JSON.stringify({ ...analysis, ok: passed }));
    return passed ? 0 : 1;
  }

  const ascii = forceAscii || detectAsciiOnly();
  const width = resolveRenderWidth();
  withGlyphs(ascii, () => {
    for (const line of formatAnalysisHuman(analysis, passed, width)) logHuman(line);
  });
  return passed ? 0 : 1;
}

// ---------------------------------------------------------------------------
// 3. `ai-rpg-engine compare`
// ---------------------------------------------------------------------------

const COMPARE_VALUE_FLAGS = new Set([
  '--seeds',
  '--runs',
  '--seed-start',
  '--base-seed',
  '--rounds',
  '--policy',
  '--host',
  '--manifest',
  '--start',
  '--unresolved-ai-profile',
  '--max-survival-drop',
  '--max-defeat-increase',
  '--threshold',
]);

const COMPARE_BOOLEAN_FLAGS = new Set([
  '--fail-on-regression',
  '--fail-on-warning',
  '--json',
  '--ascii',
  '--plain',
  '--help',
  '-h',
]);
const COMPARE_REPEATABLE_FLAGS = new Set(['--threshold']);

function printCompareHelp(log: (msg: string) => void): void {
  log('Usage: ai-rpg-engine compare <baseline> <candidate> [options]');
  log('');
  log('Compare baseline vs. candidate simulation reports (or run live batch simulations');
  log('against pack targets) and gate on deterministic regression thresholds.');
  log('Exits 1 on regressions or tripped gates, 0 when clean.');
  log('');
  log('Options:');
  log('  --max-survival-drop <0..1>     maximum allowed survivalRate drop (default 0.25)');
  log('  --max-defeat-increase <0..1>   maximum allowed defeatRate increase (default 0.25)');
  log('  --threshold <metric=delta>     repeatable signed delta bound (e.g. maxSurvivalDrop=0.1)');
  log('  --fail-on-regression           exit 1 when regressed (default behavior; fail-closed)');
  log('  --fail-on-warning              exit 1 on comparison warnings as well as regressions');
  log('  --seeds / --runs / --rounds / --policy  simulation controls when targets are packs');
  log('  --host / --manifest / --start / --unresolved-ai-profile  .json ContentPack options');
  log('  --json                         print machine-readable JSON diff to stdout');
  log('  --ascii, --plain               emit 7-bit ASCII glyphs');
  log('  --help, -h                     show this help');
}

type CustomDeltaBound = {
  metric: AggregateMetricKey;
  bound: number;
};

function parseCompareThresholdSpec(
  spec: string,
  compareOpts: CompareSimulationOptions,
  customBounds: CustomDeltaBound[],
): { ok: true } | { ok: false; message: string } {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return { ok: false, message: `Invalid --threshold "${spec}" (expected metric=delta).` };
  const key = spec.slice(0, eqIdx).trim();
  const rawVal = spec.slice(eqIdx + 1).trim();

  if (key === 'maxSurvivalDrop' || key === 'max-survival-drop') {
    const v = parseRate(rawVal);
    if (v === null) return { ok: false, message: `Threshold ${key} must be in 0..1, got "${rawVal}".` };
    compareOpts.maxSurvivalDrop = v;
    return { ok: true };
  }
  if (key === 'maxDefeatIncrease' || key === 'max-defeat-increase') {
    const v = parseRate(rawVal);
    if (v === null) return { ok: false, message: `Threshold ${key} must be in 0..1, got "${rawVal}".` };
    compareOpts.maxDefeatIncrease = v;
    return { ok: true };
  }
  if ((AGGREGATE_METRICS as readonly string[]).includes(key)) {
    const v = parseFiniteNumber(rawVal);
    if (v === null) return { ok: false, message: `Threshold ${key} must be a finite number, got "${rawVal}".` };
    customBounds.push({ metric: key as AggregateMetricKey, bound: v });
    return { ok: true };
  }
  return {
    ok: false,
    message: `Unknown compare threshold metric "${key}". Expected maxSurvivalDrop, maxDefeatIncrease, or an aggregate metric name.`,
  };
}

async function loadOrRunReport(
  target: string,
  common: CommonSimOptions,
): Promise<{ ok: true; report: SimulationBatchReport } | { ok: false; code: string; message: string; hint: string; details?: string[] }> {
  const probe = probeSavedSimulationReport(target);
  if (probe.kind === 'invalid') {
    return { ok: false, code: 'COMPARE_INVALID_REPORT', message: probe.message, hint: probe.hint };
  }
  if (probe.kind === 'valid') {
    return { ok: true, report: probe.report };
  }
  const resolved = await resolveSimulationTarget(target, common, 'COMPARE');
  if (!resolved.ok) return resolved;
  try {
    return { ok: true, report: runSimulationBatch(resolved.input) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'COMPARE_EXECUTION_FAILED',
      message: `Simulation failed for "${target}": ${reason}`,
      hint: 'Verify pack target and simulation flags.',
    };
  }
}

export async function runCompare(args: string[], deps: SimulateDeps = defaultDeps): Promise<number> {
  const scan = scanArgs(args, COMPARE_VALUE_FLAGS, COMPARE_BOOLEAN_FLAGS, COMPARE_REPEATABLE_FLAGS);
  const forceAscii =
    hasBoolean(args, scan.valueSlots, '--ascii') || hasBoolean(args, scan.valueSlots, '--plain');
  const glyphOpts = forceAscii ? { ascii: true } : undefined;
  const jsonFlag = parseJsonFlag(args, scan.valueSlots);
  const json = jsonFlag.ok && jsonFlag.json;
  const logHuman = (m: string) => deps.log(applyGlyphPunctuation(sanitizeDiagnosticText(m, 1024), glyphOpts));

  if (hasBoolean(args, scan.valueSlots, '--help') || hasBoolean(args, scan.valueSlots, '-h')) {
    printCompareHelp(logHuman);
    return 0;
  }

  if (!jsonFlag.ok) {
    return emitError(
      false,
      deps,
      glyphOpts,
      'COMPARE_UNKNOWN_FLAG',
      `Unknown flag "${jsonFlag.token}".`,
      '--json is a boolean flag and does not take a value.',
    );
  }
  if (scan.unknownFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'COMPARE_UNKNOWN_FLAG',
      `Unknown flag "${scan.unknownFlag}".`,
      'Run `ai-rpg-engine compare --help` to see supported options.',
    );
  }
  if (scan.duplicateFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'COMPARE_DUPLICATE_FLAG',
      `Duplicate flag "${scan.duplicateFlag}".`,
      `Pass ${scan.duplicateFlag} at most once.`,
    );
  }
  if (scan.missingValueFlag !== undefined) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'COMPARE_MISSING_VALUE',
      `Flag "${scan.missingValueFlag}" requires a value.`,
      'Run `ai-rpg-engine compare --help` for examples.',
    );
  }
  if (scan.positionals.length < 2) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'COMPARE_TARGETS_MISSING',
      'compare requires two targets: <baseline> <candidate>.',
      'Example: ai-rpg-engine compare baseline.json candidate.json',
    );
  }
  if (scan.positionals.length > 2) {
    return emitError(
      json,
      deps,
      glyphOpts,
      'COMPARE_UNEXPECTED_ARG',
      `Unexpected extra argument "${scan.positionals[2]}".`,
      'compare accepts exactly two targets: <baseline> <candidate>.',
    );
  }

  const common = parseCommonSimFlags(scan.valuesByFlag, 'COMPARE');
  if (!common.ok) {
    return emitError(json, deps, glyphOpts, common.code, common.message, common.hint);
  }

  const compareOpts: CompareSimulationOptions = {};
  const maxDropRaw = scan.valuesByFlag.get('--max-survival-drop')?.[0];
  if (maxDropRaw !== undefined) {
    const v = parseRate(maxDropRaw);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'COMPARE_INVALID_THRESHOLD', `--max-survival-drop must be in 0..1, got "${maxDropRaw}".`, 'Example: --max-survival-drop 0.1.');
    }
    compareOpts.maxSurvivalDrop = v;
  }
  const maxIncRaw = scan.valuesByFlag.get('--max-defeat-increase')?.[0];
  if (maxIncRaw !== undefined) {
    const v = parseRate(maxIncRaw);
    if (v === null) {
      return emitError(json, deps, glyphOpts, 'COMPARE_INVALID_THRESHOLD', `--max-defeat-increase must be in 0..1, got "${maxIncRaw}".`, 'Example: --max-defeat-increase 0.1.');
    }
    compareOpts.maxDefeatIncrease = v;
  }

  const customBounds: CustomDeltaBound[] = [];
  for (const spec of scan.valuesByFlag.get('--threshold') ?? []) {
    const parsed = parseCompareThresholdSpec(spec, compareOpts, customBounds);
    if (!parsed.ok) {
      return emitError(json, deps, glyphOpts, 'COMPARE_INVALID_THRESHOLD', parsed.message, 'Example: --threshold maxSurvivalDrop=0.1.');
    }
  }

  const baselineRes = await loadOrRunReport(scan.positionals[0], common.opts);
  if (!baselineRes.ok) {
    return emitError(json, deps, glyphOpts, baselineRes.code, baselineRes.message, baselineRes.hint, baselineRes.details);
  }
  const candidateRes = await loadOrRunReport(scan.positionals[1], common.opts);
  if (!candidateRes.ok) {
    return emitError(json, deps, glyphOpts, candidateRes.code, candidateRes.message, candidateRes.hint, candidateRes.details);
  }

  const comparison = compareSimulations(baselineRes.report, candidateRes.report, compareOpts);
  const customRegressions: string[] = [];
  for (const { metric, bound } of customBounds) {
    const entry = comparison.deltas.find((d) => d.metric === metric);
    if (!entry) continue;
    if (bound < 0 && entry.delta < bound) {
      customRegressions.push(`${metric} delta ${fmtSigned(entry.delta)} breached minimum ${fmtSigned(bound)}`);
    } else if (bound > 0 && entry.delta > bound) {
      customRegressions.push(`${metric} delta ${fmtSigned(entry.delta)} exceeded maximum ${fmtSigned(bound)}`);
    } else if (bound === 0 && entry.delta !== 0) {
      customRegressions.push(`${metric} delta ${fmtSigned(entry.delta)} changed (bound 0)`);
    }
  }

  const failOnWarning = hasBoolean(args, scan.valueSlots, '--fail-on-warning');
  const regressed =
    comparison.regressed
    || customRegressions.length > 0
    || (failOnWarning && comparison.warnings.length > 0);

  if (json) {
    deps.log(
      JSON.stringify({
        ...comparison,
        regressed,
        verdict: regressed ? 'regressed' : comparison.verdict,
        regressions: [...comparison.regressions, ...customRegressions],
      }),
    );
    return regressed ? 1 : 0;
  }

  const ascii = forceAscii || detectAsciiOnly();
  const width = resolveRenderWidth();
  withGlyphs(ascii, () => {
    for (const line of formatComparisonHuman(comparison, customRegressions, regressed, width)) {
      logHuman(line);
    }
  });
  return regressed ? 1 : 0;
}
