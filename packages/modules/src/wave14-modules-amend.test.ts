import { describe, it, expect } from 'vitest';
import {
  createTestEngine,
  PresentationChannels,
  type EntityState,
  type ResolvedEvent,
  type WorldState,
} from '@ai-rpg-engine/core';
import type { AbilityDefinition, ProgressionTreeDefinition } from '@ai-rpg-engine/content-schema';
import {
  createNarrativeAuthority,
  recordPresentation,
  revealTruth,
  type NarrativeAuthorityState,
} from './narrative-authority.js';
import { applyCompactionToCursor } from './event-cursor.js';
import {
  createDistrictEconomy,
  isBlackMarketCondition,
  tickDistrictEconomy,
  applyEconomyShift,
  deriveEconomyDescriptor,
  formatEconomyForDirector,
  formatAllDistrictEconomiesForDirector,
} from './economy-core.js';
import { hazardDefinitionsChannel } from './intake-channels.js';
import { createProgressionCore, addCurrency } from './progression-core.js';
import {
  adjustLeverage,
  formatLeverageForDirector,
  type LeverageState,
} from './player-leverage.js';
import { createAbilityCore } from './ability-core.js';
import { createAbilityReview, getAbilityTraces, formatAbilityTrace } from './ability-review.js';
import { createTraversalCore } from './traversal-core.js';
import { createCombatCore } from './combat-core.js';
import { createCombatTactics } from './combat-tactics.js';
import { statusCore } from './status-core.js';
import {
  analyzeEncounter,
  formatEncounterForDirector,
  type EncounterDefinition,
} from './combat-roles.js';
import {
  buildEncounterDetail,
  formatEncounterDetailForDirector,
  formatBossProfileForDirector,
  formatCombatSummaryForDirector,
  formatAuditForDirector,
  summarizeCombatContent,
  auditProjectCombat,
} from './combat-summary.js';
import {
  buildNpcProfile,
  formatNpcProfileForDirector,
  formatNpcPeopleForDirector,
  formatObligationsForDirector,
  type NpcObligationLedger,
} from './npc-agency.js';
import {
  createFactionCognition,
  getFactionCognition,
  setFactionBelief,
} from './faction-cognition.js';
import { createCognitionCore } from './cognition-core.js';
import { inspectFaction, formatFactionInspection } from './simulation-inspector.js';
import { formatArcForDirector, type ArcSnapshot } from './arc-detection.js';
import { formatAbilityDecision, type AbilityDecision } from './ability-intent.js';
import { formatCombatDecision, type CombatDecision } from './combat-intent.js';
import { formatUnifiedDecision, type UnifiedDecision } from './unified-decision.js';
import {
  formatDistrictForDirector,
  formatAllDistrictsForDirector,
  computeDistrictMood,
  computeDistrictModifiers,
} from './district-mood.js';
import { createEnvironmentCore } from './environment-core.js';
import { createDistrictCore, getDistrictState, getDistrictDefinition } from './district-core.js';
import { formatPartyForDirector, type PartyState } from './companion-core.js';
import { formatFactionProfilesForDirector, type FactionProfile } from './faction-agency.js';
import { formatStrategicMapForDirector, type StrategicMap } from './strategic-map.js';
import { formatMaterialsForDirector, type MaterialInventory } from './crafting-core.js';
import {
  formatRecipeForDirector,
  formatAvailableRecipesForDirector,
  type CraftingRecipe,
} from './crafting-recipes.js';
import { formatRumorForDirector, type PlayerRumor } from './player-rumor.js';
import { formatTitlesForDirector, grantTitle } from './player-titles.js';
import { formatFalloutForDirector, type PressureFallout } from './pressure-resolution.js';
import {
  formatOpportunityFalloutForDirector,
  type OpportunityFallout,
} from './opportunity-resolution.js';
import {
  summarizeAbilityPack,
  formatAbilityPackMarkdown,
  auditAbilityBalance,
  compareAbilityPacks,
  formatPackComparisonMarkdown,
} from './ability-summary.js';
import { createWorldTick, runWorldTick } from './world-tick.js';

const ASCII_ONLY = /^[\x00-\x7F]*$/;

function makeEntity(overrides: Partial<EntityState> = {}): EntityState {
  return {
    id: 'player',
    blueprintId: 'player',
    type: 'player',
    name: 'Captain Wren',
    tags: ['player'],
    stats: { vigor: 5, instinct: 5, will: 5 },
    resources: { hp: 20, maxHp: 20, stamina: 5 },
    statuses: [],
    zoneId: 'zone-a',
    ...overrides,
  };
}

