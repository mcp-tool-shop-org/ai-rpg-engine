import { describe, it, expect, vi } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, ResolvedEvent, ZoneState } from '@ai-rpg-engine/core';
import type {
  AbilityDefinition,
  DialogueDefinition,
  ProgressionTreeDefinition,
} from '@ai-rpg-engine/content-schema';
import { createDistrictCore, getDistrictState, modifyDistrictMetric } from './district-core.js';
import { createFactionCognition, getFactionCognition, setFactionBelief } from './faction-cognition.js';
import {
  createEnvironmentCore,
  getZoneProperty,
  setZoneProperty,
  modifyZoneProperty,
  processEnvironmentDecays,
  getHazardLog,
} from './environment-core.js';
import { createCognitionCore } from './cognition-core.js';
import { statusCore, applyStatus } from './status-core.js';
import {
  inspectAllFactions,
  inspectEntity,
  inspectDistrict,
  formatDistrictInspection,
  formatFactionInspection,
} from './simulation-inspector.js';
import { applyCompactionToCursor, syncCursorWithCompactions } from './event-cursor.js';
import { encounterAnchorsChannel, hazardDefinitionsChannel } from './intake-channels.js';
import {
  createDistrictEconomy,
  tickDistrictEconomy,
  applyEconomyShift,
  type DistrictEconomy,
} from './economy-core.js';
import { createDialogueCore } from './dialogue-core.js';
import { createWorldTick, runWorldTick, HEAT_KEY } from './world-tick.js';
import { createEncounterSpawn } from './encounter-spawn.js';
import { createCombatCore } from './combat-core.js';
import { createCombatTactics } from './combat-tactics.js';
import { createCombatReview, formatCombatTrace, getReviewTraces } from './combat-review.js';
import { createAbilityCore } from './ability-core.js';
import { createAbilityReview, formatAbilityTrace, getAbilityTraces } from './ability-review.js';
import { summarizeAbilityPack, formatAbilityPackMarkdown } from './ability-summary.js';
import {
  createProgressionCore,
  addCurrency,
  spendCurrency,
  getCurrency,
  unlockNode,
  isNodeUnlocked,
} from './progression-core.js';
import { createInventoryCore } from './inventory-core.js';
import { createTradeCore } from './trade-core.js';
import { createTraversalCore } from './traversal-core.js';
import { getPartyState } from './companion-core.js';

function makeEntity(id: string, overrides: Partial<EntityState> = {}): EntityState {
  return {
    id,
    blueprintId: id,
    type: id === 'player' ? 'player' : 'enemy',
    name: overrides.name ?? id,
    tags: overrides.tags ?? [id === 'player' ? 'player' : 'enemy'],
    stats: { vigor: 5, instinct: 5, will: 5, ...(overrides.stats ?? {}) },
    resources: { hp: 20, maxHp: 20, stamina: 5, maxStamina: 5, ...(overrides.resources ?? {}) },
    statuses: [],
    zoneId: 'zone-a',
    ...overrides,
  };
}

function makeZones(): ZoneState[] {
  return [
    { id: 'zone-a', roomId: 'r1', name: 'Market Square', tags: [], neighbors: ['zone-b'] },
    { id: 'zone-b', roomId: 'r2', name: 'Back Alley', tags: [], neighbors: ['zone-a'] },
  ];
}

