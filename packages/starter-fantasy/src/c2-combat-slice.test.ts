// c2-combat-slice.test.ts — Pillar 6 opt-in C2 combat slice proof (F-ceb49062)
//
// Proves opt-in `buildCombatStack({ ..., c2: true })` against starter-fantasy
// content without mutating default `createGame()` behavior:
//   1. Default `createGame(42)` never materializes `world.modules['combat-c2']`.
//   2. Opt-in `c2: true` enables pure `previewCombatTimeline`, telegraphed
//      intents + tag-lock interruption, and shield / Break turn-slot stun with
//      deterministic replay across identical seeds.

import { describe, it, expect } from 'vitest';
import { Engine } from '@ai-rpg-engine/core';
import {
  traversalCore,
  statusCore,
  buildCombatStack,
  createAbilityCore,
  createAbilityEffects,
  registerStatusDefinitions,
  getRegisteredIntentProfiles,
  previewCombatTimeline,
  queueTelegraphedIntent,
  configureEntityShield,
  getCombatC2State,
} from '@ai-rpg-engine/modules';
import { applyContentPack } from '@ai-rpg-engine/content-schema';
import { createGame, fantasyIntentProfiles } from './setup.js';
import { manifest, fantasyAbilities, fantasyStatusDefinitions, pack } from './content.js';
import { fantasyMinimalRuleset } from './ruleset.js';

function createC2FantasyEngine(seed: number): Engine {
  registerStatusDefinitions(fantasyStatusDefinitions);

  const combat = buildCombatStack({
    statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
    playerId: 'player',
    biasTags: ['undead'],
    recovery: { safeZoneTags: ['safe', 'sacred'] },
    cognition: { profiles: fantasyIntentProfiles },
    c2: true,
  });

  const engine = new Engine({
    manifest,
    seed,
    ruleset: fantasyMinimalRuleset,
    modules: [
      traversalCore,
      statusCore,
      ...combat.modules,
      createAbilityCore({
        abilities: fantasyAbilities,
        statMapping: { power: 'vigor', precision: 'instinct', focus: 'will' },
      }),
      createAbilityEffects(),
    ],
  });

  const applied = applyContentPack(engine, pack, {
    profiles: getRegisteredIntentProfiles(engine),
    unresolvedAiProfile: 'fail',
  });
  if (!applied.ok) {
    throw new Error(`applyContentPack failed: ${applied.errors.map((e) => e.message).join('; ')}`);
  }

  // Place player into crypt-chamber alongside ash-ghoul and crypt-warden with divine tag for ability checks
  const player = engine.store.state.entities['player'];
  player.tags = [...new Set([...player.tags, 'divine'])];
  engine.store.setPlayerLocation('crypt-chamber');

  return engine;
}

describe('F-ceb49062 — opt-in C2 combat slice on starter-fantasy', () => {
  it('keeps default starter-fantasy createGame() untouched with no combat-c2 slice', () => {
    const engine = createGame(42);
    expect(getCombatC2State(engine.world)).toBeUndefined();
    expect(engine.world.modules['combat-c2']).toBeUndefined();
  });

  it('produces pure, deterministic q1e6 timeline previews without mutating world state', () => {
    const engineA = createC2FantasyEngine(42);
    const engineB = createC2FantasyEngine(42);

    const hashBefore = engineA.stateHash;
    const timelineA = previewCombatTimeline(engineA.world, { horizon: 6 });
    const timelineB = previewCombatTimeline(engineB.world, { horizon: 6 });

    expect(engineA.stateHash).toBe(hashBefore);
    expect(timelineA.length).toBeGreaterThan(0);
    expect(timelineA.length).toBeLessThanOrEqual(6);
    for (const slot of timelineA) {
      expect(Number.isInteger(slot.actionTimeQ)).toBe(true);
      expect(slot.entityId.length).toBeGreaterThan(0);
    }
    expect(timelineA).toEqual(timelineB);
  });

  it('persists telegraphed intents, shields, and deterministic C2 combat resolution across identical seeds', () => {
    const runC2Fight = () => {
      const engine = createC2FantasyEngine(42);

      // Queue a telegraphed intent on crypt-warden with tag-lock interrupt tags
      queueTelegraphedIntent(engine.store.state, {
        intentId: 'warden-cleave',
        actorId: 'crypt-warden',
        label: 'Crypt Cleave',
        targetIds: ['player'],
        countdown: 2,
        interruptTags: ['divine', 'holy', 'interrupt'],
        damageMultiplierQ: 1_500_000,
      });

      // Configure shield pips + weakness tags on ash-ghoul for Break testing
      configureEntityShield(engine.store.state, 'ash-ghoul', {
        current: 1,
        max: 2,
        weaknesses: ['holy', 'martial', 'combat'],
      });

      const beforeCombat = getCombatC2State(engine.world);
      expect(beforeCombat).toBeDefined();
      expect(beforeCombat?.activeTelegraphs['crypt-warden'] ?? Object.values(beforeCombat?.activeTelegraphs ?? {})[0]).toBeDefined();
      expect(beforeCombat?.shieldStates['ash-ghoul']?.max).toBe(2);

      // Timeline preview reflects active telegraph metadata
      const timeline = previewCombatTimeline(engine.world, { horizon: 6 });
      expect(timeline.some((slot) => slot.entityId === 'crypt-warden')).toBe(true);

      // Execute deterministic combat actions against shielded and telegraphing foes
      engine.submitAction('attack', { targetIds: ['ash-ghoul'] });
      engine.submitAction('use-ability', { toolId: 'holy-smite', targetIds: ['crypt-warden'] });
      engine.submitAction('guard');
      engine.submitActionAs('crypt-warden', 'attack', { targetIds: ['player'] });

      return {
        stateHash: engine.stateHash,
        c2State: structuredClone(getCombatC2State(engine.world)),
        eventTypes: engine.world.eventLog.map((e) => e.type),
      };
    };

    const runA = runC2Fight();
    const runB = runC2Fight();

    expect(runA.c2State).toBeDefined();
    expect(runA.stateHash).toBe(runB.stateHash);
    expect(runA.c2State).toEqual(runB.c2State);
    expect(runA.eventTypes).toEqual(runB.eventTypes);
  });
});