describe('Wave 14 modules amend regressions', () => {
  // -------------------------------------------------------------------------
  // F-df33ce03 & F-35fb6765: narrative-authority attach-on-write + caps
  // -------------------------------------------------------------------------
  it('F-df33ce03: attaches per-world narrative-authority state when missing without contaminating defaultState', () => {
    const channels = new PresentationChannels();
    const mod = createNarrativeAuthority(channels);

    const engineA = createTestEngine({
      modules: [mod],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    // Simulate a deserialized save predating narrative-authority
    delete engineA.world.modules['narrative-authority'];

    engineA.store.emitEvent('test.ping', { ok: true }, { actorId: 'player' });
    const attachedA = engineA.world.modules['narrative-authority'] as NarrativeAuthorityState | undefined;
    expect(attachedA).toBeDefined();
    expect(attachedA!.objectiveLog.length).toBe(1);

    // A second engine sharing the same module descriptor must start clean
    const engineB = createTestEngine({
      modules: [mod],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    const stateB = engineB.world.modules['narrative-authority'] as NarrativeAuthorityState;
    expect(stateB.objectiveLog).toHaveLength(0);
  });

  it('F-35fb6765: bounds presentedLog, contradictions, and revealedTruths ring buffers', () => {
    const state: NarrativeAuthorityState = {
      objectiveLog: [],
      presentedLog: [],
      contradictions: [],
      revealedTruths: [],
    };

    for (let i = 0; i < 600; i++) {
      const obj: ResolvedEvent = {
        id: `ev-${i}`,
        tick: i,
        type: 'world.note',
        payload: { real: i },
      };
      recordPresentation(state, obj, [{
        ...obj,
        payload: { real: i, lied: true },
        _channel: 'narrator',
        _filtered: true,
      }]);
    }

    expect(state.presentedLog.length).toBe(500);
    expect(state.presentedLog[0].id).toBe('ev-100');
    expect(state.contradictions.length).toBe(200);
    expect(state.contradictions[0].eventId).toBe('ev-400');

    // Reveal more than custom cap to verify revealedTruths bounding too
    for (let i = 400; i < 420; i++) {
      revealTruth(state, `ev-${i}`, i, { maxRevealedTruths: 5 });
    }
    expect(state.revealedTruths.length).toBe(5);
    expect(state.revealedTruths).toEqual(['ev-415', 'ev-416', 'ev-417', 'ev-418', 'ev-419']);
  });

  // -------------------------------------------------------------------------
  // F-ca5cf1f5: event-cursor :live:<n> normalization on post-append redelivery
  // -------------------------------------------------------------------------
  it('F-ca5cf1f5: deduplicates id-less compaction processed pre-append then re-delivered post-append without colliding distinct un-logged events', () => {
    const log: ResolvedEvent[] = [
      { id: 'e-1', tick: 1, type: 'a', payload: {} },
    ];
    const compactEv: ResolvedEvent = {
      id: '',
      tick: 2,
      type: 'event.log.compacted',
      payload: { droppedCount: 10 },
    };

    // 1. Pre-append live delivery (not in log yet -> stores :live:1)
    const first = applyCompactionToCursor(25, undefined, 10, undefined, { event: compactEv, log });
    expect(first.applied).toBe(true);
    expect(first.cursor).toBe(15);
    expect(first.lastCompactedEventId).toContain(':live:');

    // 2. Append the exact same compaction event to log and re-deliver post-append
    log.push(compactEv);
    const redelivery = applyCompactionToCursor(
      first.cursor,
      first.lastCompactedEventId,
      10,
      undefined,
      { event: compactEv, log },
    );
    expect(redelivery.applied).toBe(false);
    expect(redelivery.cursor).toBe(15);

    // 3. Distinct un-logged id-less compaction events with identical (tick, droppedCount) must NOT collide
    const log2: ResolvedEvent[] = [];
    const evA: ResolvedEvent = { id: '', tick: 5, type: 'event.log.compacted', payload: { droppedCount: 4 } };
    const evB: ResolvedEvent = { id: '', tick: 5, type: 'event.log.compacted', payload: { droppedCount: 4 } };
    const rA = applyCompactionToCursor(20, undefined, 4, undefined, { event: evA, log: log2 });
    const rB = applyCompactionToCursor(rA.cursor, rA.lastCompactedEventId, 4, undefined, { event: evB, log: log2 });
    expect(rA.applied).toBe(true);
    expect(rB.applied).toBe(true);
    expect(rB.cursor).toBe(12);
  });

  // -------------------------------------------------------------------------
  // F-caac9e5c: economy-core NaN / non-finite guards
  // -------------------------------------------------------------------------
  it('F-caac9e5c: guards economy-core against NaN and Infinity in supplies, shifts, commerce, and stability', () => {
    const econ = createDistrictEconomy('fantasy');
    econ.supplies.contraband.level = Number.NaN;
    econ.supplies.medicine.level = Number.NaN;
    econ.tradeVolume = Number.NaN;

    // Contraband baseline is 50 (> 30) so NaN contraband level falls back to finite baseline -> true
    expect(isBlackMarketCondition(econ)).toBe(true);

    // Non-finite shift delta is ignored without NaN poisoning
    const afterBadShift = applyEconomyShift(econ, {
      districtId: 'd1',
      category: 'food',
      delta: Number.NaN,
      cause: 'corrupt',
    });
    expect(Number.isFinite(afterBadShift.supplies.food.level)).toBe(true);

    // Finite shift on a NaN supply recovers via finite fallback
    const afterGoodShift = applyEconomyShift(econ, {
      districtId: 'd1',
      category: 'medicine',
      delta: -5,
      cause: 'plague',
    });
    expect(Number.isFinite(afterGoodShift.supplies.medicine.level)).toBe(true);

    // Non-finite commerce/stability never poison ticked economy
    const ticked = tickDistrictEconomy(econ, Number.NaN, Number.POSITIVE_INFINITY, 3);
    expect(Number.isFinite(ticked.tradeVolume)).toBe(true);
    for (const s of Object.values(ticked.supplies)) {
      expect(Number.isFinite(s.level)).toBe(true);
    }
  });

  // -------------------------------------------------------------------------
  // F-4e67c08c: intake-channels weatherConditions and immuneTags validation
  // -------------------------------------------------------------------------
  it('F-4e67c08c: rejects non-string weatherConditions and immuneTags in hazardDefinitionsChannel', () => {
    const engine = createTestEngine({
      modules: [],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    const channel = hazardDefinitionsChannel();

    const bad = channel.apply(
      engine,
      [
        {
          id: 'acid-fog',
          name: 'Acid Fog',
          trigger: 'on-enter',
          effects: [{ kind: 'damage', amount: 2, tickOn: 'turn-start' }],
          weatherConditions: ['rain', 42],
          immuneTags: ['sealed', null],
        },
      ],
    );
    expect(bad.applied).toBe(0);
    expect(bad.errors?.some((e) => e.path.endsWith('.weatherConditions'))).toBe(true);
    expect(bad.errors?.some((e) => e.path.endsWith('.immuneTags'))).toBe(true);

    const good = channel.apply(
      engine,
      [
        {
          id: 'acid-fog',
          name: 'Acid Fog',
          trigger: 'on-enter',
          effects: [{ kind: 'damage', amount: 2, tickOn: 'turn-start' }],
          weatherConditions: ['rain'],
          immuneTags: ['sealed'],
        },
      ],
    );
    expect(good.applied).toBe(1);
    expect(good.errors).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // F-a4c641c2: progression-core params & finite amount guards
  // -------------------------------------------------------------------------
  it('F-a4c641c2: ignores malformed params, string amounts, and Infinity in defaultStatBoost/defaultResourceBoost', () => {
    const tree: ProgressionTreeDefinition = {
      id: 'combat',
      name: 'Combat',
      currency: 'xp',
      nodes: [
        {
          id: 'bad-node',
          name: 'Bad Node',
          cost: 5,
          effects: [
            { type: 'stat-boost', params: { stat: 'vigor', amount: '5' as unknown as number } },
            { type: 'stat-boost', params: { stat: 'vigor', amount: Number.POSITIVE_INFINITY } },
            { type: 'resource-boost', params: null as unknown as Record<string, number> },
            { type: 'resource-boost', params: { resource: 'hp', amount: Number.NaN } },
          ],
        },
        {
          id: 'good-node',
          name: 'Good Node',
          cost: 5,
          effects: [
            { type: 'stat-boost', params: { stat: 'vigor', amount: 2 } },
            { type: 'resource-boost', params: { resource: 'hp', amount: 5 } },
          ],
        },
      ],
    };

    const engine = createTestEngine({
      modules: [createProgressionCore({ trees: [tree] })],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    addCurrency(engine.world, 'player', 'xp', 20, 0);

    engine.submitAction('unlock', { parameters: { treeId: 'combat', nodeId: 'bad-node' } });
    expect(engine.world.entities.player.stats.vigor).toBe(5);
    expect(engine.world.entities.player.resources.hp).toBe(20);

    engine.submitAction('unlock', { parameters: { treeId: 'combat', nodeId: 'good-node' } });
    expect(engine.world.entities.player.stats.vigor).toBe(7);
    expect(engine.world.entities.player.resources.hp).toBe(25);
  });

  // -------------------------------------------------------------------------
  // F-d06070d7: player-leverage clamped bar width and NaN-safe adjustLeverage
  // -------------------------------------------------------------------------
  it('F-d06070d7: clamps out-of-range and NaN leverage values in formatLeverageForDirector and adjustLeverage', () => {
    const malformed: LeverageState = {
      favor: Number.NaN,
      debt: -50,
      blackmail: 250,
      influence: Number.POSITIVE_INFINITY,
      heat: 40,
      legitimacy: 100,
    };
    const out = formatLeverageForDirector(malformed);
    expect(out).toContain('PLAYER LEVERAGE');
    expect(out).not.toContain('NaN');

    const adjustedNaN = adjustLeverage({ 'leverage.favor': 25 }, 'favor', Number.NaN);
    expect(adjustedNaN['leverage.favor']).toBe(25);
    const adjustedInf = adjustLeverage({ 'leverage.favor': 25 }, 'favor', Number.POSITIVE_INFINITY);
    expect(adjustedInf['leverage.favor']).toBe(25);
  });

  // -------------------------------------------------------------------------
  // F-09002450: human-readable ability requirement rejections
  // -------------------------------------------------------------------------
  it('F-09002450: formats has-tag and not-tag requirement rejections without raw JSON', () => {
    const abilities: AbilityDefinition[] = [
      {
        id: 'arc-bolt',
        name: 'Arc Bolt',
        verb: 'use-ability',
        tags: ['damage'],
        target: { type: 'self' },
        requirements: [{ type: 'has-tag', params: { tag: 'arcane' } }],
        effects: [],
      },
      {
        id: 'battle-cry',
        name: 'Battle Cry',
        verb: 'use-ability',
        tags: ['buff'],
        target: { type: 'self' },
        requirements: [{ type: 'not-tag', params: { tag: 'silenced' } }],
        effects: [],
      },
    ];
    const engine = createTestEngine({
      modules: [statusCore, createAbilityCore({ abilities })],
      entities: [makeEntity({ tags: ['player', 'silenced'] })],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });

    const ev1 = engine.submitAction('use-ability', { parameters: { abilityId: 'arc-bolt' } });
    const rej1 = ev1.find((e) => e.type === 'ability.rejected');
    expect(rej1?.payload.reason).toBe('missing requirement: requires tag "arcane"');

    const ev2 = engine.submitAction('use-ability', { parameters: { abilityId: 'battle-cry' } });
    const rej2 = ev2.find((e) => e.type === 'ability.rejected');
    expect(rej2?.payload.reason).toBe('missing requirement: must not have tag "silenced"');
  });

  // -------------------------------------------------------------------------
  // F-c5e5db09: traversal-core unreachable move lists valid exits
  // -------------------------------------------------------------------------
  it('F-c5e5db09: includes valid exits (or no exits available) when move cannot reach target', () => {
    const engine = createTestEngine({
      modules: [createTraversalCore()],
      entities: [makeEntity()],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: ['zone-b', 'zone-c'] },
        { id: 'zone-b', roomId: 'r', name: 'Zone B', tags: [], neighbors: [] },
        { id: 'zone-c', roomId: 'r', name: 'Zone C', tags: [], neighbors: [] },
        { id: 'zone-d', roomId: 'r', name: 'Zone D', tags: [], neighbors: [] },
      ],
    });

    const evWithExits = engine.submitAction('move', { targetIds: ['zone-d'] });
    expect(evWithExits[0].payload.reason).toBe(
      'cannot reach zone-d from zone-a (valid exits: zone-b, zone-c)',
    );

    // Move to dead-end zone-b and try unreachable move
    engine.submitAction('move', { targetIds: ['zone-b'] });
    const evNoExits = engine.submitAction('move', { targetIds: ['zone-d'] });
    expect(evNoExits[0].payload.reason).toBe(
      'cannot reach zone-d from zone-b (no exits available)',
    );
  });

  // -------------------------------------------------------------------------
  // F-c7618479: enriched stamina and cross-zone combat rejections
  // -------------------------------------------------------------------------
  it('F-c7618479: includes required vs available stamina in all 5 handlers and zone IDs on cross-zone attack', () => {
    const engine = createTestEngine({
      modules: [statusCore, createCombatCore(), createCombatTactics()],
      entities: [
        makeEntity({ resources: { hp: 20, maxHp: 20, stamina: 0 }, zoneId: 'zone-a' }),
        makeEntity({ id: 'foe-near', name: 'Raider', type: 'enemy', tags: ['enemy'], zoneId: 'zone-a' }),
        makeEntity({ id: 'foe-far', name: 'Archer', type: 'enemy', tags: ['enemy'], zoneId: 'zone-b' }),
      ],
      zones: [
        { id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: ['zone-b'] },
        { id: 'zone-b', roomId: 'r', name: 'Zone B', tags: [], neighbors: ['zone-a'] },
      ],
    });

    const crossZone = engine.submitAction('attack', { targetIds: ['foe-far'] });
    expect(crossZone[0].payload.reason).toBe(
      'target not in same zone (attacker in zone-a, target in zone-b)',
    );

    for (const [verb, targetIds] of [
      ['attack', ['foe-near']],
      ['guard', undefined],
      ['disengage', undefined],
      ['brace', undefined],
      ['reposition', undefined],
    ] as const) {
      const evs = engine.submitAction(verb, targetIds ? { targetIds: [...targetIds] } : {});
      const rej = evs.find((e) => e.type === 'action.rejected');
      expect(rej?.payload.reason).toBe('not enough stamina (need 1, have 0)');
    }
  });

  // -------------------------------------------------------------------------
  // F-c516cceb: display names in encounter, NPC goal, and faction readouts
  // -------------------------------------------------------------------------
  it('F-c516cceb: resolves display names alongside IDs in encounter, NPC goal, and faction readouts', () => {
    const player = makeEntity({ id: 'player', name: 'Captain Wren' });
    const enemy = makeEntity({
      id: 'goblin-1',
      name: 'Mossback Scout',
      type: 'enemy',
      tags: ['enemy', 'role:skirmisher'],
    });
    const encounter: EncounterDefinition = {
      id: 'ambush-1',
      name: 'Roadside Ambush',
      participants: [{ entityId: 'goblin-1' }],
    };

    const analysis = analyzeEncounter(encounter, { player, 'goblin-1': enemy }, player);
    expect(formatEncounterForDirector(analysis)).toContain('Mossback Scout (goblin-1)');

    const detail = buildEncounterDetail(encounter, { player, 'goblin-1': enemy }, player);
    expect(formatEncounterDetailForDirector(detail)).toContain('Mossback Scout (goblin-1)');

    // NPC profile goal target display name + faction member display name
    const engine = createTestEngine({
      modules: [
        createCognitionCore(),
        createFactionCognition({
          factions: [{ factionId: 'watch', entityIds: ['guard-1'], cohesion: 0.8 }],
        }),
      ],
      entities: [
        player,
        makeEntity({
          id: 'guard-1',
          name: 'Sergeant Hale',
          type: 'npc',
          tags: ['named'],
          ai: { profileId: 'guard', goals: [], fears: [], alertLevel: 0, knowledge: {} },
        }),
      ],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    const fCog = getFactionCognition(engine.world, 'watch');
    setFactionBelief(fCog, 'player', 'suspicious', true, 0.8, 'guard-1', 0);

    const factionInsp = inspectFaction(engine.world, 'watch')!;
    expect(formatFactionInspection(factionInsp)).toContain('Sergeant Hale (guard-1)');

    const npcProfile = buildNpcProfile(engine.world, 'guard-1', 'player', [], []);
    npcProfile.goals = [{
      id: 'g1',
      label: 'Warn an ally',
      priority: 0.75,
      verb: 'warn',
      targetEntityId: 'player',
      targetEntityName: 'Captain Wren',
      reason: 'trusts player',
    }];
    expect(formatNpcProfileForDirector(npcProfile)).toContain('Captain Wren (player)');
  });

  // -------------------------------------------------------------------------
  // F-8bc6e309: optional { ascii: true } across sibling formatters
  // -------------------------------------------------------------------------
  it('F-8bc6e309: honors { ascii: true } with pure ASCII output while keeping Unicode defaults', () => {
    const arcSnap: ArcSnapshot = {
      dominantArc: 'rising-power',
      tick: 5,
      signals: [{
        kind: 'rising-power',
        strength: 0.7,
        momentum: 'building',
        turnsActive: 3,
        primaryDrivers: ['reputation'],
      }],
    };
    expect(formatArcForDirector(arcSnap)).toContain('█');
    expect(formatArcForDirector(arcSnap, { ascii: true })).toMatch(ASCII_ONLY);

    const levState: LeverageState = {
      favor: 40, debt: 10, blackmail: 0, influence: 60, heat: 20, legitimacy: 80,
    };
    expect(formatLeverageForDirector(levState)).toContain('█');
    expect(formatLeverageForDirector(levState, { ascii: true })).toMatch(ASCII_ONLY);

    const abDec: AbilityDecision = {
      entityId: 'p',
      entityName: 'Wren',
      tick: 1,
      chosen: {
        abilityId: 'slash',
        abilityName: 'Slash',
        resolvedVerb: 'use-ability',
        score: 50,
        contributions: [{ factor: 'base', value: 50, weight: 1, delta: 50 }],
        reason: 'best damage',
      },
      alternatives: [],
    };
    expect(formatAbilityDecision(abDec)).toContain('→');
    expect(formatAbilityDecision(abDec, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAbilityDecision({ ...abDec, chosen: null }, { ascii: true })).toMatch(ASCII_ONLY);

    const cbDec: CombatDecision = {
      entityId: 'p',
      entityName: 'Wren',
      tick: 1,
      chosen: {
        intent: 'attack',
        resolvedVerb: 'attack',
        score: 60,
        contributions: [{ factor: 'base', value: 60, weight: 1, delta: 60 }],
        reason: 'hostile',
      },
      alternatives: [],
    };
    expect(formatCombatDecision(cbDec)).toContain('→');
    expect(formatCombatDecision(cbDec, { ascii: true })).toMatch(ASCII_ONLY);

    const uniDec: UnifiedDecision = {
      entityId: 'p',
      entityName: 'Wren',
      tick: 1,
      chosen: { source: 'combat', verb: 'attack', score: 60, reason: 'hostile' },
      runnerUp: null,
      combatDecision: cbDec,
      abilityDecision: abDec,
      margin: 60,
    };
    expect(formatUnifiedDecision(uniDec)).toContain('→');
    expect(formatUnifiedDecision(uniDec, { ascii: true })).toMatch(ASCII_ONLY);

    // ability-review summarize + formatAbilityTrace
    const abilityDef: AbilityDefinition = {
      id: 'spark',
      name: 'Spark',
      verb: 'use-ability',
      tags: ['damage'],
      target: { type: 'self' },
      effects: [{ type: 'heal', params: { amount: 2 } }],
    };
    const revEngine = createTestEngine({
      modules: [statusCore, createAbilityCore({ abilities: [abilityDef] }), createAbilityReview({ ascii: true })],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    revEngine.submitAction('use-ability', { parameters: { abilityId: 'spark' } });
    const trace = getAbilityTraces(revEngine.world)[0];
    expect(trace.summary).toMatch(ASCII_ONLY);
    expect(formatAbilityTrace(trace, { ascii: true })).toMatch(ASCII_ONLY);

    // district-mood + economy-core
    const dEngine = createTestEngine({
      modules: [
        createEnvironmentCore(),
        createDistrictCore({
          districts: [{ id: 'd1', name: 'Market Ward', zoneIds: ['zone-a'], tags: ['market'] }],
        }),
      ],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    const dState = getDistrictState(dEngine.world, 'd1')!;
    const dDef = getDistrictDefinition(dEngine.world, 'd1')!;
    const mood = computeDistrictMood(dState, dDef.tags);
    const mods = computeDistrictModifiers(mood);
    expect(formatDistrictForDirector('d1', dDef, dState, mood, mods)).toContain('×');
    expect(formatDistrictForDirector('d1', dDef, dState, mood, mods, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAllDistrictsForDirector(dEngine.world, { ascii: true })).toMatch(ASCII_ONLY);

    const econ = createDistrictEconomy('fantasy', ['market']);
    const econDesc = deriveEconomyDescriptor(econ);
    expect(formatEconomyForDirector('d1', 'Market Ward', econ, econDesc, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAllDistrictEconomiesForDirector(
      [{ districtId: 'd1', districtName: 'Market Ward', economy: econ }],
      { ascii: true },
    )).toMatch(ASCII_ONLY);

    // companion-core
    const party: PartyState = {
      companions: [{
        npcId: 'c1', role: 'fighter', morale: 60, joinedAtTick: 1, active: true, abilityTags: ['shield'],
      }],
      maxSize: 3,
      cohesion: 70,
    };
    expect(formatPartyForDirector(
      party,
      [{ npcId: 'c1', name: 'Aldric', breakpoint: 'allied', goals: [] }],
      { c1: { risk: 'low', reason: 'steady' } },
      undefined,
      { ascii: true },
    )).toMatch(ASCII_ONLY);

    // npc-agency (profile, people, obligations)
    const ledger: NpcObligationLedger = {
      obligations: [{
        id: 'o1',
        kind: 'favor',
        direction: 'npc-owes-player',
        npcId: 'n1',
        counterpartyId: 'player',
        magnitude: 2,
        sourceTag: 'rescue',
        createdAtTick: 1,
        decayTurns: 5,
      }],
    };
    expect(formatObligationsForDirector(ledger, { ascii: true })).toMatch(ASCII_ONLY);
    const sampleProfile = {
      npcId: 'n1',
      name: 'Vela',
      factionId: 'watch',
      goals: [{ id: 'g1', label: 'Warn', priority: 0.8, verb: 'warn' as const, targetEntityId: 'player', reason: 'loyal' }],
      relationship: { trust: 30, fear: 0, greed: 10, loyalty: 60 },
      breakpoint: 'favorable' as const,
      dominantAxis: 'trust' as const,
      leverageAngle: 'honor',
      knownRumors: [],
      underPressure: false,
    };
    expect(formatNpcProfileForDirector(sampleProfile, undefined, ledger, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatNpcPeopleForDirector([sampleProfile], [], new Map([['n1', ledger]]), undefined, { ascii: true })).toMatch(ASCII_ONLY);

    // faction-agency + strategic-map
    const fProfile: FactionProfile = {
      factionId: 'watch',
      memberCount: 4,
      riskTolerance: 0.5,
      controlledDistricts: ['d1'],
      enemyFactions: [],
      alliedFactions: [],
      goals: [{ id: 'fg1', label: 'Patrol', priority: 0.7, verb: 'patrol', targetDistrictId: 'd1' }],
    };
    expect(formatFactionProfilesForDirector([fProfile], [], { ascii: true })).toMatch(ASCII_ONLY);

    const sMap: StrategicMap = {
      districts: [{
        districtId: 'd1',
        name: 'Market Ward',
        moodDescriptor: 'calm',
        threatLevel: 10,
        stability: 80,
        surveillance: 30,
        factionPresence: [{ factionId: 'watch', strength: 'dominant' }],
        hotspotTags: [],
        controllingFaction: 'watch',
        activePressureKinds: [],
        scarcities: [],
        surpluses: [],
        blackMarketActive: false,
        economyTone: 'normal',
      }],
      factions: [],
      hotRumors: [],
      activePressureSummary: [],
      hotGoods: [],
      activeOpportunitySummary: [],
    };
    expect(formatStrategicMapForDirector(sMap, { ascii: true })).toMatch(ASCII_ONLY);

    // combat-roles + combat-summary
    const player = makeEntity();
    const enemy = makeEntity({ id: 'e1', name: 'Brute', type: 'enemy', tags: ['enemy', 'role:brute'] });
    const enc: EncounterDefinition = { id: 'enc1', name: 'Yard Fight', participants: [{ entityId: 'e1' }] };
    const encAnalysis = analyzeEncounter(enc, { player, e1: enemy }, player);
    const encDetail = buildEncounterDetail(enc, { player, e1: enemy }, player);
    const combatSummary = summarizeCombatContent([enc], { player, e1: enemy }, player);
    const combatAudit = auditProjectCombat([enc], { player, e1: enemy }, undefined, undefined, player);
    expect(formatEncounterForDirector(encAnalysis, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatEncounterDetailForDirector(encDetail, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatBossProfileForDirector({
      entityId: 'b1',
      entityName: 'Warden',
      definition: { entityId: 'b1', phases: [] },
      currentHpRatio: 0.8,
      phaseTimeline: [{
        phaseIndex: 0, hpThreshold: 0.5, narrativeKey: 'enrage',
        tagChanges: { add: [], remove: [] }, spawns: [], biasShift: false,
      }],
      immovable: true,
      phaseCount: 1,
      difficultyNote: 'Traits: immovable',
    }, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatCombatSummaryForDirector(combatSummary, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAuditForDirector(combatAudit, { ascii: true })).toMatch(ASCII_ONLY);

    // crafting-core + crafting-recipes
    const inv: MaterialInventory = {
      components: 3, medicine: 0, weapons: 0, ammunition: 0, food: 0, fuel: 0, luxuries: 0, contraband: 0,
    };
    expect(formatMaterialsForDirector(inv, { ascii: true })).toMatch(ASCII_ONLY);
    const recipe: CraftingRecipe = {
      id: 'r1',
      name: 'Patch Plate',
      category: 'repair',
      description: 'Restores armor',
      inputs: [{ category: 'components', quantity: 2 }],
      statDelta: { armor: 1 },
    };
    expect(formatRecipeForDirector(recipe, inv, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAvailableRecipesForDirector([recipe], inv, { ascii: true })).toMatch(ASCII_ONLY);

    // player-rumor + player-titles + pressure-resolution + opportunity-resolution
    const rumor: PlayerRumor = {
      id: 'rm1',
      claim: 'Wren bribed the gatekeeper',
      subjectDescriptor: 'Wren',
      valence: 'fearsome',
      confidence: 0.8,
      distortion: 0.1,
      originFactionId: 'watch',
      originDistrictId: 'd1',
      originTick: 2,
      spreadTo: ['watch', 'guild'],
      mutationCount: 0,
      sourceEvent: 'bribe',
    };
    expect(formatRumorForDirector(rumor, { ascii: true })).toMatch(ASCII_ONLY);

    const titleCustom = grantTitle({}, 'oathbreaker', 4);
    expect(formatTitlesForDirector(titleCustom, { ascii: true })).toMatch(ASCII_ONLY);

    const pFallout: PressureFallout = {
      resolution: {
        pressureId: 'p1',
        pressureKind: 'bounty-issued',
        resolutionType: 'failed',
        resolvedBy: 'player',
        resolvedAtTick: 5,
        resolutionVisibility: 'public',
      },
      effects: [],
      summary: 'bounty issued — player failed to resolve',
    };
    expect(formatFalloutForDirector(pFallout, { ascii: true })).toMatch(ASCII_ONLY);

    const oFallout: OpportunityFallout = {
      resolution: {
        opportunityId: 'op1',
        opportunityKind: 'bounty',
        resolutionType: 'completed',
        resolvedAtTick: 5,
      },
      effects: [],
      summary: 'bounty completed',
    };
    expect(formatOpportunityFalloutForDirector(oFallout, { ascii: true })).toMatch(ASCII_ONLY);

    // ability-summary
    const packSum = summarizeAbilityPack('fantasy', [abilityDef]);
    expect(formatAbilityPackMarkdown(packSum, { ascii: true })).toMatch(ASCII_ONLY);
    const auditAscii = auditAbilityBalance([{ genre: 'fantasy', abilities: [abilityDef] }], { ascii: true });
    for (const flag of auditAscii.flags) {
      expect(flag.message).toMatch(ASCII_ONLY);
    }
    const matrixAscii = compareAbilityPacks(
      [{ genre: 'fantasy', abilities: [abilityDef], statuses: [] }],
      { ascii: true },
    );
    expect(formatPackComparisonMarkdown(matrixAscii, { ascii: true })).toMatch(ASCII_ONLY);

    // world-tick ASCII truncation on thrown error > 200 chars
    const wtEngine = createTestEngine({
      modules: [createWorldTick()],
      entities: [makeEntity()],
      zones: [{ id: 'zone-a', roomId: 'r', name: 'Zone A', tags: [], neighbors: [] }],
    });
    // Force a throw inside tickWorld by replacing world.globals with a throwing proxy
    const brokenEngine = {
      ...wtEngine,
      get tick() { return 1; },
      store: {
        get state(): WorldState {
          throw new Error('x'.repeat(250));
        },
      },
    };
    const logged: string[] = [];
    try {
      runWorldTick(brokenEngine as unknown as Parameters<typeof runWorldTick>[0], {
        log: (m) => logged.push(m),
        ascii: true,
      });
    } catch {
      // catch fallback reading engine.store.state in error return
    }
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain('...');
    expect(logged[0]).toMatch(ASCII_ONLY);
  });
});