describe('Wave 9 Modules Amend Regressions', () => {
  it('F-049faef2: reusing createDistrictCore and createFactionCognition across engines isolates mutable state', () => {
    const sharedFaction = createFactionCognition({
      factions: [{ factionId: 'watch', entityIds: ['guard'], cohesion: 0.9 }],
    });
    const sharedDistrict = createDistrictCore({
      districts: [
        { id: 'd1', name: 'Dockside', zoneIds: ['zone-a'], tags: [], controllingFaction: 'watch' },
      ],
    });

    const engineA = createTestEngine({
      modules: [statusCore, createCognitionCore(), createEnvironmentCore(), sharedFaction, sharedDistrict],
      entities: [makeEntity('player'), makeEntity('guard', { type: 'npc', tags: ['npc'] })],
      zones: makeZones(),
    });
    const engineB = createTestEngine({
      modules: [statusCore, createCognitionCore(), createEnvironmentCore(), sharedFaction, sharedDistrict],
      entities: [makeEntity('player'), makeEntity('guard', { type: 'npc', tags: ['npc'] })],
      zones: makeZones(),
    });

    modifyDistrictMetric(engineA.world, 'd1', 'alertPressure', 45);
    const cogA = getFactionCognition(engineA.world, 'watch');
    cogA.alertLevel = 70;
    setFactionBelief(cogA, 'player', 'hostile', true, 0.9, 'guard', 1);

    expect(getDistrictState(engineA.world, 'd1')?.alertPressure).toBe(45);
    expect(getDistrictState(engineB.world, 'd1')?.alertPressure).toBe(0);
    expect(getFactionCognition(engineB.world, 'watch').alertLevel).toBe(0);
    expect(getFactionCognition(engineB.world, 'watch').beliefs).toHaveLength(0);
  });

  it('F-074a44b8: formatDistrictInspection includes Commerce and Morale metrics', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCognitionCore(),
        createEnvironmentCore(),
        createFactionCognition({ factions: [] }),
        createDistrictCore({
          districts: [{
            id: 'harbor',
            name: 'Harbor Ward',
            zoneIds: ['zone-a'],
            tags: [],
            baseMetrics: { commerce: 72.5, morale: 38.2 },
          }],
        }),
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    const inspection = inspectDistrict(engine.world, 'harbor')!;
    const text = formatDistrictInspection(inspection);
    expect(text).toContain('Commerce: 72.5');
    expect(text).toContain('Morale: 38.2');
  });

  it('F-0ea3776a: live id-less event.log.compacted records fallback watermark so syncCursorWithCompactions does not double-subtract', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createEnvironmentCore(),
        createWorldTick(),
        createEncounterSpawn({ gameId: 'w9-cursor', encounters: [], entityTemplates: [], zoneTables: {} }),
      ],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    // Populate eventLog and set cursors to 6
    for (let i = 0; i < 6; i++) {
      engine.world.eventLog.push({ id: `e-${i}`, tick: i, type: 'custom.note', payload: {} });
    }
    const wt = engine.world.modules['world-tick'] as { lastEventIndex: number; lastCompactedEventId?: string };
    wt.lastEventIndex = 6;

    // Simulate a live id-less compaction dropping 2 events
    engine.world.eventLog.splice(0, 2);
    const idlessCompact: ResolvedEvent = {
      id: '',
      tick: 5,
      type: 'event.log.compacted',
      payload: { droppedCount: 2, keptCount: 4 },
    };
    engine.world.eventLog.push(idlessCompact);
    engine.store.events.emit(idlessCompact, engine.world);

    expect(wt.lastEventIndex).toBe(4);
    expect(wt.lastCompactedEventId).toBeTruthy();

    // Fallback sync must see the exact same watermark and NOT subtract 2 again
    const synced = syncCursorWithCompactions(engine.world.eventLog, wt.lastEventIndex, wt.lastCompactedEventId);
    expect(synced.changed).toBe(false);
    expect(synced.cursor).toBe(4);
  });

  it('F-9841f721: two distinct id-less compactions at the same tick, index, and droppedCount do not collide', () => {
    const log1: ResolvedEvent[] = [
      { id: 'e-old', tick: 5, type: 'custom.a', payload: {} },
      { id: '', tick: 5, type: 'event.log.compacted', payload: { droppedCount: 2 } },
    ];
    const first = applyCompactionToCursor(5, undefined, 2, '', { event: log1[1], log: log1 });
    expect(first.applied).toBe(true);
    expect(first.cursor).toBe(3);

    // Later, first compaction is dropped and a second id-less compaction lands at index 1 with same tick & droppedCount
    const log2: ResolvedEvent[] = [
      { id: 'e-new', tick: 5, type: 'custom.b', payload: {} },
      { id: '', tick: 5, type: 'event.log.compacted', payload: { droppedCount: 2 } },
    ];
    const second = syncCursorWithCompactions(log2, 4, first.lastCompactedEventId);
    expect(second.changed).toBe(true);
    expect(second.cursor).toBe(2);
    expect(second.lastCompactedEventId).not.toBe(first.lastCompactedEventId);
  });

  it('F-196b88b1: encounterAnchorsChannel validates probability/cooldownTurns bounds and flags conflicting zone anchors', () => {
    const engine = createTestEngine({
      modules: [statusCore],
      entities: [makeEntity('player'), makeEntity('goblin')],
      zones: makeZones(),
    });

    const chan = encounterAnchorsChannel();
    const report = chan.apply(engine, [
      { id: 'bad-prob-nan', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], probability: Number.NaN },
      { id: 'bad-prob-hi', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], probability: 1.5 },
      { id: 'bad-prob-neg', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], probability: -0.1 },
      { id: 'bad-cd-inf', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], cooldownTurns: Number.POSITIVE_INFINITY },
      { id: 'bad-cd-float', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], cooldownTurns: 1.5 },
      { id: 'bad-cd-neg', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], cooldownTurns: -2 },
      { id: 'good-1', zoneId: 'zone-a', encounterType: 'ambush', enemyIds: ['goblin'], probability: 0.4, cooldownTurns: 3 },
      { id: 'conflict-prob', zoneId: 'zone-a', encounterType: 'patrol', enemyIds: ['goblin'], probability: 0.8, cooldownTurns: 3 },
      { id: 'conflict-cd', zoneId: 'zone-a', encounterType: 'patrol', enemyIds: ['goblin'], probability: 0.4, cooldownTurns: 5 },
      { id: 'agree-2', zoneId: 'zone-a', encounterType: 'patrol', enemyIds: ['goblin'], probability: 0.4, cooldownTurns: 3 },
    ]);

    expect(report.applied).toBe(2); // good-1 and agree-2
    expect(report.errors?.length).toBe(8);
    expect(report.errors?.some((e) => e.path.includes('bad-prob-nan'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-cd-inf'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('conflict-prob') && e.message.includes('conflicts'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('conflict-cd') && e.message.includes('conflicts'))).toBe(true);
  });

  it('F-d36c8b91: hazardDefinitionsChannel validates effect payloads, passable enum, and moveCostDelta', () => {
    const engine = createTestEngine({
      modules: [statusCore, createEnvironmentCore()],
      entities: [makeEntity('player')],
      zones: [{ id: 'zone-a', roomId: 'r1', name: 'Pit', tags: [], neighbors: [], hazardRefs: ['valid-h'] }],
    });

    const report = hazardDefinitionsChannel().apply(engine, [
      { id: 'bad-passable', trigger: 'on-enter', passable: 'sometimes', effects: [] },
      { id: 'bad-movecost', trigger: 'on-enter', moveCostDelta: Number.NaN, effects: [] },
      { id: 'bad-dmg', trigger: 'on-enter', effects: [{ kind: 'damage', amount: -5, tickOn: 'turn-end' }] },
      { id: 'bad-status', trigger: 'on-enter', effects: [{ kind: 'status', statusId: '  ', chance: 0.5, stacking: 'refresh' }] },
      { id: 'bad-ignite', trigger: 'on-enter', effects: [{ kind: 'ignite', igniteChance: 2 }] },
      { id: 'bad-burn-tag', trigger: 'on-enter', tags: ['burn:'], effects: [{ kind: 'ignite', igniteChance: 0.5 }] },
      {
        id: 'valid-h',
        trigger: 'on-enter',
        passable: 'flying-only',
        moveCostDelta: 2,
        effects: [{ kind: 'damage', amount: 3, tickOn: 'turn-end' }],
        tags: [],
      },
    ]);

    expect(report.applied).toBe(1);
    expect(report.errors?.some((e) => e.path.includes('bad-passable'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-movecost'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-dmg'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-status'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-ignite'))).toBe(true);
    expect(report.errors?.some((e) => e.path.includes('bad-burn-tag'))).toBe(true);
  });

  it('F-2df52dba: tickDistrictEconomy and applyEconomyShift guard missing or invalid supply categories', () => {
    const base = createDistrictEconomy('fantasy');
    const partial: DistrictEconomy = {
      ...base,
      supplies: {
        medicine: base.supplies.medicine,
      } as DistrictEconomy['supplies'],
    };

    const ticked = tickDistrictEconomy(partial, 50, 50, 1);
    expect(ticked.supplies.weapons.level).toBe(base.baseline?.weapons ?? 50);
    expect(ticked.supplies.medicine.level).toBeTypeOf('number');

    const shiftedMissing = applyEconomyShift(partial, {
      districtId: 'd1',
      category: 'weapons',
      delta: -10,
      cause: 'raid',
    });
    expect(shiftedMissing.supplies.weapons.level).toBe((base.baseline?.weapons ?? 50) - 10);

    const shiftedInvalid = applyEconomyShift(partial, {
      districtId: 'd1',
      category: 'unobtanium' as never,
      delta: 10,
      cause: 'typo',
    });
    expect(shiftedInvalid).toBe(partial);
  });

  it('F-3f52cf34 & F-5c289637: dialogue-core surfaces failing condition reasons, choice diagnostics, validates effects, and lists supported effect types', () => {
    const dlg: DialogueDefinition = {
      id: 'broker-talk',
      speakers: ['broker'],
      entryNodeId: 'entry',
      nodes: {
        entry: {
          id: 'entry',
          speaker: 'Broker',
          text: 'Speak.',
          choices: [
            {
              id: 'secret-deal',
              text: 'Ask about the vault',
              condition: { type: 'has-flag', params: { id: 'vault_key' } },
              nextNodeId: 'done',
            },
            {
              id: 'bad-effects',
              text: 'Test bad effects',
              nextNodeId: 'done',
              effects: [
                { type: 'set-global', params: { key: '', value: true } },
                { type: 'leverage-adjust', params: { currency: 'favor', delta: Number.NaN } },
                { type: 'reputation-adjust', params: { factionId: 'guild', delta: Number.POSITIVE_INFINITY } },
                { type: 'bogus-effect', params: {} },
              ],
            },
          ],
        },
        done: { id: 'done', speaker: 'Broker', text: 'Farewell.' },
      },
    };

    const engine = createTestEngine({
      modules: [statusCore, createDialogueCore([dlg])],
      entities: [makeEntity('player'), makeEntity('broker', { type: 'npc', tags: ['npc'], name: 'Broker' })],
      zones: makeZones(),
    });

    engine.submitAction('speak', { targetIds: ['broker'] });

    // Locked choice preserves prefix and explains why
    const lockedEvents = engine.submitAction('choose', { parameters: { choiceId: 'secret-deal' } });
    const lockedRej = lockedEvents.find((e) => e.type === 'action.rejected');
    expect(String(lockedRej?.payload.reason)).toMatch(/^choice condition not met: /);
    expect(String(lockedRej?.payload.reason)).toContain('vault_key');

    // Invalid choiceId echoes submitted choiceId
    const badIdEvents = engine.submitAction('choose', { parameters: { choiceId: 'missing-id' } });
    const badIdRej = badIdEvents.find((e) => e.type === 'action.rejected');
    expect(String(badIdRej?.payload.reason)).toMatch(/^invalid choice: /);
    expect(String(badIdRej?.payload.reason)).toContain('missing-id');

    // Invalid choiceIndex echoes index and valid range
    const badIdxEvents = engine.submitAction('choose', { parameters: { choiceIndex: 7 } });
    const badIdxRej = badIdxEvents.find((e) => e.type === 'action.rejected');
    expect(String(badIdxRej?.payload.reason)).toMatch(/^invalid choice: /);
    expect(String(badIdxRej?.payload.reason)).toContain('7');
    expect(String(badIdxRej?.payload.reason)).toContain('0..0');

    // Malformed effects do not corrupt globals and emit dialogue.effect.unknown with updated supported list
    const effectEvents = engine.submitAction('choose', { parameters: { choiceId: 'bad-effects' } });
    const unknowns = effectEvents.filter((e) => e.type === 'dialogue.effect.unknown');
    expect(unknowns).toHaveLength(4);
    expect(engine.world.globals['']).toBeUndefined();
    expect(engine.world.globals['undefined']).toBeUndefined();
    expect(engine.world.globals['reputation_guild']).toBeUndefined();
    const bogus = unknowns.find((e) => e.payload.effectType === 'bogus-effect');
    expect(String(bogus?.payload.reason)).toContain('set-global');
    expect(String(bogus?.payload.reason)).toContain('leverage-adjust');
    expect(String(bogus?.payload.reason)).toContain('reputation-adjust');
  });

  it('F-5bf2e75a: runWorldTick exposes error detail on WorldTickResult when tickWorld throws', () => {
    const engine = createTestEngine({
      modules: [statusCore, createWorldTick()],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });
    engine.world.globals[HEAT_KEY] = 15;
    engine.world.modules['world-tick'] = { pressures: 42 }; // triggers throw

    const log = vi.fn();
    const result = runWorldTick(engine, { log });
    expect(result.ok).toBe(false);
    expect(typeof result.error).toBe('string');
    expect(result.error!.length).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('F-637d5f98: environment-core attaches namespace on mutation and prunes stalled/non-finite decay timers', () => {
    const engine = createTestEngine({
      modules: [statusCore],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    // Namespace absent initially
    expect(engine.world.modules['environment-core']).toBeUndefined();

    setZoneProperty(engine.world, 'zone-a', 'noise', 5);
    expect(engine.world.modules['environment-core']).toBeDefined();
    expect(getZoneProperty(engine.world, 'zone-a', 'noise')).toBe(5);

    modifyZoneProperty(engine.world, 'zone-a', 'noise', 3);
    expect(getZoneProperty(engine.world, 'zone-a', 'noise')).toBe(8);

    // Inject stalled/non-finite decay timers
    const env = engine.world.modules['environment-core'] as {
      dynamics: Record<string, Record<string, number>>;
      decays: Array<{ zoneId: string; property: string; rate: number; baseline: number }>;
      hazardLog: unknown[];
    };
    env.dynamics['zone-a'].corrupted = Number.NaN;
    env.decays.push(
      { zoneId: 'zone-a', property: 'noise', rate: 0, baseline: 0 },
      { zoneId: 'zone-a', property: 'noise', rate: -2, baseline: 0 },
      { zoneId: 'zone-a', property: 'noise', rate: Number.NaN, baseline: 0 },
      { zoneId: 'zone-a', property: 'corrupted', rate: 1, baseline: 5 },
    );

    processEnvironmentDecays(engine.world);
    expect(env.decays).toHaveLength(0);
    expect(getZoneProperty(engine.world, 'zone-a', 'corrupted')).toBe(5);
    expect(getHazardLog(engine.world)).toEqual([]);
  });

  it('F-772e286e, F-8a1e8f49, F-b9cb2ffa: review modules attach missing namespaces, resolve actor names, fix cleanse category, and support ascii formatting', () => {
    const cleanse: AbilityDefinition = {
      id: 'purify',
      name: 'Purify',
      verb: 'use-ability',
      tags: ['cleanse'],
      costs: [{ resourceId: 'stamina', amount: 1 }],
      target: { type: 'self' },
      checks: [],
      effects: [{ type: 'remove-status', target: 'actor', params: { statusId: 'poisoned' } }],
      cooldown: 1,
    };
    const gated: AbilityDefinition = {
      id: 'gated',
      name: 'Gated Spell',
      verb: 'use-ability',
      tags: ['magic'],
      requirements: [{ type: 'has-tag', params: { tag: 'mage' } }],
      costs: [],
      target: { type: 'self' },
      checks: [],
      effects: [],
      cooldown: 0,
    };

    const review = createCombatReview({ baseFormulas: { hitChance: () => 95, damage: () => 4 } });
    const engine = createTestEngine({
      modules: [
        statusCore,
        createCombatCore(review.explain({ hitChance: () => 95, damage: () => 4 })),
        review.module,
        createAbilityCore({ abilities: [cleanse, gated] }),
        createAbilityReview(),
      ],
      entities: [
        makeEntity('player', { name: 'Captain Wren' }),
        makeEntity('goblin', { name: 'Goblin Scout' }),
      ],
      zones: makeZones(),
    });

    // Simulate deserialized world missing review namespaces (F-8a1e8f49)
    delete engine.world.modules['combat-review'];
    delete engine.world.modules['ability-review'];

    engine.submitAction('attack', { targetIds: ['goblin'] });
    const combatTraces = getReviewTraces(engine.world);
    expect(combatTraces).toHaveLength(1);
    expect(combatTraces[0].summary).not.toContain('\u2192');
    const combatAscii = formatCombatTrace(combatTraces[0], { ascii: true });
    expect(combatAscii).not.toContain('\u2192');
    expect(combatAscii).not.toContain('\u2264');
    expect(combatAscii).toContain('->');

    // Cleanse ability trace should be categorized as defensive (F-b9cb2ffa) and persist (F-8a1e8f49)
    applyStatus(engine.world.entities.player, 'poisoned', 0, { duration: 3 });
    engine.submitAction('use-ability', { parameters: { abilityId: 'purify' } });
    // Rejected ability should resolve actorName to 'Captain Wren' (F-b9cb2ffa)
    engine.submitAction('use-ability', { parameters: { abilityId: 'gated' } });

    const abilityTraces = getAbilityTraces(engine.world);
    expect(abilityTraces).toHaveLength(2);
    const cleanseText = formatAbilityTrace(abilityTraces[0], { ascii: true });
    expect(cleanseText).toContain('[defensive]');
    expect(cleanseText).not.toContain('\u2192');
    expect(cleanseText).toContain('->');
    expect(abilityTraces[1].actorName).toBe('Captain Wren');

    // Faction inspection ASCII mode (F-772e286e)
    const factionText = formatFactionInspection(
      {
        id: 'watch',
        members: ['guard'],
        beliefs: [],
        alertLevel: 10,
        cohesion: 0.8,
        recentRumors: [{
          id: 'r1',
          sourceEntityId: 'guard',
          targetFactionId: 'watch',
          subject: 'player',
          key: 'hostile',
          value: true,
          confidence: 0.8,
          distortion: 0.1,
          originTick: 1,
          hops: 1,
        }],
      },
      { ascii: true },
    );
    expect(factionText).not.toContain('\u2192');
    expect(factionText).toContain('guard -> player.hostile');
  });

  it('F-864f802c: summarizeAbilityPack populates targetType and formatAbilityPackMarkdown renders it', () => {
    const abilities: AbilityDefinition[] = [
      {
        id: 'slash',
        name: 'Slash',
        verb: 'use-ability',
        tags: ['damage'],
        costs: [{ resourceId: 'stamina', amount: 2 }],
        target: { type: 'single' },
        checks: [],
        effects: [{ type: 'damage', target: 'target', params: { amount: 5 } }],
        cooldown: 2,
      },
    ];
    const summary = summarizeAbilityPack('fantasy', abilities);
    expect(summary.abilitiesByCooldown[0].targetType).toBe('single');
    const md = formatAbilityPackMarkdown(summary);
    expect(md).toContain('| Slash | 2 | single |');
  });

  it('F-a0a373fc: simulation-inspector handles partial faction-cognition and ability-core namespaces safely', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCognitionCore()],
      entities: [makeEntity('player'), makeEntity('guard', { type: 'npc', ai: { profileId: 'default', goals: [], fears: [], alertLevel: 0, knowledge: {} } })],
      zones: makeZones(),
    });
    engine.world.modules['faction-cognition'] = {} as never;
    engine.world.modules['ability-core'] = {} as never;

    expect(inspectAllFactions(engine.world)).toEqual({});
    const entityInsp = inspectEntity(engine.world, 'guard');
    expect(entityInsp).not.toBeNull();
    expect(entityInsp!.abilityState.cooldowns).toEqual({});
    expect(entityInsp!.abilityState.useCounts).toEqual({});
  });

  it('F-aaa82923: progression-core validates currency bounds, entity existence, and unknown effect types', () => {
    const tree: ProgressionTreeDefinition = {
      id: 'craft',
      name: 'Craft',
      currency: 'xp',
      nodes: [{
        id: 'mystery',
        name: 'Mystery Node',
        cost: 10,
        effects: [{ type: 'unregistered-magic', params: {} }],
      }],
    };
    const engine = createTestEngine({
      modules: [createProgressionCore({ trees: [tree] })],
      entities: [makeEntity('player')],
      zones: makeZones(),
    });

    expect(() => addCurrency(engine.world, 'player', 'xp', -5, 0)).toThrow(RangeError);
    expect(() => addCurrency(engine.world, 'player', 'xp', Number.NaN, 0)).toThrow(RangeError);
    expect(() => addCurrency(engine.world, 'player', 'xp', Number.POSITIVE_INFINITY, 0)).toThrow(RangeError);

    addCurrency(engine.world, 'player', 'xp', 20, 0);
    expect(spendCurrency(engine.world, 'player', 'xp', -100)).toBe(false);
    expect(spendCurrency(engine.world, 'player', 'xp', Number.NaN)).toBe(false);
    expect(getCurrency(engine.world, 'player', 'xp')).toBe(20);

    // Missing entity cannot unlock or debit currency
    addCurrency(engine.world, 'ghost', 'xp', 50, 0);
    const ghostRes = unlockNode(engine.world, 'ghost', 'craft', 'mystery', new Map([[tree.id, tree]]), {}, 1);
    expect(ghostRes.success).toBe(false);
    expect(ghostRes.reason).toContain('entity not found');
    expect(getCurrency(engine.world, 'ghost', 'xp')).toBe(50);
    expect(isNodeUnlocked(engine.world, 'ghost', 'craft', 'mystery')).toBe(false);

    // Unregistered effect emits progression.effect.unknown via unlock verb
    const events = engine.submitAction('unlock', { parameters: { treeId: 'craft', nodeId: 'mystery' } });
    expect(events.some((e) => e.type === 'progression.node.unlocked')).toBe(true);
    const unknownEvt = events.find((e) => e.type === 'progression.effect.unknown');
    expect(unknownEvt).toBeDefined();
    expect(unknownEvt?.payload.effectType).toBe('unregistered-magic');
  });

  it('F-afce90a5: inventory-core useHandler removes the intended item even when effect mutates actor.inventory', () => {
    const engine = createTestEngine({
      modules: [
        createInventoryCore([{
          itemId: 'scroll',
          use: (_action, world) => {
            // Prepend a new item before 'scroll' shifts indices!
            world.entities.player.inventory!.unshift('conjured-gem');
            return [];
          },
        }]),
      ],
      entities: [makeEntity('player', { inventory: ['dagger', 'scroll', 'ration'] })],
      zones: makeZones(),
    });

    engine.submitAction('use', { toolId: 'scroll' });
    expect(engine.world.entities.player.inventory).toEqual(['conjured-gem', 'dagger', 'ration']);
  });

  it('F-ecdf84a7: all 6 verb modules stamp payload.verb on action.rejected events', () => {
    const engine = createTestEngine({
      modules: [
        statusCore,
        createAbilityCore({ abilities: [] }),
        createCombatCore(),
        createCombatTactics(),
        createInventoryCore(),
        createTradeCore(),
        createTraversalCore(),
      ],
      entities: [makeEntity('player', { resources: { hp: 20, maxHp: 20, stamina: 0, maxStamina: 5 } })],
      zones: makeZones(),
    });

    const cases: Array<[string, Record<string, unknown>]> = [
      ['use-ability', {}],
      ['attack', {}],
      ['guard', {}],
      ['disengage', {}],
      ['brace', {}],
      ['reposition', {}],
      ['use', {}],
      ['sell', {}],
      ['buy', {}],
      ['move', {}],
      ['inspect', { targetIds: ['nonexistent'] }],
    ];

    for (const [verb, opts] of cases) {
      const events = engine.submitAction(verb, opts);
      const rej = events.find((e) => e.type === 'action.rejected');
      expect(rej, `expected action.rejected for ${verb}`).toBeDefined();
      expect(rej?.payload.verb).toBe(verb);
    }
  });

  it('F-fcc2ccfc: getPartyState deduplicates malformed-companion warnings per world', () => {
    const engineA = createTestEngine({ modules: [statusCore], entities: [], zones: [] });
    const engineB = createTestEngine({ modules: [statusCore], entities: [], zones: [] });
    const badState = {
      companions: [
        { npcId: 'mira', role: 'muscle', joinedAtTick: 0, abilityTags: [], morale: 70, active: true },
      ],
      maxSize: 3,
      cohesion: 70,
    };
    engineA.world.modules['companion-core'] = structuredClone(badState);
    engineB.world.modules['companion-core'] = structuredClone(badState);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getPartyState(engineA.world);
      getPartyState(engineA.world);
      getPartyState(engineA.world);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // A separate world still surfaces its own warning once
      getPartyState(engineB.world);
      getPartyState(engineB.world);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
