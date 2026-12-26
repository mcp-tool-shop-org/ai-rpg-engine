import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDefaultReplayProducer,
  loadProjectPack,
  runSimulationPackBatch,
  type EngineConstructor,
  type ReplayEnvelope,
} from './replay-producer.js';
import { runExperiment } from './chat-experiments.js';
import { parseReplayData, extractMetrics } from './chat-balance-analyzer.js';
import {
  getStatusDefinition,
  registerStatusDefinitions,
  clearStatusRegistry,
} from '@ai-rpg-engine/modules';

import type { ContentPack } from '@ai-rpg-engine/content-schema';

const PLAYABLE_CONTENT_PACK: ContentPack = {
  meta: { id: 'chapel-demo', name: 'Chapel Demo' },
  zones: [
    {
      id: 'nave',
      name: 'Chapel Nave',
      tags: ['indoor', 'sacred'],
      neighbors: ['crypt'],
      light: 0.7,
    },
    {
      id: 'crypt',
      name: 'Underground Crypt',
      tags: ['underground', 'dark'],
      neighbors: ['nave'],
      light: 0.2,
    },
  ],
  entities: [
    {
      id: 'hero',
      type: 'player',
      name: 'Warden',
      tags: ['player'],
      baseStats: { vigor: 6, instinct: 5, will: 5 },
      baseResources: { hp: 25, maxHp: 25, stamina: 10 },
    },
    {
      id: 'cultist',
      type: 'enemy',
      name: 'Chapel Cultist',
      tags: ['enemy', 'hostile'],
      baseStats: { vigor: 4, instinct: 4, will: 3 },
      baseResources: { hp: 12, maxHp: 12, stamina: 6 },
      aiProfile: 'aggressive',
    },
  ],
  placements: [
    { entityId: 'hero', zoneId: 'nave' },
    { entityId: 'cultist', zoneId: 'crypt' },
  ],
  districts: [
    {
      id: 'chapel_quarter',
      name: 'Chapel Quarter',
      zoneIds: ['nave', 'crypt'],
      tags: ['sacred'],
      baseMetrics: { alertPressure: 20, rumorDensity: 15, stability: 70 },
    },
  ],
  statuses: [
    { id: 'chapel_curse', name: 'Chapel Curse', stacking: 'refresh', tags: ['debuff', 'supernatural'] },
  ],
};

