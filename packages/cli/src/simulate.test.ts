// simulate.test.ts — Pillar 5 (`simulate`, `analyze`, `compare`) & Pillar 1 (`content-boot`, `run <pack.json>`) CLI tests.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SimulationBatchReport } from '@ai-rpg-engine/modules/simulation';
import { runSimulate } from './simulate.js';
import { runAnalyze } from './analyze.js';
import { runCompare } from './compare.js';
import { bootJsonContentPackFile } from './content-boot.js';
import { parseRunArgs } from './bin.js';
import { ENGINE_VERSION } from './engine-version.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    deps: {
      log: (m: string) => out.push(m),
      error: (m: string) => err.push(m),
    },
    out,
    err,
    outText: () => out.join('\n'),
    errText: () => err.join('\n'),
  };
}

function makeReport(overrides: Omit<Partial<SimulationBatchReport>, 'aggregate'> & {
  aggregate?: Partial<SimulationBatchReport['aggregate']>;
} = {}): SimulationBatchReport {
  const base: SimulationBatchReport = {
    schemaVersion: '1.0.0',
    provenance: 'simulation',
    packId: 'test-pack',
    policy: 'explore',
    seedCount: 2,
    seeds: [1, 2],
    maxRounds: 10,
    runs: [
      {
        seed: 1,
        policy: 'explore',
        roundsExecuted: 10,
        outcome: 'survived',
        playerId: 'player',
        startZoneId: 'start',
        finalZoneId: 'hall',
        visitedZones: ['start', 'hall'],
        finalHp: 18,
        maxHp: 20,
        kills: 1,
        damageDealt: 12,
        damageTaken: 2,
        encountersTriggered: 1,
        rumorsSpread: 0,
        questsCompleted: 0,
        pressuresSpawned: 0,
        districtTransitions: 0,
        eventCounts: { 'world.zone.entered': 2 },
        finalStateHash: '0123456789abcdef0123456789abcdef',
      },
      {
        seed: 2,
        policy: 'explore',
        roundsExecuted: 10,
        outcome: 'survived',
        playerId: 'player',
        startZoneId: 'start',
        finalZoneId: 'hall',
        visitedZones: ['start', 'hall'],
        finalHp: 16,
        maxHp: 20,
        kills: 1,
        damageDealt: 10,
        damageTaken: 4,
        encountersTriggered: 1,
        rumorsSpread: 0,
        questsCompleted: 0,
        pressuresSpawned: 0,
        districtTransitions: 0,
        eventCounts: { 'world.zone.entered': 2 },
        finalStateHash: 'fedcba9876543210fedcba9876543210',
      },
    ],
    aggregate: {
      survivalRate: 1.0,
      defeatRate: 0.0,
      completionRate: 0.0,
      meanRounds: 10,
      meanFinalHpRatio: 0.85,
      meanKills: 1,
      meanDamageDealt: 11,
      meanDamageTaken: 3,
      uniqueZonesVisited: 2,
      totalEventsEmitted: 4,
    },
  };
  return {
    ...base,
    ...overrides,
    aggregate: {
      ...base.aggregate,
      ...(overrides.aggregate ?? {}),
    },
  };
}

const MINIMAL_PLAYABLE_PACK = {
  schemaVersion: '1.0.0',
  meta: { id: 'sim-json-pack', name: 'Sim JSON Pack', tagline: 'Test pack' },
  entities: [
    {
      id: 'hero',
      type: 'player',
      name: 'Hero',
      tags: ['player'],
      stats: { vigor: 5, instinct: 5, will: 5 },
      resources: { hp: 20, maxHp: 20, stamina: 10, maxStamina: 10 },
    },
  ],
  zones: [
    { id: 'square', name: 'Square', tags: ['safe'], neighbors: ['alley'] },
    { id: 'alley', name: 'Alley', tags: ['dark'], neighbors: ['square'] },
  ],
  placements: [{ entityId: 'hero', zoneId: 'square' }],
};

