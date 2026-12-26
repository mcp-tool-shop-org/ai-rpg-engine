// Wave 17 Stage D visual polish regression tests (packages/modules)

import { describe, it, expect } from 'vitest';
import { createTestEngine } from '@ai-rpg-engine/core';
import type { EntityState, WorldState } from '@ai-rpg-engine/core';
import {
  formatOpportunityForDialogue,
  formatOpportunityListForDirector,
  makeOpportunity,
} from './opportunity-core.js';
import {
  auditEncounters,
  auditProjectCombat,
  formatAuditForDirector,
  formatCombatSummaryForDirector,
  formatTacticalExpectation,
  summarizeCombatContent,
} from './combat-summary.js';
import { getTacticalExpectation } from './combat-roles.js';
import type { EncounterDefinition } from './combat-roles.js';
import {
  buildStrategicMap,
  formatStrategicMapForDirector,
  formatStrategicMapForPlayer,
  type StrategicMap,
} from './strategic-map.js';
import {
  formatEndgameForDirector,
  formatEndgameForNarrator,
  type EndgameTrigger,
} from './endgame-detection.js';
import {
  formatAvailableRecipesForDirector,
  formatRecipeForDirector,
  type CraftingRecipe,
} from './crafting-recipes.js';
import type { MaterialInventory } from './crafting-core.js';
import { formatNpcProfileForDirector, type NpcProfile } from './npc-agency.js';
import { createTradeCore } from './trade-core.js';
import { createDistrictCore } from './district-core.js';
import { createEconomyCore } from './economy-core.js';
import { createEnvironmentCore } from './environment-core.js';
import {
  formatPressureForDialogue,
  formatPressureForDirector,
  formatPressureForNarrator,
  makePressure,
} from './pressure-system.js';
import {
  formatOpportunityFalloutForDirector,
  type OpportunityFallout,
} from './opportunity-resolution.js';
import {
  formatFalloutForDirector,
  type PressureFallout,
} from './pressure-resolution.js';
import {
  formatTradeAdviceForNarrator,
  formatValueBreakdownForDirector,
  type ItemValueResult,
} from './trade-value.js';
import { formatAbilityDecision, type AbilityDecision } from './ability-intent.js';
import { formatCombatDecision, type CombatDecision } from './combat-intent.js';

const ASCII_ONLY = /^[\x00-\x7F]*$/;

function makeEntity(overrides: Partial<EntityState> = {}): EntityState {
  return {
    id: 'e1',
    blueprintId: 'e1',
    type: 'enemy',
    name: 'Test Entity',
    tags: ['enemy'],
    stats: { vigor: 5, instinct: 5, will: 5 },
    resources: { hp: 20, maxHp: 20, stamina: 10 },
    statuses: [],
    zoneId: 'zone-a',
    ...overrides,
  };
}