describe('createDefaultReplayProducer (F-fc88ce5e)', () => {
  it('runs an injected Engine and returns parseable replay envelope with provenance (F-555e8bd1)', () => {
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: (n?: number) => unknown[];
      queryEvents: () => Array<{ tick: number; type: string }>;
    }, options: { seed?: number }) {
      this.store = { state: { globals: { seed: options.seed ?? 0 } } };
      this.advanceRound = () => [];
      this.queryEvents = () => [{ tick: 0, type: 'round.advanced' }];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    const replay = producer(7, { alertGain: 0.4 }, 5);
    const parsed = JSON.parse(replay) as ReplayEnvelope;
    expect(parsed.ticks).toHaveLength(5);
    expect(parsed.ticks[0].tick).toBe(0);
    expect(parsed.metadata.source).toBe('advance-round');
    expect(parsed.metadata.provenance).toBe('advance-round');
    expect(parsed.metadata.simulationMode).toBe('advance-round');
    expect(parsed.metadata.seed).toBe(7);
    expect(parsed.metadata.tickLimit).toBe(5);
    expect(parsed.metadata.syntheticFallback).toBe(false);
    expect(parseReplayData(replay)?.ticks).toHaveLength(5);
  });

  it('is injectable: runExperiment uses the producer it is given', () => {
    const producer = createDefaultReplayProducer({
      Engine: function Stub(this: {
        store: { state: { globals: Record<string, string | number | boolean> } };
        advanceRound: () => unknown[];
        queryEvents: () => [];
      }) {
        this.store = { state: { globals: {} } };
        this.advanceRound = () => [];
        this.queryEvents = () => [];
      } as unknown as EngineConstructor,
    });
    const summary = runExperiment({ id: 't', label: 't', runs: 3, seedStart: 1, tickLimit: 4 }, producer);
    expect(summary.completedRuns).toBe(3);
    expect(summary.failedRuns).toBe(0);
    expect(summary.runs).toHaveLength(3);
    expect(summary.provenance?.source).toBe('advance-round');
    expect(summary.provenance?.syntheticFallback).toBe(false);
  });

  it('fails closed by default when Engine construction throws (F-1cb8eec8)', () => {
    const Boom = function Boom() {
      throw new Error('no engine');
    } as unknown as EngineConstructor;
    const producer = createDefaultReplayProducer({ Engine: Boom });
    expect(() => producer(1, undefined, 3)).toThrow('no engine');
  });

  it('falls back to synthetic ticks only when allowSyntheticFallback is true and tags provenance (F-1cb8eec8, F-555e8bd1)', () => {
    const Boom = function Boom() {
      throw new Error('no engine');
    } as unknown as EngineConstructor;
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const producer = createDefaultReplayProducer({ Engine: Boom, allowSyntheticFallback: true });
      const replay = producer(1, undefined, 3);
      const parsed = JSON.parse(replay) as ReplayEnvelope;
      expect(parsed.ticks).toHaveLength(3);
      expect(parsed.metadata.source).toBe('synthetic');
      expect(parsed.metadata.provenance).toBe('synthetic');
      expect(parsed.metadata.syntheticFallback).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('synthetic fallback'));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('separates input parameterOverrides from measured output metrics in deriveTickMetrics (F-785bdba0)', () => {
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => Array<{ tick: number; type: string }>;
    }, options: { seed?: number }) {
      this.store = { state: { globals: { seed: options.seed ?? 0 } } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    // Default: alertGain is an INPUT tuning knob and must NOT leak into measured alertPressure.
    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    const parsed = JSON.parse(producer(7, { alertGain: 0.4, rumorClarity: 0.9, escalationGain: 0.8 }, 5)) as ReplayEnvelope;
    expect(parsed.ticks[0].alertPressure).toBe(0);
    expect(parsed.ticks[0].rumorSpread).toBe(0);
    expect(parsed.ticks[0].hostility).toBe(0);

    // Explicit legacy opt-in preserves fallback if requested.
    const legacyProducer = createDefaultReplayProducer({
      Engine: FakeEngine,
      legacyGlobalMetricFallback: true,
    });
    const legacyParsed = JSON.parse(legacyProducer(7, { alertGain: 0.4 }, 5)) as ReplayEnvelope;
    expect(legacyParsed.ticks[0].alertPressure).toBe(0.4);
    expect(legacyParsed.ticks[0].alertPressure).not.toBeCloseTo(0.45);
  });

  it('reads actual measured state globals when set by simulation (F-785bdba0)', () => {
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => Array<{ tick: number; type: string }>;
    }) {
      this.store = { state: { globals: { alertPressure: 0.65, factionHostility: 0.4 } } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    const parsed = JSON.parse(producer(1, undefined, 2)) as ReplayEnvelope;
    expect(parsed.ticks[0].alertPressure).toBe(0.65);
    expect(parsed.ticks[0].hostility).toBe(0.4);
  });

  it('loads a project pack.json and applies it before ticking', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-pack-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      entities: [{ id: 'chapel_guard', type: 'npc', name: 'Guard' }],
      zones: [{ id: 'nave', name: 'Nave' }],
    }));
    let applied: unknown = null;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }) {
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({
      Engine: FakeEngine,
      projectRoot: root,
      applyContentPack: (_engine, pack) => { applied = pack; },
    });
    producer(1, undefined, 2);
    expect(applied).toEqual(expect.objectContaining({
      entities: [expect.objectContaining({ id: 'chapel_guard' })],
    }));
    expect(loadProjectPack(root)).toEqual(expect.objectContaining({
      zones: [expect.objectContaining({ id: 'nave' })],
    }));
    rmSync(root, { recursive: true, force: true });
  });

  it('registers combat-core, cognition, district-core, and encounter-spawn', () => {
    let seen: Array<{ id?: string }> | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { modules?: Array<{ id?: string }> }) {
      seen = options.modules;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    producer(1, undefined, 1);
    const ids = (seen ?? []).map((m) => m.id);
    expect(ids).toContain('combat-core');
    expect(ids).toContain('inventory-core');
    expect(ids).toContain('cognition-core');
    expect(ids).toContain('district-core');
    expect(ids).toContain('encounter-spawn');
  });

  it('constructs progression-core from pack.progressionTrees', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-trees-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      progressionTrees: [{
        id: 'combat_mastery',
        name: 'Combat Mastery',
        currency: 'xp',
        nodes: [{ id: 'toughened', name: 'Toughened', cost: 10, effects: [{ type: 'resource-boost', params: { resource: 'hp', amount: 5 } }] }],
      }],
    }));
    let seen: Array<{ id?: string }> | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { modules?: Array<{ id?: string }> }) {
      seen = options.modules;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    const ids = (seen ?? []).map((m) => m.id);
    expect(ids).toContain('progression-core');
    rmSync(root, { recursive: true, force: true });
  });

  // F-b85931bb: createAbilityCore/registerStatusDefinitions were never wired
  // from the loaded pack, and manifest.ruleset was hardcoded to 'test' even
  // when the pack carried its own ruleset id.
  it('registers ability-core from pack.abilities', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-abilities-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      abilities: [{ id: 'fireball', verb: 'use-ability', target: { type: 'single' } }],
    }));
    let seen: Array<{ id?: string }> | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { modules?: Array<{ id?: string }> }) {
      seen = options.modules;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    const ids = (seen ?? []).map((m) => m.id);
    expect(ids).toContain('ability-core');
    rmSync(root, { recursive: true, force: true });
  });

  it('registers status definitions from pack.statuses during a run and restores global registry afterwards (F-266fa463)', () => {
    clearStatusRegistry();
    registerStatusDefinitions([{ id: 'preexisting_buff', stacking: 'replace', tags: ['buff'] } as never]);
    const root = mkdtempSync(join(tmpdir(), 'replay-statuses-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      statuses: [{ id: 'poisoned', stacking: 'refresh', tags: ['poison'] }],
    }));
    let observedDuringRun = false;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }) {
      observedDuringRun = getStatusDefinition('poisoned') !== undefined;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    expect(observedDuringRun).toBe(true);
    // Isolated: run-local status is restored/removed after run, preexisting status stays intact.
    expect(getStatusDefinition('poisoned')).toBeUndefined();
    expect(getStatusDefinition('preexisting_buff')).toBeDefined();
    clearStatusRegistry();
    rmSync(root, { recursive: true, force: true });
  });

  it('binds pack.ruleset.id into the engine manifest instead of the hardcoded "test" (realistic: pack.ruleset is a full RulesetDefinition object)', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-ruleset-obj-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      ruleset: {
        id: 'fantasy-minimal',
        name: 'Fantasy Minimal',
        version: '0.1.0',
        stats: [], resources: [], verbs: [], formulas: [],
        defaultModules: [], progressionModels: [],
      },
    }));
    let seenRuleset: string | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string } }) {
      seenRuleset = options.manifest.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    expect(seenRuleset).toBe('fantasy-minimal');
    rmSync(root, { recursive: true, force: true });
  });

  it('also accepts a bare ruleset id string defensively', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-ruleset-str-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
      ruleset: 'fantasy-minimal',
    }));
    let seenRuleset: string | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string } }) {
      seenRuleset = options.manifest.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    expect(seenRuleset).toBe('fantasy-minimal');
    rmSync(root, { recursive: true, force: true });
  });

  it('falls back to the "test" ruleset when the pack has none', () => {
    let seenRuleset: string | undefined;
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string } }) {
      seenRuleset = options.manifest.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    producer(1, undefined, 1);
    expect(seenRuleset).toBe('test');
  });

  it('also passes the full RulesetDefinition as EngineOptions.ruleset when pack.ruleset is well-shaped', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-ruleset-opt-obj-'));
    mkdirSync(join(root, 'content'));
    const rulesetDef = {
      id: 'fantasy-minimal',
      name: 'Fantasy Minimal',
      version: '0.1.0',
      stats: [], resources: [], verbs: [], formulas: [],
      defaultModules: [], progressionModels: [],
    };
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({ ruleset: rulesetDef }));
    let seenRulesetOption: unknown = 'unset';
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string }; ruleset?: unknown }) {
      seenRulesetOption = options.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    expect(seenRulesetOption).toEqual(rulesetDef);
    rmSync(root, { recursive: true, force: true });
  });

  it('does not pass EngineOptions.ruleset when pack.ruleset is a bare string id', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-ruleset-opt-str-'));
    mkdirSync(join(root, 'content'));
    writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({ ruleset: 'fantasy-minimal' }));
    let seenRulesetOption: unknown = 'unset';
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string }; ruleset?: unknown }) {
      seenRulesetOption = options.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine, projectRoot: root });
    producer(1, undefined, 1);
    expect(seenRulesetOption).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  it('does not pass EngineOptions.ruleset when the pack has none', () => {
    let seenRulesetOption: unknown = 'unset';
    const FakeEngine = function FakeEngine(this: {
      store: { state: { globals: Record<string, string | number | boolean> } };
      advanceRound: () => unknown[];
      queryEvents: () => [];
    }, options: { manifest: { ruleset: string }; ruleset?: unknown }) {
      seenRulesetOption = options.ruleset;
      this.store = { state: { globals: {} } };
      this.advanceRound = () => [];
      this.queryEvents = () => [];
    } as unknown as EngineConstructor;

    const producer = createDefaultReplayProducer({ Engine: FakeEngine });
    producer(1, undefined, 1);
    expect(seenRulesetOption).toBeUndefined();
  });

  // F-266fa463: full-round simulation bridge via @ai-rpg-engine/modules bootContentPack
  it('boots an in-memory ContentPack in full-round mode, emits simulation provenance, and isolates status registry (F-266fa463, F-555e8bd1)', () => {
    clearStatusRegistry();
    const producer = createDefaultReplayProducer({
      pack: PLAYABLE_CONTENT_PACK,
      policy: 'explore',
    });
    const raw = producer(11, { alertGain: 0.7 }, 6);
    const envelope = JSON.parse(raw) as ReplayEnvelope;
    expect(envelope.ticks).toHaveLength(6);
    expect(envelope.metadata.source).toBe('simulation');
    expect(envelope.metadata.provenance).toBe('simulation');
    expect(envelope.metadata.simulationMode).toBe('full-round');
    expect(envelope.metadata.packSource).toBe('in-memory');
    expect(envelope.metadata.packId).toBe('chapel-demo');
    expect(envelope.metadata.syntheticFallback).toBe(false);
    // Global status registry must not retain pack-local definitions after the run
    expect(getStatusDefinition('chapel_curse')).toBeUndefined();

    // Extracted metrics match real simulation output (not leaked alertGain=0.7)
    const parsed = parseReplayData(raw);
    expect(parsed).not.toBeNull();
    const metrics = extractMetrics(parsed!);
    expect(metrics.totalTicks).toBe(6);
  });

  it('runs native runSimulationPackBatch with in-memory ContentPack and status isolation (F-266fa463)', () => {
    clearStatusRegistry();
    const report = runSimulationPackBatch({
      pack: PLAYABLE_CONTENT_PACK,
      seeds: [1, 2],
      maxRounds: 5,
      policy: 'explore',
    });
    expect(report.provenance).toBe('simulation');
    expect(report.packId).toBe('chapel-demo');
    expect(report.runs).toHaveLength(2);
    expect(getStatusDefinition('chapel_curse')).toBeUndefined();
  });

  it('fails closed when simulationMode full-round is requested without a playable pack', () => {
    const producer = createDefaultReplayProducer({ simulationMode: 'full-round' });
    expect(() => producer(1, undefined, 3)).toThrow(/full-round simulation/);
  });

  it('never falls back to synthetic when contentPath escapes projectRoot', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-sandbox-'));
    try {
      const producer = createDefaultReplayProducer({
        projectRoot: root,
        contentPath: '../outside.json',
        allowSyntheticFallback: true,
      });
      expect(() => producer(1, undefined, 3)).toThrow(/outside project root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // F-b1a7ef0b: explicit contentPath must fail closed instead of falling back to PACK_CANDIDATES
  it('fails closed when explicit contentPath is missing or invalid even if content/pack.json exists (F-b1a7ef0b)', () => {
    const root = mkdtempSync(join(tmpdir(), 'replay-explicit-path-'));
    try {
      mkdirSync(join(root, 'content'));
      writeFileSync(join(root, 'content', 'pack.json'), JSON.stringify({
        meta: { id: 'real-disk-pack', name: 'Real Disk Pack' },
        zones: [{ id: 'square', name: 'Square', tags: [], neighbors: [], light: 0.8 }],
      }));

      // Missing file must not fall back to content/pack.json
      expect(() => loadProjectPack(root, 'missing-typo.json')).toThrow(/not found/i);
      const missingProducer = createDefaultReplayProducer({
        projectRoot: root,
        contentPath: 'missing-typo.json',
        allowSyntheticFallback: true,
      });
      expect(() => missingProducer(1, undefined, 3)).toThrow(/not found/i);

      // Invalid JSON must fail closed
      writeFileSync(join(root, 'broken.json'), '{not-json');
      expect(() => loadProjectPack(root, 'broken.json')).toThrow(/Failed to load explicit contentPath/i);

      // Non-object JSON must fail closed
      writeFileSync(join(root, 'array.json'), '[]');
      expect(() => loadProjectPack(root, 'array.json')).toThrow(/expected JSON object/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
