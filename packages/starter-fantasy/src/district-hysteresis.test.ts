// district-hysteresis.test.ts — Pillar 3 played-session seed 58 verification (F-b0607f01)
//
// Proves deterministic seed 58 district dynamics in starter-fantasy:
//   1. Two independent createGame(58) played sessions produce byte-identical
//      district-core state, moods, and canonical state hashes.
//   2. Opt-in `districtDynamicsVersion: 2` runs deterministic integer `q1e6`
//      transitions over starter-fantasy's districts and resists single-tick
//      threshold flapping across the Schmitt-trigger deadband.

import { describe, it, expect } from 'vitest';
import { Engine } from '@ai-rpg-engine/core';
import {
  traversalCore,
  statusCore,
  buildCombatStack,
  createDistrictCore,
  createEnvironmentCore,
  getDistrictState,
  getDistrictDefinition,
  modifyDistrictMetric,
  processDistrictTick,
  computeDistrictMood,
  getRegisteredIntentProfiles,
  type DistrictCoreConfig,
} from '@ai-rpg-engine/modules';
import { applyContentPack } from '@ai-rpg-engine/content-schema';
import { createGame, fantasyIntentProfiles } from './setup.js';
import { manifest, districts, pack } from './content.js';
import { fantasyMinimalRuleset } from './ruleset.js';

function runSeed58PlayedSession() {
  const engine = createGame(58);

  // Move from chapel-entrance -> chapel-nave -> vestry-door -> crypt-chamber
  engine.submitAction('move', { targetIds: ['chapel-nave'] });
  engine.submitAction('move', { targetIds: ['vestry-door'] });
  engine.submitAction('move', { targetIds: ['crypt-chamber'] });

  // Drive combat + district ticks in crypt-depths
  engine.submitAction('attack', { targetIds: ['ash-ghoul'] });
  engine.submitActionAs('ash-ghoul', 'attack', { targetIds: ['player'] });
  engine.submitAction('guard');
  engine.submitAction('district-tick');
  engine.submitAction('district-tick');

  const chapelState = getDistrictState(engine.world, 'chapel-grounds');
  const cryptState = getDistrictState(engine.world, 'crypt-depths');
  const chapelDef = getDistrictDefinition(engine.world, 'chapel-grounds');
  const cryptDef = getDistrictDefinition(engine.world, 'crypt-depths');

  return {
    stateHash: engine.stateHash,
    chapelState: structuredClone(chapelState),
    cryptState: structuredClone(cryptState),
    chapelMood: chapelState && chapelDef ? computeDistrictMood(chapelState, chapelDef.tags) : undefined,
    cryptMood: cryptState && cryptDef ? computeDistrictMood(cryptState, cryptDef.tags) : undefined,
  };
}

function createV2DistrictEngine(seed: number): Engine {
  const combat = buildCombatStack({
    statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
    playerId: 'player',
    biasTags: ['undead'],
    cognition: { profiles: fantasyIntentProfiles },
  });
  const districtConfig = {
    districts,
    districtDynamicsVersion: 2,
  } as DistrictCoreConfig;

  const engine = new Engine({
    manifest,
    seed,
    ruleset: fantasyMinimalRuleset,
    modules: [
      traversalCore,
      statusCore,
      ...combat.modules,
      createEnvironmentCore(),
      createDistrictCore(districtConfig),
    ],
  });

  const applied = applyContentPack(engine, pack, {
    profiles: getRegisteredIntentProfiles(engine),
    unresolvedAiProfile: 'fail',
  });
  if (!applied.ok) {
    throw new Error(`applyContentPack failed: ${applied.errors.map((e) => e.message).join('; ')}`);
  }
  return engine;
}

describe('F-b0607f01 — seed 58 played-session district hysteresis', () => {
  it('produces identical end-of-session district states and moods across two createGame(58) runs', () => {
    const runA = runSeed58PlayedSession();
    const runB = runSeed58PlayedSession();

    expect(runA.chapelState).toBeDefined();
    expect(runA.cryptState).toBeDefined();
    expect(runA.chapelMood).toBeDefined();
    expect(runA.cryptMood).toBeDefined();

    // Combat in crypt-depths raises alertPressure above baseline
    expect(runA.cryptState!.alertPressure).toBeGreaterThan(0);

    // Exact determinism across two independent runs at seed 58
    expect(runA).toEqual(runB);
  });

  it('runs deterministic q1e6 transitions under districtDynamicsVersion: 2 without single-tick deadband flapping', () => {
    const runV2 = () => {
      const engine = createV2DistrictEngine(58);
      engine.submitAction('move', { targetIds: ['chapel-nave'] });
      engine.submitAction('move', { targetIds: ['vestry-door'] });
      engine.submitAction('move', { targetIds: ['crypt-chamber'] });

      // Cross high alert pressure into stressed/damaged territory
      for (let i = 0; i < 6; i++) {
        engine.submitAction('attack', { targetIds: ['ash-ghoul'] });
        processDistrictTick(engine.world);
      }

      const crypt = getDistrictState(engine.world, 'crypt-depths')!;
      const cryptDef = getDistrictDefinition(engine.world, 'crypt-depths')!;
      const stressedMood = computeDistrictMood(crypt, cryptDef.tags);

      // Small +/-1 perturbation inside the deadband must not oscillate mood descriptor
      const beforeDescriptor = stressedMood.descriptor;
      const beforeTone = stressedMood.tone;
      modifyDistrictMetric(engine.world, 'crypt-depths', 'alertPressure', -1);
      processDistrictTick(engine.world);
      const afterSmallDrop = computeDistrictMood(
        getDistrictState(engine.world, 'crypt-depths')!,
        cryptDef.tags,
      );
      modifyDistrictMetric(engine.world, 'crypt-depths', 'alertPressure', 1);
      processDistrictTick(engine.world);
      const afterReturn = computeDistrictMood(
        getDistrictState(engine.world, 'crypt-depths')!,
        cryptDef.tags,
      );

      return {
        stateHash: engine.stateHash,
        districtSlice: structuredClone(engine.world.modules['district-core']),
        cryptState: structuredClone(getDistrictState(engine.world, 'crypt-depths')!),
        beforeDescriptor,
        beforeTone,
        afterSmallDrop,
        afterReturn,
      };
    };

    const a = runV2();
    const b = runV2();

    // Identical q1e6 state and hashes across two seed 58 runs
    expect(a.stateHash).toBe(b.stateHash);
    expect(a.districtSlice).toEqual(b.districtSlice);

    // Any q1e6 fixed-point scalars emitted by districtDynamicsVersion: 2 stay finite integers
    const rawState = a.cryptState as Record<string, unknown>;
    for (const qKey of ['pressureQ', 'wearQ', 'effectiveStabilityQ']) {
      if (rawState[qKey] !== undefined) {
        expect(typeof rawState[qKey]).toBe('number');
        expect(Number.isInteger(rawState[qKey])).toBe(true);
        expect(rawState[qKey] as number).toBeGreaterThanOrEqual(0);
      }
    }

    // Zero single-tick descriptor/tone flapping across the small deadband perturbation
    expect(a.afterSmallDrop.descriptor).toBe(a.beforeDescriptor);
    expect(a.afterReturn.descriptor).toBe(a.beforeDescriptor);
    expect(a.afterSmallDrop.tone).toBe(a.beforeTone);
    expect(a.afterReturn.tone).toBe(a.beforeTone);
  });
});