describe('CLI simulate subcommand (F-a7472011)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-simulate-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('--help prints usage and exits 0', async () => {
    const cap = capture();
    const code = await runSimulate(['--help'], cap.deps);
    expect(code).toBe(0);
    expect(cap.outText()).toContain('Usage: ai-rpg-engine simulate');
    expect(cap.outText()).toContain('--sweep');
  });

  it('runs a deterministic batch simulation against a bundled starter with --json and --out', async () => {
    const outFile = path.join(tmpDir, 'out', 'sim.json');
    const cap1 = capture();
    const code1 = await runSimulate(
      ['chapel-threshold', '--seeds', '1,2', '--rounds', '4', '--policy', 'explore', '--json', '--out', outFile],
      cap1.deps,
    );
    expect(code1, cap1.errText()).toBe(0);

    const report1 = JSON.parse(cap1.outText()) as SimulationBatchReport;
    expect(report1.schemaVersion).toBe('1.0.0');
    expect(report1.provenance).toBe('simulation');
    expect(report1.packId).toBe('chapel-threshold');
    expect(report1.seeds).toEqual([1, 2]);
    expect(report1.runs).toHaveLength(2);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(outFile, 'utf-8'))).toEqual(report1);

    // Determinism check: identical inputs produce byte-identical JSON output.
    const cap2 = capture();
    const code2 = await runSimulate(
      ['chapel-threshold', '--seeds=1,2', '--rounds=4', '--policy=explore', '--json'],
      cap2.deps,
    );
    expect(code2).toBe(0);
    expect(cap2.outText()).toBe(cap1.outText());
  });

  it('supports --runs + --seed-start, --sweep parameter sweeps, and --ascii human formatting', async () => {
    const cap = capture();
    const code = await runSimulate(
      ['chapel-threshold', '--runs', '2', '--seed-start', '10', '--rounds', '3', '--sweep', 'difficulty=1,2', '--ascii'],
      cap.deps,
    );
    expect(code, cap.errText()).toBe(0);
    const text = cap.outText();
    expect(text).toContain('PARAMETER SWEEP');
    expect(text).toContain('difficulty=1');
    expect(text).toContain('difficulty=2');
    for (const ch of text) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
  });

  it('boots and simulates a raw .json ContentPack file via bootContentPack', async () => {
    const packFile = path.join(tmpDir, 'pack.json');
    const manFile = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(packFile, JSON.stringify(MINIMAL_PLAYABLE_PACK), 'utf-8');
    fs.writeFileSync(manFile, JSON.stringify({ engineVersion: `>=${ENGINE_VERSION}` }), 'utf-8');

    const cap = capture();
    const code = await runSimulate(
      [packFile, '--manifest', manFile, '--start', 'square', '--seeds', '1', '--rounds', '3', '--policy', 'explore', '--json'],
      cap.deps,
    );
    expect(code, cap.errText()).toBe(0);
    const report = JSON.parse(cap.outText()) as SimulationBatchReport;
    expect(report.packId).toBe('sim-json-pack');
    expect(report.runs).toHaveLength(1);
  });

  it('boots and simulates a manifest-less raw .json ContentPack without hitting HOST_ENGINE_VERSION skew (F-978ed738)', async () => {
    const packFile = path.join(tmpDir, 'no-manifest-pack.json');
    fs.writeFileSync(packFile, JSON.stringify(MINIMAL_PLAYABLE_PACK), 'utf-8');

    const cap = capture();
    const code = await runSimulate(
      [packFile, '--seeds', '1', '--rounds', '3', '--json'],
      cap.deps,
    );
    expect(code, cap.errText()).toBe(0);
    const report = JSON.parse(cap.outText()) as SimulationBatchReport;
    expect(report.packId).toBe('sim-json-pack');
    expect(report.runs).toHaveLength(1);
  });

  it('fails closed on invalid flags, conflicting --seeds/--runs, invalid policy, dangerous sweep keys, and missing targets', async () => {
    const cases: Array<{ args: string[]; codeMatch: string }> = [
      { args: [], codeMatch: 'SIMULATE_TARGET_MISSING' },
      { args: ['chapel-threshold', '--bogus'], codeMatch: 'SIMULATE_UNKNOWN_FLAG' },
      { args: ['chapel-threshold', '--json=false'], codeMatch: 'SIMULATE_UNKNOWN_FLAG' },
      { args: ['chapel-threshold', '--rounds', '5', '--rounds', '6'], codeMatch: 'SIMULATE_DUPLICATE_FLAG' },
      { args: ['chapel-threshold', '--seeds', '1', '--runs', '2'], codeMatch: 'SIMULATE_CONFLICTING_SEEDS' },
      { args: ['chapel-threshold', '--policy', 'berserk'], codeMatch: 'SIMULATE_INVALID_POLICY' },
      { args: ['chapel-threshold', '--sweep', '__proto__=1,2'], codeMatch: 'SIMULATE_INVALID_SWEEP' },
      { args: ['not-a-real-pack'], codeMatch: 'SIMULATE_PACK_UNKNOWN' },
    ];
    for (const { args, codeMatch } of cases) {
      const cap = capture();
      const code = await runSimulate(args, cap.deps);
      expect(code, `args=${args.join(' ')}`).toBe(1);
      expect(cap.errText()).toContain(codeMatch);
    }

    // Control characters in bad args are sanitized on stderr.
    const capCtrl = capture();
    const codeCtrl = await runSimulate(['chapel-threshold', '--policy', '\x1b[31mbad\npol'], capCtrl.deps);
    expect(codeCtrl).toBe(1);
    for (const line of capCtrl.err) {
      expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    }
  });
});

