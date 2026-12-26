import { describe, it, expect } from 'vitest';
import { Engine, type GameManifest, type EntityState } from '@ai-rpg-engine/core';
import {
  statusCore,
  buildCombatStack,
  createPerceptionFilter,
  createTraversalCore,
  buildWorldStack,
  DISTRICT_DYNAMICS_V2,
  getDistrictState,
  accrueDistrictDynamics,
  getZoneCondition,
  runWorldTick,
  computeItemValue,
  createDistrictEconomy,
  getDistrictEconomy,
  getBuyableStock,
  getAvailableRecipes,
  GENRE_SUPPLY_DEFAULTS,
  GENRE_BUYABLE_STOCK,
  GENRE_RECIPES,
  runSimulationBatch,
} from './index.js';

const MANIFEST: GameManifest = {
  id: 'pillar3-district-v2',
  title: 'District Dynamics V2 Test',
  version: '1.0.0',
  engineVersion: '4.2.0',
  ruleset: 'test',
  modules: [],
  contentPacks: [],
};

function makeWorld(seed: number, districtDynamicsVersion?: number) {
  const combat = buildCombatStack({
    statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
    playerId: 'player',
  });
  const worldStack = buildWorldStack({
    playerId: 'player',
    factions: [{ factionId: 'watch', entityIds: ['raider-1', 'raider-2'], cohesion: 0.6 }],
    districts: [
      {
        id: 'old-quarter',
        name: 'Old Quarter',
        zoneIds: ['plaza', 'docks'],
        tags: ['contested'],
        controllingFaction: 'watch',
      },
    ],
    economyGenre: 'fantasy',
    tradeGenre: 'fantasy',
    craftingGenre: 'fantasy',
    ...(districtDynamicsVersion !== undefined ? { districtDynamicsVersion } : {}),
  });

  const engine = new Engine({
    manifest: MANIFEST,
    seed,
    modules: [statusCore, ...combat.modules, createPerceptionFilter(), createTraversalCore(), ...worldStack.modules],
  });

  engine.store.addZone({ id: 'plaza', roomId: 'plaza', name: 'Plaza', tags: ['town'], neighbors: ['docks'] });
  engine.store.addZone({ id: 'docks', roomId: 'docks', name: 'Docks', tags: ['port'], neighbors: ['plaza'] });

  const player: EntityState = {
    id: 'player',
    blueprintId: 'player',
    type: 'player',
    name: 'Hero',
    tags: ['human', 'player'],
    stats: { vigor: 12, instinct: 10, will: 8 },
    resources: { hp: 40, maxHp: 40, stamina: 20 },
    statuses: [],
    zoneId: 'plaza',
  };
  const raider1: EntityState = {
    id: 'raider-1',
    blueprintId: 'raider',
    type: 'npc',
    name: 'Raider',
    tags: ['npc', 'enemy'],
    faction: 'watch',
    stats: { vigor: 6, instinct: 5, will: 4 },
    resources: { hp: 10, maxHp: 10, stamina: 10 },
    statuses: [],
    zoneId: 'plaza',
    ai: { profileId: 'aggressive', goals: [], fears: [], alertLevel: 50, knowledge: {} },
  };
  engine.store.addEntity(player);
  engine.store.addEntity(raider1);
  engine.store.state.playerId = 'player';
  engine.store.state.locationId = 'plaza';
  return engine;
}

