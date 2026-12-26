import { describe, it, expect } from 'vitest';
import type { ContentPack } from '@ai-rpg-engine/content-schema/browser';
import {
  runSimulationBatch,
  runParameterSweep,
  analyzeSimulationBalance,
  compareSimulations,
} from './simulation.js';

function makeArenaPack(enemyHp = 10): ContentPack {
  return {
    schemaVersion: '1.0.0',
    zones: [
      { id: 'gate', name: 'Gate', tags: ['town'], neighbors: ['yard'] },
      { id: 'yard', name: 'Yard', tags: ['combat'], neighbors: ['gate'] },
    ],
    entities: [
      {
        id: 'hero',
        name: 'Hero',
        type: 'player',
        tags: ['human', 'player'],
        baseStats: { vigor: 10, instinct: 9, will: 7 },
        baseResources: { hp: 30, maxHp: 30, stamina: 15 },
      },
      {
        id: 'ally',
        name: 'Squire',
        type: 'npc',
        tags: ['npc', 'companion'],
        baseStats: { vigor: 6, instinct: 6, will: 6 },
        baseResources: { hp: 18, maxHp: 18 },
        aiProfile: 'follower',
      },
      {
        id: 'goblin',
        name: 'Goblin',
        type: 'npc',
        tags: ['npc', 'enemy'],
        baseStats: { vigor: 5, instinct: 5, will: 4 },
        baseResources: { hp: enemyHp, maxHp: enemyHp },
        aiProfile: 'aggressive',
      },
    ],
    placements: [
      { entityId: 'hero', zoneId: 'gate' },
      { entityId: 'ally', zoneId: 'gate' },
      { entityId: 'goblin', zoneId: 'yard' },
    ],
  };
}

describe('Pillar 5 — @ai-rpg-engine/modules/simulation (zero-I/O, fail-closed)', () => {
  it('replays deterministically across identical seeds and runs player + companion + NPC + world-tick rounds', () => {
    const pack = makeArenaPack(10);
    const runA = runSimulationBatch({
      pack,
      packId: 'arena-pack',
      seeds: [1, 2, 3],
      maxRounds: 8,
      policy: 'explore',
    });
    const runB = runSimulationBatch({
      pack,
      packId: 'arena-pack',
      seeds: [1, 2, 3],
      maxRounds: 8,
      policy: 'explore',
    });

    expect(runA.schemaVersion).toBe('1.0.0');
    expect(runA.provenance).toBe('simulation');
    expect(runA.runs.map((r) => r.finalStateHash)).toEqual(runB.runs.map((r) => r.finalStateHash));
    expect(runA.aggregate.uniqueZonesVisited).toBe(2);
    expect(runA.aggregate.totalEventsEmitted).toBeGreaterThan(0);
  });

  it('enforces strict fail-closed behavior with zero synthetic fallback on missing input or unplayable pack', () => {
    expect(() => runSimulationBatch({ seeds: [1] })).toThrow(/zero synthetic fallback/i);
    expect(() =>
      runSimulationBatch({
        pack: { schemaVersion: '1.0.0', zones: [], entities: [] },
        seeds: [1],
      }),
    ).toThrow(/fail-closed/i);
  });

  it('runs deterministic parameter sweeps, balance analysis, and baseline-vs-candidate comparisons', () => {
    const easyReport = runSimulationBatch({
      pack: makeArenaPack(8),
      packId: 'arena-easy',
      seeds: [1, 2],
      maxRounds: 10,
      policy: 'aggressive',
    });
    const hardReport = runSimulationBatch({
      pack: makeArenaPack(80),
      packId: 'arena-hard',
      seeds: [1, 2],
      maxRounds: 10,
      policy: 'aggressive',
    });

    const sweep = runParameterSweep({
      pack: makeArenaPack(10),
      packId: 'arena-sweep',
      seeds: [1],
      maxRounds: 4,
      policy: 'explore',
      axes: [
        { key: 'difficulty_tier', values: [1, 2] },
        { key: 'weather', values: ['clear', 'fog'] },
      ],
    });
    expect(sweep.cells).toHaveLength(4);
    expect(sweep.cells[0]?.overrides).toEqual({ difficulty_tier: 1, weather: 'clear' });

    const balanceOk = analyzeSimulationBalance(easyReport, {
      minSurvivalRate: 0.5,
      minUniqueZonesVisited: 2,
    });
    expect(balanceOk.ok).toBe(true);

    const balanceFail = analyzeSimulationBalance(easyReport, {
      minUniqueZonesVisited: 99,
    });
    expect(balanceFail.ok).toBe(false);
    expect(balanceFail.findings.some((f) => f.code === 'LOW_EXPLORATION_COVERAGE')).toBe(true);

    const comparison = compareSimulations(easyReport, hardReport);
    expect(comparison.schemaVersion).toBe('1.0.0');
    expect(comparison.deltas.length).toBeGreaterThan(0);
    expect(['improved', 'unchanged', 'regressed']).toContain(comparison.verdict);
  });
});