describe('CLI analyze and compare subcommands (F-05b311f6)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-analyze-compare-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('analyze reads a saved simulation JSON report and enforces thresholds fail-closed', async () => {
    const reportPath = path.join(tmpDir, 'report.json');
    fs.writeFileSync(reportPath, JSON.stringify(makeReport({ aggregate: { survivalRate: 0.4, defeatRate: 0.6 } })), 'utf-8');

    const passCap = capture();
    const passCode = await runAnalyze([reportPath, '--min-survival', '0.3', '--max-defeat', '0.7', '--json'], passCap.deps);
    expect(passCode, passCap.errText()).toBe(0);
    expect(JSON.parse(passCap.outText()).ok).toBe(true);

    const failCap = capture();
    const failCode = await runAnalyze([reportPath, '--min-survival', '0.8', '--json'], failCap.deps);
    expect(failCode).toBe(1);
    expect(JSON.parse(failCap.outText()).ok).toBe(false);

    const asciiCap = capture();
    await runAnalyze([reportPath, '--min-survival', '0.3', '--ascii'], asciiCap.deps);
    for (const ch of asciiCap.outText()) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }
  });

  it('analyze rejects malformed simulation reports and runs directly against a bundled starter', async () => {
    const badPath = path.join(tmpDir, 'bad-report.json');
    fs.writeFileSync(badPath, JSON.stringify({ provenance: 'simulation', runs: 'not-an-array' }), 'utf-8');

    const badCap = capture();
    expect(await runAnalyze([badPath], badCap.deps)).toBe(1);
    expect(badCap.errText()).toContain('ANALYZE_INVALID_REPORT');

    const liveCap = capture();
    const liveCode = await runAnalyze(
      ['chapel-threshold', '--seeds', '1', '--rounds', '3', '--min-survival', '0', '--max-defeat', '1', '--json'],
      liveCap.deps,
    );
    expect(liveCode, liveCap.errText()).toBe(0);
    expect(JSON.parse(liveCap.outText()).packId).toBe('chapel-threshold');
  });

  it('analyze accepts a manifest-less .json ContentPack and rejects a saved --sweep JSON report with ANALYZE_INVALID_REPORT (F-978ed738)', async () => {
    const packFile = path.join(tmpDir, 'no-manifest-pack.json');
    fs.writeFileSync(packFile, JSON.stringify(MINIMAL_PLAYABLE_PACK), 'utf-8');

    const packCap = capture();
    const packCode = await runAnalyze(
      [packFile, '--seeds', '1', '--rounds', '3', '--min-survival', '0', '--max-defeat', '1', '--json'],
      packCap.deps,
    );
    expect(packCode, packCap.errText()).toBe(0);
    expect(JSON.parse(packCap.outText()).packId).toBe('sim-json-pack');

    const sweepPath = path.join(tmpDir, 'sweep.json');
    fs.writeFileSync(
      sweepPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        packId: 'chapel-threshold',
        policy: 'explore',
        cells: [{ overrides: { difficulty: 1 }, report: makeReport() }],
      }),
      'utf-8',
    );
    const sweepCap = capture();
    const sweepCode = await runAnalyze([sweepPath], sweepCap.deps);
    expect(sweepCode).toBe(1);
    expect(sweepCap.errText()).toContain('ANALYZE_INVALID_REPORT');
    expect(sweepCap.errText()).toContain('single batch report');
  });

  it('compare diffs baseline vs. candidate reports and trips fail-closed on regression or custom --threshold', async () => {
    const basePath = path.join(tmpDir, 'baseline.json');
    const goodPath = path.join(tmpDir, 'candidate-good.json');
    const badPath = path.join(tmpDir, 'candidate-bad.json');

    fs.writeFileSync(basePath, JSON.stringify(makeReport({ packId: 'base', aggregate: { survivalRate: 0.9, defeatRate: 0.1, meanKills: 2 } })), 'utf-8');
    fs.writeFileSync(goodPath, JSON.stringify(makeReport({ packId: 'cand-good', aggregate: { survivalRate: 0.9, defeatRate: 0.1, meanKills: 2 } })), 'utf-8');
    fs.writeFileSync(badPath, JSON.stringify(makeReport({ packId: 'cand-bad', aggregate: { survivalRate: 0.3, defeatRate: 0.7, meanKills: 0 } })), 'utf-8');

    const cleanCap = capture();
    const cleanCode = await runCompare([basePath, goodPath, '--json'], cleanCap.deps);
    expect(cleanCode, cleanCap.errText()).toBe(0);
    const cleanJson = JSON.parse(cleanCap.outText());
    expect(cleanJson.regressed).toBe(false);
    expect(cleanJson.verdict).toBe('unchanged');

    const regCap = capture();
    const regCode = await runCompare([basePath, badPath, '--max-survival-drop', '0.2', '--json'], regCap.deps);
    expect(regCode).toBe(1);
    const regJson = JSON.parse(regCap.outText());
    expect(regJson.regressed).toBe(true);
    expect(regJson.verdict).toBe('regressed');

    const asciiCap = capture();
    const asciiCode = await runCompare([basePath, badPath, '--ascii'], asciiCap.deps);
    expect(asciiCode).toBe(1);
    for (const ch of asciiCap.outText()) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(127);
    }

    const helpAnalyze = capture();
    expect(await runAnalyze(['--help'], helpAnalyze.deps)).toBe(0);
    const helpCompare = capture();
    expect(await runCompare(['--help'], helpCompare.deps)).toBe(0);
  });
});

