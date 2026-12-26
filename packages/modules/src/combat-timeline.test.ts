import { describe, it, expect } from 'vitest';
import { Engine, type GameManifest, type EntityState } from '@ai-rpg-engine/core';
import {
  statusCore,
  buildCombatStack,
  previewCombatTimeline,
  queueTelegraphedIntent,
  configureEntityShield,
  advanceCombatC2Turn,
  getCombatC2State,
  COMBAT_BROKEN_STATUS,
  COMBAT_STATES,
  hasStatus,
} from './index.js';

const MANIFEST: GameManifest = {
  id: 'pillar6-c2-test',
  title: 'Pillar 6 C2 Combat',
  version: '1.0.0',
  engineVersion: '4.2.0',
  ruleset: 'test',
  modules: [],
  contentPacks: [],
};

function makeCombatant(id: string, name: string, type: 'player' | 'npc', speed: number, tags: string[]): EntityState {
  return {
    id,
    blueprintId: id,
    type,
    name,
    tags,
    stats: { vigor: 8, instinct: speed, will: 6 },
    resources: { hp: 40, maxHp: 40, stamina: 15 },
    statuses: [],
    zoneId: 'arena',
  };
}

describe('Pillar 6 — single-slice opt-in C2 combat on buildCombatStack', () => {
  it('omits combat-c2 completely when c2 option is unset (v4.1 legacy byte-identity)', () => {
    const stack = buildCombatStack({
      statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
      playerId: 'hero',
    });
    const engine = new Engine({ manifest: MANIFEST, seed: 5, modules: [statusCore, ...stack.modules] });
    expect(getCombatC2State(engine.store.state)).toBeUndefined();
  });

  it('provides pure q1e6 previewCombatTimeline, TelegraphedIntent + tag-lock interrupt, and Shield/Break stun + recovery with serialization parity', () => {
    const stack = buildCombatStack({
      statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
      playerId: 'hero',
      formulaOverrides: { hitChance: () => 100, damage: () => 4 },
      c2: { defaultBreakStunTurns: 2 },
    });
    const engine = new Engine({
      manifest: MANIFEST,
      seed: 21,
      modules: [statusCore, ...stack.modules],
    });
    engine.store.addZone({ id: 'arena', roomId: 'arena', name: 'Arena', tags: ['combat'], neighbors: [] });
    engine.store.addEntity(makeCombatant('hero', 'Hero', 'player', 12, ['player', 'interrupt', 'lightning']));
    engine.store.addEntity(makeCombatant('knight', 'Iron Knight', 'npc', 6, ['npc', 'enemy']));
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'arena';

    // 1. Pure q1e6 previewCombatTimeline does not mutate world state
    const beforeSnap = engine.serialize();
    const timelineBefore = previewCombatTimeline(engine.store.state, { horizon: 4, speedStat: 'instinct' });
    expect(engine.serialize()).toBe(beforeSnap);
    expect(timelineBefore).toHaveLength(4);
    expect(timelineBefore[0]?.entityId).toBe('hero'); // faster instinct (12 vs 6) acts first
    expect(Number.isInteger(timelineBefore[0]?.actionTimeQ)).toBe(true);

    // 2. Queue telegraphed intent -> emits combat.intent.telegraphed
    const teleEv = queueTelegraphedIntent(engine, {
      intentId: 'cleave-1',
      actorId: 'knight',
      label: 'Heavy Cleave',
      targetIds: ['hero'],
      countdown: 2,
      interruptTags: ['interrupt'],
      damageMultiplierQ: 1_500_000,
    });
    expect(teleEv?.type).toBe('combat.intent.telegraphed');
    expect(previewCombatTimeline(engine.store.state, { horizon: 4 }).some((s) => s.telegraphLabel === 'Heavy Cleave')).toBe(true);

    // 3. Configure shield (2 pips, weak to lightning)
    configureEntityShield(engine, 'knight', { max: 2, weaknesses: ['lightning'] });

    // First attack interrupts telegraph AND deals 1 shield damage
    engine.submitAction('attack', { targetIds: ['knight'] });
    const logAfterHit1 = engine.store.state.eventLog;
    expect(logAfterHit1.some((e) => e.type === 'combat.intent.interrupted' && e.payload.matchedTag === 'interrupt')).toBe(true);
    expect(logAfterHit1.some((e) => e.type === 'combat.shield.damaged' && e.payload.shieldAfter === 1)).toBe(true);
    expect(hasStatus(engine.store.state.entities['knight']!, COMBAT_STATES.OFF_BALANCE)).toBe(true);
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['knight']).toBeUndefined();

    // Second attack breaks shield -> combat.entity.broken + combat:broken + timeline delay
    engine.submitAction('attack', { targetIds: ['knight'] });
    const logAfterHit2 = engine.store.state.eventLog;
    expect(logAfterHit2.some((e) => e.type === 'combat.entity.broken' && e.payload.stunTurns === 2)).toBe(true);
    expect(hasStatus(engine.store.state.entities['knight']!, COMBAT_BROKEN_STATUS)).toBe(true);

    const timelineBroken = previewCombatTimeline(engine.store.state, { horizon: 4, speedStat: 'instinct' });
    const knightSlot = timelineBroken.find((s) => s.entityId === 'knight');
    const knightBefore = timelineBefore.find((s) => s.entityId === 'knight')!;
    expect(knightSlot === undefined || knightSlot.actionTimeQ > knightBefore.actionTimeQ).toBe(true);

    // Verify WorldStore serialize/deserialize round-trip preserves C2 state
    const restored = Engine.deserialize(engine.serialize(), { modules: [statusCore, ...stack.modules] });
    expect(getCombatC2State(restored.store.state)?.brokenEntities['knight']?.stunTurnsRemaining).toBe(2);

    // Recovery after 2 stun turns emits combat.entity.break_recovered and restores shield
    expect(advanceCombatC2Turn(engine, 'knight').recovered).toBe(false);
    expect(advanceCombatC2Turn(engine, 'knight').recovered).toBe(true);
    expect(engine.store.state.eventLog.some((e) => e.type === 'combat.entity.break_recovered' && e.payload.restoredShield === 2)).toBe(true);
    expect(getCombatC2State(engine.store.state)?.shieldStates['knight']?.current).toBe(2);
    expect(hasStatus(engine.store.state.entities['knight']!, COMBAT_BROKEN_STATUS)).toBe(false);
  });

  it('advances activeTelegraphs countdown on action.resolved without same-tick or double-decrement (F-feeef765)', () => {
    const stack = buildCombatStack({
      statMapping: { attack: 'vigor', precision: 'instinct', resolve: 'will' },
      playerId: 'hero',
      formulaOverrides: { hitChance: () => 100, damage: () => 4 },
      c2: true,
    });
    const engine = new Engine({
      manifest: MANIFEST,
      seed: 31,
      modules: [statusCore, ...stack.modules],
    });
    engine.store.addZone({ id: 'arena', roomId: 'arena', name: 'Arena', tags: ['combat'], neighbors: [] });
    engine.store.addEntity(makeCombatant('hero', 'Hero', 'player', 10, ['player']));
    engine.store.addEntity(makeCombatant('boss', 'Boss', 'npc', 6, ['npc', 'enemy']));
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'arena';

    // Queue via telegraph-intent verb (createdAtTick === tick at submit time)
    engine.submitActionAs('boss', 'telegraph-intent', {
      targetIds: ['hero'],
      parameters: { intentId: 'slam-1', label: 'Overhead Slam', countdown: 2, interruptTag: 'stun' },
    });
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']?.countdown).toBe(2);

    // Next boss action on a later tick decrements countdown 2 -> 1
    engine.submitActionAs('boss', 'guard');
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']?.countdown).toBe(1);

    // Calling advanceCombatC2Turn on the same tick advances 1 -> 0 and clears telegraph
    const adv = advanceCombatC2Turn(engine, 'boss');
    expect(adv.resolvedTelegraph?.intentId).toBe('slam-1');
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']).toBeUndefined();

    // Verify no double-decrement when advanceCombatC2Turn ran on the same tick as action.resolved
    queueTelegraphedIntent(engine, {
      intentId: 'slam-2',
      actorId: 'boss',
      label: 'Second Slam',
      targetIds: ['hero'],
      countdown: 3,
      interruptTags: ['stun'],
    });
    engine.store.state.meta.tick += 1;
    advanceCombatC2Turn(engine, 'boss'); // 3 -> 2 at current tick
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']?.countdown).toBe(2);
    // A guard submitted on that exact same tick must NOT double-decrement (submitAction advances tick after action.resolved)
    engine.submitActionAs('boss', 'guard');
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']?.countdown).toBe(2);
    // Next boss guard on a later tick decrements 2 -> 1, then 1 -> 0 and clears telegraph
    engine.submitActionAs('boss', 'guard');
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']?.countdown).toBe(1);
    engine.submitActionAs('boss', 'guard');
    expect(getCombatC2State(engine.store.state)?.activeTelegraphs['boss']).toBeUndefined();
  });
});