describe('Wave 17 Stage D visual polish amend (modules)', () => {
  it('F-03598c03: formatOpportunityForDialogue keeps Unicode default and normalizes under { ascii: true }', () => {
    const opp = makeOpportunity({
      kind: 'contract',
      title: 'Escort — Harbor Run',
      description: 'Move cargo safely.',
      objectiveDescription: 'Reach pier 4.',
      urgency: 0.6,
      turnsRemaining: 5,
      visibility: 'offered',
      rewards: [],
      risks: [],
      genre: 'fantasy',
      currentTick: 1,
    });

    expect(formatOpportunityForDialogue(opp)).toContain(' — 5 turns remaining');
    const ascii = formatOpportunityForDialogue(opp, { ascii: true });
    expect(ascii).toMatch(ASCII_ONLY);
    expect(ascii).toContain('Escort -- Harbor Run -- 5 turns remaining');
  });

  it('F-d41d4801: formatOpportunityListForDirector uses 60-char rule dividers and supports { ascii: true }', () => {
    const opp = makeOpportunity({
      kind: 'recovery',
      title: 'Sunken Reliquary — Pier 9',
      description: 'Recover chapel property — handle carefully.',
      objectiveDescription: 'Return intact.',
      urgency: 0.8,
      turnsRemaining: 4,
      visibility: 'offered',
      rewards: [{ type: 'rumor', claim: 'Reliquary recovered — chapel owes a debt', valence: 'heroic', spreadTo: ['watch'] }],
      risks: [],
      genre: 'fantasy',
      currentTick: 1,
    });

    const unicodeOut = formatOpportunityListForDirector([opp]);
    expect(unicodeOut).toContain('─'.repeat(60));
    expect(unicodeOut).toContain('=== OPPORTUNITIES ===');

    const asciiOut = formatOpportunityListForDirector([opp], { ascii: true });
    expect(asciiOut).toMatch(ASCII_ONLY);
    expect(asciiOut).toContain('-'.repeat(60));
    expect(asciiOut).toContain('=== OPPORTUNITIES ===');
    expect(asciiOut).toContain('Sunken Reliquary -- Pier 9');
  });

  it('F-27d6a3b0: auditEncounters formats boss display name + ID when BossDefinition is missing', () => {
    const boss = makeEntity({
      id: 'chapel_boss',
      name: 'Hollow Warden',
      tags: ['enemy', 'role:boss'],
    });
    const rawBoss = makeEntity({
      id: 'raw_boss',
      name: 'raw_boss',
      tags: ['enemy', 'role:boss'],
    });
    const enc: EncounterDefinition = {
      id: 'boss-enc',
      name: 'Sanctum Gate',
      composition: 'boss-fight',
      participants: [{ entityId: 'chapel_boss', role: 'boss' }, { entityId: 'raw_boss', role: 'boss' }],
    };

    const [result] = auditEncounters([enc], { chapel_boss: boss, raw_boss: rawBoss }, []);
    const messages = result.warnings.map((w) => w.message);
    expect(messages).toContain("Boss 'Hollow Warden (chapel_boss)' has no BossDefinition — phases won't trigger");
    expect(messages).toContain("Boss 'raw_boss' has no BossDefinition — phases won't trigger");
  });

  it('F-2b688d29: formatTacticalExpectation preserves Unicode default and normalizes U+2014 under { ascii: true }', () => {
    const exp = getTacticalExpectation('skirmisher');
    expect(formatTacticalExpectation(exp)).toContain('—');
    const ascii = formatTacticalExpectation(exp, { ascii: true });
    expect(ascii).toMatch(ASCII_ONLY);
    expect(ascii).toContain('--');
  });

  it('F-45d8d0be: formatCombatSummaryForDirector and formatAuditForDirector normalize embedded U+2014 in advisories/warnings', () => {
    const player = makeEntity({ id: 'player', type: 'player', name: 'Hero', tags: ['player'] });
    const b1 = makeEntity({ id: 'b1', name: 'Goon 1', tags: ['enemy', 'role:brute'] });
    const b2 = makeEntity({ id: 'b2', name: 'Goon 2', tags: ['enemy', 'role:brute'] });
    const b3 = makeEntity({ id: 'b3', name: 'Goon 3', tags: ['enemy', 'role:brute'] });
    const boss = makeEntity({ id: 'boss1', name: 'Iron Lord', tags: ['enemy', 'role:boss'] });
    const entities = { player, b1, b2, b3, boss1: boss };
    const encounters: EncounterDefinition[] = [
      {
        id: 'enc1',
        name: 'Brawl 1',
        composition: 'boss-fight',
        participants: [
          { entityId: 'b1', role: 'brute' },
          { entityId: 'b2', role: 'brute' },
          { entityId: 'b3', role: 'brute' },
        ],
      },
      {
        id: 'enc2',
        name: 'Brawl 2',
        composition: 'boss-fight',
        participants: [
          { entityId: 'b1', role: 'brute' },
          { entityId: 'b2', role: 'brute' },
          { entityId: 'b3', role: 'brute' },
        ],
      },
      {
        id: 'enc3',
        name: 'Keep',
        composition: 'boss-fight',
        participants: [{ entityId: 'boss1', role: 'boss' }, { entityId: 'b1', role: 'brute' }],
      },
    ];

    const summary = summarizeCombatContent(encounters, entities, player);
    expect(summary.advisories.some((a) => a.includes('—'))).toBe(true);
    expect(formatCombatSummaryForDirector(summary)).toContain('—');
    expect(formatCombatSummaryForDirector(summary, { ascii: true })).toMatch(ASCII_ONLY);

    const audit = auditProjectCombat(encounters, entities, undefined, [], player);
    expect(formatAuditForDirector(audit)).toContain('—');
    expect(formatAuditForDirector(audit, { ascii: true })).toMatch(ASCII_ONLY);
  });

  it('F-3cc4a5dd & F-6464c2e4: strategic-map humanizes player view and normalizes vulnerability em-dashes in { ascii: true }', () => {
    const world = {
      meta: { seed: 1, tick: 0, version: '1' },
      playerId: 'player',
      locationId: 'z1',
      entities: {},
      zones: {},
      quests: {},
      factions: {
        iron_guild: { id: 'iron_guild', name: 'iron_guild', reputation: -50, disposition: 'hostile' },
      },
      globals: {},
      modules: {
        'faction-cognition': {
          factionCognition: { iron_guild: { beliefs: [], alertLevel: 80, cohesion: 0.3 } },
          membership: {},
          factionMembers: {},
        },
        'district-core': {
          districts: {
            dockside: {
              alertPressure: 40,
              rumorDensity: 0,
              intruderLikelihood: 0,
              surveillance: 50,
              stability: 50,
              commerce: 50,
              morale: 50,
              lastUpdateTick: 0,
              eventCount: 0,
            },
          },
          zoneToDistrict: {},
          definitions: {
            dockside: { id: 'dockside', name: 'Dockside', zoneIds: [], tags: [], controllingFaction: 'iron_guild' },
          },
        },
      },
      eventLog: [],
      pending: [],
    } as unknown as WorldState;

    const map = buildStrategicMap(world, [], [], [{ factionId: 'iron_guild', value: -50 }], []);
    const directorDefault = formatStrategicMapForDirector(map);
    expect(directorDefault).toContain('low cohesion — internal fractures');
    const directorAscii = formatStrategicMapForDirector(map, { ascii: true });
    expect(directorAscii).toMatch(ASCII_ONLY);
    expect(directorAscii).toContain('low cohesion -- internal fractures');

    const playerLine = formatStrategicMapForPlayer(map);
    expect(playerLine).toBe('Dockside feels on high alert and heavily watched. The Iron Guild are on high alert');

    const customMap: StrategicMap = {
      ...map,
      districts: [{ ...map.districts[0], hotspotTags: ['rumor-hot', 'heavily-watched'] }],
      factions: [{ ...map.factions[0], factionName: 'The Iron Wardens' }],
    };
    expect(formatStrategicMapForPlayer(customMap)).toBe(
      'Dockside feels buzzing with rumors and heavily watched. The Iron Wardens are on high alert',
    );
  });

  it('F-74f7eb92: formatEndgameForDirector and formatEndgameForNarrator normalize U+2014 under { ascii: true }', () => {
    const trigger: EndgameTrigger = {
      id: 'eg-1',
      resolutionClass: 'victory',
      detectedAtTick: 42,
      reason: 'Dominant coalition secured — rival factions dissolved',
      dominantArc: 'rising-power',
      evidence: { factionControl: 3 },
      acknowledged: false,
    };

    expect(formatEndgameForDirector(trigger)).toContain('—');
    expect(formatEndgameForNarrator(trigger)).toContain('—');
    expect(formatEndgameForDirector(trigger, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatEndgameForNarrator(trigger, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatEndgameForDirector(trigger, { ascii: true })).toContain('--');
  });

  it('F-75b6bbce: formatRecipeForDirector and formatAvailableRecipesForDirector normalize embedded U+2014 in recipe descriptions', () => {
    const recipe: CraftingRecipe = {
      id: 'patched-plate',
      name: 'Patched Plate',
      category: 'craft',
      description: 'Heavy iron plates — slows movement slightly',
      inputs: [{ category: 'components', quantity: 2 }],
      statDelta: { armor: 2 },
    };
    const inv: MaterialInventory = {
      components: 4, medicine: 0, weapons: 0, ammunition: 0, food: 0, fuel: 0, luxuries: 0, contraband: 0,
    };

    expect(formatRecipeForDirector(recipe, inv)).toContain('—');
    expect(formatRecipeForDirector(recipe, inv, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatAvailableRecipesForDirector([recipe], inv, { ascii: true })).toMatch(ASCII_ONLY);
  });

  it('F-8fbcaaaa: formatNpcProfileForDirector normalizes U+2014 in goal.reason and knownRumors', () => {
    const profile: NpcProfile = {
      npcId: 'npc-1',
      name: 'Broker Vane',
      factionId: 'guild',
      goals: [{
        id: 'g1',
        verb: 'bargain',
        label: 'Seek supplies',
        priority: 0.9,
        reason: 'supply crisis — desperate to trade',
      }],
      relationship: { trust: 10, fear: 5, greed: 50, loyalty: 20 },
      breakpoint: 'wavering',
      dominantAxis: 'greed',
      leverageAngle: 'coin',
      knownRumors: ['guild vault emptied — guards rattled'],
      underPressure: true,
    };

    expect(formatNpcProfileForDirector(profile)).toContain('supply crisis — desperate to trade');
    const ascii = formatNpcProfileForDirector(profile, undefined, undefined, { ascii: true });
    expect(ascii).toMatch(ASCII_ONLY);
    expect(ascii).toContain('supply crisis -- desperate to trade');
    expect(ascii).toContain('guild vault emptied -- guards rattled');
  });

  it('F-ab645585: trade-core sell and buy rejections include controllingFactionId while preserving leading message', () => {
    const districts = [{
      id: 'd1',
      name: 'Guild Quarter',
      zoneIds: ['zone-a'],
      tags: ['market'],
      controllingFaction: 'iron_guild',
    }];
    const zones = [{ id: 'zone-a', roomId: 'r', name: 'Market', tags: [], neighbors: [] }];
    const engine = createTestEngine({
      modules: [
        createEnvironmentCore(),
        createDistrictCore({ districts }),
        createEconomyCore({ districts: [{ id: 'd1', tags: ['market'] }] }),
        createTradeCore(),
      ],
      entities: [{
        id: 'player',
        blueprintId: 'player',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 20, coin: 100 },
        statuses: [],
        zoneId: 'zone-a',
        inventory: ['short-sword'],
      }],
      zones,
    });
    engine.world.globals['reputation_iron_guild'] = -80;

    const sellEvents = engine.submitAction('sell', { targetIds: ['short-sword'] });
    const sellRej = sellEvents.find((e) => e.type === 'action.rejected');
    expect(String(sellRej?.payload.reason)).toBe('you are not welcome here (trade denied by iron_guild)');

    const buyEvents = engine.submitAction('buy', { targetIds: ['short-sword'] });
    const buyRej = buyEvents.find((e) => e.type === 'action.rejected');
    expect(String(buyRej?.payload.reason)).toBe('you are not welcome here (trade denied by iron_guild)');
  });

  it('F-b8852e6d: pressure-system formatters normalize U+2014 under { ascii: true } while preserving Unicode default', () => {
    const pressure = makePressure({
      kind: 'bounty-issued',
      sourceFactionId: 'watch',
      description: 'Bounty posted — hunters closing in',
      triggeredBy: 'assault',
      urgency: 0.8,
      visibility: 'public',
      turnsRemaining: 3,
      potentialOutcomes: ['ambush at dawn — lethal force authorized'],
      tags: ['hostile'],
      currentTick: 10,
    });

    expect(formatPressureForDirector(pressure)).toContain('—');
    expect(formatPressureForNarrator(pressure)).toContain('—');
    expect(formatPressureForDialogue(pressure)).toContain('—');
    expect(formatPressureForDirector(pressure, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatPressureForNarrator(pressure, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatPressureForDialogue(pressure, { ascii: true })).toMatch(ASCII_ONLY);
  });

  it('F-b8ba545e: formatOpportunityFalloutForDirector normalizes U+2014 in summary and rumor claims', () => {
    const fallout: OpportunityFallout = {
      resolution: {
        opportunityId: 'opp-1',
        opportunityKind: 'bounty',
        resolutionType: 'completed',
        resolvedAtTick: 12,
      },
      effects: [{ type: 'rumor', claim: 'target eliminated — streets whisper', valence: 'fearsome', spreadTo: ['watch'] }],
      summary: 'bounty resolved — watch takes notice',
    };

    expect(formatOpportunityFalloutForDirector(fallout)).toContain('—');
    const ascii = formatOpportunityFalloutForDirector(fallout, { ascii: true });
    expect(ascii).toMatch(ASCII_ONLY);
    expect(ascii).toContain('target eliminated -- streets whisper');
    expect(ascii).toContain('bounty resolved -- watch takes notice');
  });

  it('F-dca65e28: formatFalloutForDirector normalizes U+2014 in rumor claims and spawned opportunity descriptions', () => {
    const fallout: PressureFallout = {
      resolution: {
        pressureId: 'p-1',
        pressureKind: 'bounty-issued',
        resolutionType: 'escalated',
        resolvedBy: 'watch',
        resolvedAtTick: 9,
        resolutionVisibility: 'public',
      },
      effects: [
        { type: 'rumor', claim: 'bounty doubled — no quarter', valence: 'fearsome', spreadTo: ['watch'] },
        { type: 'spawn-opportunity', kind: 'contract', description: 'clear your name — bribe the clerk' },
      ],
      summary: 'bounty issued — escalated',
    };

    expect(formatFalloutForDirector(fallout)).toContain('—');
    const ascii = formatFalloutForDirector(fallout, { ascii: true });
    expect(ascii).toMatch(ASCII_ONLY);
    expect(ascii).toContain('bounty doubled -- no quarter');
    expect(ascii).toContain('clear your name -- bribe the clerk');
  });

  it('F-e383af5d: trade-value formatters normalize U+2014 under { ascii: true } while preserving Unicode default', () => {
    const riskyResult: ItemValueResult = {
      baseValue: 20,
      finalValue: 18,
      modifiers: {
        scarcityMultiplier: 1.0,
        factionAttitude: 0.9,
        provenanceNotoriety: 1.0,
        contrabandPenalty: 1.0,
        districtProsperity: 1.0,
        pressureModifier: 1.0,
      },
      tradeAdvice: 'risky',
      reason: 'contraband — watch patrols active',
    };
    const elsewhereResult: ItemValueResult = { ...riskyResult, tradeAdvice: 'sell-elsewhere' };

    expect(formatValueBreakdownForDirector(riskyResult)).toContain('—');
    expect(formatTradeAdviceForNarrator(riskyResult)).toContain('—');
    expect(formatTradeAdviceForNarrator(elsewhereResult)).toContain('—');

    expect(formatValueBreakdownForDirector(riskyResult, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatTradeAdviceForNarrator(riskyResult, { ascii: true })).toMatch(ASCII_ONLY);
    expect(formatTradeAdviceForNarrator(elsewhereResult, { ascii: true })).toMatch(ASCII_ONLY);
  });

  it('F-ea9efc75: formatAbilityDecision and formatCombatDecision align base row value at column 38', () => {
    const abilityDecision: AbilityDecision = {
      entityId: 'npc1',
      entityName: 'Mage',
      tick: 3,
      chosen: {
        abilityId: 'fireball',
        abilityName: 'Fireball',
        resolvedVerb: 'use-ability',
        reason: 'high value target',
        score: 65,
        contributions: [
          { factor: 'base', value: 50, weight: 1, delta: 50 },
          { factor: 'targetHp', value: 0.4, weight: 1, delta: 15 },
        ],
      },
      alternatives: [],
    };
    const abilityLines = formatAbilityDecision(abilityDecision).split('\n');
    const abilityBaseLine = abilityLines.find((l) => l.includes('base'))!;
    const abilityOtherLine = abilityLines.find((l) => l.includes('targetHp'))!;
    expect(abilityBaseLine.indexOf('50')).toBe(38);
    expect(abilityOtherLine.indexOf('+15')).toBe(38);

    const combatDecision: CombatDecision = {
      entityId: 'npc1',
      entityName: 'Guard',
      tick: 3,
      chosen: {
        intent: 'attack',
        resolvedVerb: 'attack',
        reason: 'press advantage',
        score: 62,
        contributions: [
          { factor: 'base', value: 50, weight: 1, delta: 50 },
          { factor: 'morale', value: 80, weight: 1, delta: 12 },
        ],
      },
      alternatives: [],
    };
    const combatLines = formatCombatDecision(combatDecision).split('\n');
    const combatBaseLine = combatLines.find((l) => l.includes('base'))!;
    const combatOtherLine = combatLines.find((l) => l.includes('morale'))!;
    expect(combatBaseLine.indexOf('50')).toBe(38);
    expect(combatOtherLine.indexOf('+12')).toBe(38);
  });
});