describe('Pillar 3 — seed 58 living-world closure inside district-core', () => {
  it('keeps legacy v4.1 worlds byte-free of q1e6 fields when districtDynamicsVersion is omitted', () => {
    const engine = makeWorld(58);
    runWorldTick(engine, { log: () => {} });
    const d = getDistrictState(engine.store.state, 'old-quarter');
    expect(d).toBeDefined();
    expect(d?.pressureQ).toBeUndefined();
    expect(d?.wearQ).toBeUndefined();
    expect(d?.dwellRounds).toBeUndefined();
    expect('districts' in engine.store.state).toBe(false);
  });

  it('reaches Damaged, Ruined, and Occupied with integer q1e6 math, Schmitt-trigger dwellRounds hysteresis, and trade/economy feedback', () => {
    const engine = makeWorld(58, DISTRICT_DYNAMICS_V2);
    const world = engine.store.state;

    // Baseline tick initializes zone-state silently as intact
    runWorldTick(engine, { log: () => {} });
    expect(getZoneCondition(world, 'plaza')).toBe('intact');
    expect('districts' in world).toBe(false);

    const d0 = getDistrictState(world, 'old-quarter')!;
    expect(Number.isInteger(d0.pressureQ)).toBe(true);
    expect(Number.isInteger(d0.wearQ)).toBe(true);
    expect(Number.isInteger(d0.effectiveStabilityQ)).toBe(true);

    // 1-tick wear spike does NOT immediately flip to damaged (Schmitt-trigger dwellRounds = 2)
    accrueDistrictDynamics(world, 'old-quarter', { wearQ: 360_000, pressureQ: 350_000 });
    runWorldTick(engine, { log: () => {} });
    expect(getZoneCondition(world, 'plaza')).toBe('intact');
    expect(d0.dwellRounds?.damaged).toBe(1);

    // Second consecutive tick commits Damaged
    runWorldTick(engine, { log: () => {} });
    expect(getZoneCondition(world, 'plaza')).toBe('damaged');

    // Trade price visibly reflects Damaged condition vs Intact
    const econ = getDistrictEconomy(world, 'old-quarter')!;
    const intactVal = computeItemValue(100, 'medicine', {
      districtEconomy: econ,
      playerReputation: 0,
      playerHeat: 0,
      isContraband: false,
      activePressureKinds: [],
      districtCondition: 'intact',
    });
    const damagedVal = computeItemValue(100, 'medicine', {
      districtEconomy: econ,
      playerReputation: 0,
      playerHeat: 0,
      isContraband: false,
      activePressureKinds: [],
      districtCondition: 'damaged',
      wearMultiplier: 1.15,
    });
    expect(damagedVal.finalValue).toBeGreaterThan(intactVal.finalValue);

    // Escalate wear to Ruined (2 dwell ticks)
    accrueDistrictDynamics(world, 'old-quarter', { wearQ: 400_000, pressureQ: 500_000 });
    runWorldTick(engine, { log: () => {} });
    runWorldTick(engine, { log: () => {} });
    expect(getZoneCondition(world, 'plaza')).toBe('ruined');

    // Separate world proves Occupied reachability from pressureQ + morale drop
    const occEngine = makeWorld(58, DISTRICT_DYNAMICS_V2);
    runWorldTick(occEngine, { log: () => {} });
    accrueDistrictDynamics(occEngine.store.state, 'old-quarter', { pressureQ: 750_000, moraleDelta: -26 });
    runWorldTick(occEngine, { log: () => {} });
    runWorldTick(occEngine, { log: () => {} });
    expect(getZoneCondition(occEngine.store.state, 'plaza')).toBe('occupied');
  });

  it('resolves the 8 authored GENRE_* tables and clean universal fallback across gladiator, ronin, vampire, and bounty-hunter', () => {
    const authoredGenres = ['fantasy', 'cyberpunk', 'pirate', 'zombie', 'detective', 'colony', 'weird-west', 'merchant'] as const;
    for (const genre of authoredGenres) {
      expect(GENRE_SUPPLY_DEFAULTS[genre]).toBeDefined();
      expect(GENRE_BUYABLE_STOCK[genre]).toBeDefined();
      expect((GENRE_RECIPES[genre]?.length ?? 0) + getAvailableRecipes(genre).length).toBeGreaterThanOrEqual(3);
      const econ = createDistrictEconomy(genre);
      const stocked = Object.values(econ.supplies).filter((s) => s.level >= 30);
      expect(stocked.length).toBeGreaterThan(0);
      expect(getBuyableStock(econ, stocked[0]!.category, genre).length).toBeGreaterThan(0);
    }

    const fallbackGenres = ['gladiator', 'ronin', 'vampire', 'bounty-hunter'] as const;
    for (const genre of fallbackGenres) {
      expect(GENRE_SUPPLY_DEFAULTS[genre]).toBeUndefined();
      expect(GENRE_BUYABLE_STOCK[genre]).toBeUndefined();
      const econ = createDistrictEconomy(genre);
      expect(getBuyableStock(econ, 'weapons', genre)).toEqual(['short-sword']);
      expect(getAvailableRecipes(genre).length).toBeGreaterThan(0);
    }
  });

  it('executes paired multi-seed (idle / defend / aggressive) controls in < 2 s', () => {
    const start = Date.now();
    const seeds = [58, 59, 60];
    const idle = runSimulationBatch({
      createWorld: (s) => makeWorld(s, DISTRICT_DYNAMICS_V2),
      seeds,
      maxRounds: 8,
      policy: 'idle',
    });
    const defend = runSimulationBatch({
      createWorld: (s) => makeWorld(s, DISTRICT_DYNAMICS_V2),
      seeds,
      maxRounds: 8,
      policy: 'defend',
    });
    const aggressive = runSimulationBatch({
      createWorld: (s) => makeWorld(s, DISTRICT_DYNAMICS_V2),
      seeds,
      maxRounds: 8,
      policy: 'aggressive',
    });
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    expect(idle.seedCount).toBe(3);
    expect(defend.seedCount).toBe(3);
    expect(aggressive.aggregate.meanKills).toBeGreaterThanOrEqual(idle.aggregate.meanKills);
  });
});