describe('Pillar 1 CLI content-boot & parseRunArgs JSON ContentPack support (F-dc684fb9)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-content-boot-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseRunArgs accepts .json ContentPack via positional or --pack with --host/--manifest/--start/--unresolved-ai-profile without altering legacy shape', () => {
    expect(parseRunArgs([])).toEqual({
      ok: true,
      path: null,
      seed: null,
      packId: null,
      defaultHero: false,
      randomHero: false,
      listPacks: false,
    });

    const parsedPositional = parseRunArgs([
      './world.json',
      '--host', 'chapel-threshold',
      '--manifest', './manifest.json',
      '--start', 'square',
      '--unresolved-ai-profile', 'warn',
    ]);
    expect(parsedPositional).toEqual({
      ok: true,
      path: './world.json',
      seed: null,
      packId: null,
      defaultHero: false,
      randomHero: false,
      listPacks: false,
      hostPackId: 'chapel-threshold',
      manifestPath: './manifest.json',
      startZoneId: 'square',
      unresolvedAiProfile: 'warn',
    });

    const parsedFlag = parseRunArgs(['--pack', './world.json']);
    expect(parsedFlag).toEqual({
      ok: true,
      path: './world.json',
      seed: null,
      packId: null,
      defaultHero: false,
      randomHero: false,
      listPacks: false,
    });

    const unknownPack = parseRunArgs(['--pack', 'nonexistent-starter']);
    expect(unknownPack.ok).toBe(false);
    if (!unknownPack.ok) expect(unknownPack.code).toBe('INVALID_PACK');
  });

  it('bootJsonContentPackFile boots a valid JSON ContentPack through bootContentPack and fails closed on bad inputs', () => {
    const packFile = path.join(tmpDir, 'playable.json');
    const manFile = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(packFile, JSON.stringify(MINIMAL_PLAYABLE_PACK), 'utf-8');
    fs.writeFileSync(manFile, JSON.stringify({ engineVersion: `>=${ENGINE_VERSION}` }), 'utf-8');

    const res = bootJsonContentPackFile(packFile, {
      seed: 7,
      manifestPath: manFile,
      startZoneId: 'square',
      hostPackId: 'chapel-threshold',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.loadedPack.meta.id).toBe('sim-json-pack');
      expect(res.booted.engine.world.locationId).toBe('square');
      expect(Array.isArray(res.keyLedger)).toBe(true);
      res.booted.dispose();
    }

    const badZone = bootJsonContentPackFile(packFile, { manifestPath: manFile, startZoneId: 'no-such-zone' });
    expect(badZone.ok).toBe(false);
    if (!badZone.ok) expect(badZone.code).toBe('START_UNKNOWN_ZONE');

    const missingFile = bootJsonContentPackFile(path.join(tmpDir, 'missing.json'));
    expect(missingFile.ok).toBe(false);
    if (!missingFile.ok) expect(missingFile.code).toBe('CONTENT_INVALID');
  });

  it('bootJsonContentPackFile accepts manifest-less JSON packs while still enforcing key-allowlist and embedded manifests (F-978ed738)', () => {
    const cleanFile = path.join(tmpDir, 'clean-no-manifest.json');
    fs.writeFileSync(cleanFile, JSON.stringify(MINIMAL_PLAYABLE_PACK), 'utf-8');

    const cleanRes = bootJsonContentPackFile(cleanFile, { seed: 3 });
    expect(cleanRes.ok, cleanRes.ok ? '' : `${cleanRes.code}: ${cleanRes.gateReport ?? cleanRes.message}`).toBe(true);
    if (cleanRes.ok) {
      expect(cleanRes.loadedPack.meta.id).toBe('sim-json-pack');
      cleanRes.booted.dispose();
    }

    const unknownKeyFile = path.join(tmpDir, 'unknown-key.json');
    fs.writeFileSync(unknownKeyFile, JSON.stringify({ ...MINIMAL_PLAYABLE_PACK, bogusKey: true }), 'utf-8');
    const unknownRes = bootJsonContentPackFile(unknownKeyFile);
    expect(unknownRes.ok).toBe(false);
    if (!unknownRes.ok) {
      expect(unknownRes.code).toBe('CONTENT_REFUSED');
      expect(unknownRes.gateReport).toContain('key-allowlist');
    }

    const badManifestFile = path.join(tmpDir, 'bad-embedded-manifest.json');
    fs.writeFileSync(
      badManifestFile,
      JSON.stringify({ ...MINIMAL_PLAYABLE_PACK, manifest: { engineVersion: '>=99.0.0' } }),
      'utf-8',
    );
    const badManifestRes = bootJsonContentPackFile(badManifestFile);
    expect(badManifestRes.ok).toBe(false);
    if (!badManifestRes.ok) {
      expect(badManifestRes.code).toBe('CONTENT_REFUSED');
      expect(badManifestRes.gateReport).toContain('engine-version');
    }
  });
});
