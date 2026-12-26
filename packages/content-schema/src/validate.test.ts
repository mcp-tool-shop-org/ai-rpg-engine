import { describe, it, expect } from 'vitest';
import {
  validateEntityBlueprint,
  validateAbilityDefinition,
  validateStatusDefinition,
  validateStatusDefinitionPack,
  validateStatusPackAgainstRuleset,
  validateRulesetDefinition,
  validateZoneDefinition,
  validateRoomDefinition,
  validateQuestDefinition,
  validateDialogueDefinition,
  validateProgressionTreeDefinition,
  validateSoundCueDefinition,
  validateEncounterAnchorRecord,
  validateDistrictDefinition,
  validateHazardDefinition,
  validateItemRecord,
  validateRuleProfile,
  formatErrors,
} from './validate.js';
import { fantasyQuests } from '../../starter-fantasy/src/content.js';
import { merchantQuests } from '../../starter-merchant/src/content.js';
import { bountyHunterQuests } from '../../starter-bounty-hunter/src/content.js';

describe('validateEntityBlueprint', () => {
  it('accepts valid minimal blueprint', () => {
    const r = validateEntityBlueprint({ id: 'goblin', type: 'enemy', name: 'Goblin' });
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
  });

  it('accepts full blueprint', () => {
    const r = validateEntityBlueprint({
      id: 'knight',
      type: 'npc',
      name: 'Knight',
      tags: ['guard', 'friendly'],
      baseStats: { vigor: 8, instinct: 5 },
      baseResources: { hp: 40 },
      inventory: ['sword', 'shield'],
      equipment: { weapon: 'sword' },
      aiProfile: 'guard',
      scripts: ['patrol.js'],
      relations: { 'player-trust': 15 },
      custom: { companionRole: 'healer' },
      resistances: { holy: 'immune' },
      faction: 'chapel-order',
      ruleProfileId: 'healer',
    });
    expect(r.ok).toBe(true);
  });

  it('rejects missing required fields', () => {
    const r = validateEntityBlueprint({});
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThanOrEqual(3);
    expect(r.errors.some((e) => e.path.includes('id'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('type'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('name'))).toBe(true);
  });

  it('rejects wrong types in optional fields', () => {
    const r = validateEntityBlueprint({
      id: 'x',
      type: 'y',
      name: 'Z',
      baseStats: 'not-a-record',
      tags: 'not-array',
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('baseStats'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('tags'))).toBe(true);
  });

  it('rejects non-object', () => {
    const r = validateEntityBlueprint('hello');
    expect(r.ok).toBe(false);
  });
});

describe('validateAbilityDefinition', () => {
  it('accepts valid ability', () => {
    const r = validateAbilityDefinition({
      id: 'fireball',
      name: 'Fireball',
      verb: 'cast',
      tags: ['magic', 'fire'],
      target: { type: 'single' },
      effects: [{ type: 'damage', params: { amount: 10 } }],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects missing effects', () => {
    const r = validateAbilityDefinition({
      id: 'x',
      name: 'X',
      verb: 'x',
      tags: [],
      target: { type: 'self' },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('effects'))).toBe(true);
  });
});

describe('validateStatusDefinition', () => {
  it('accepts valid status', () => {
    const r = validateStatusDefinition({
      id: 'burning',
      name: 'Burning',
      tags: ['debuff', 'fire'],
      stacking: 'refresh',
      duration: { type: 'ticks', value: 3 },
      modifiers: [{ stat: 'vigor', operation: 'add', value: -2 }],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects invalid stacking mode', () => {
    const r = validateStatusDefinition({
      id: 'x',
      name: 'X',
      tags: [],
      stacking: 'explode',
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('replace, stack, refresh'))).toBe(true);
  });
});

describe('validateZoneDefinition', () => {
  it('accepts valid zone', () => {
    const r = validateZoneDefinition({
      id: 'chapel-entrance',
      name: 'Ruined Chapel Entrance',
      tags: ['interior'],
      neighbors: ['chapel-nave'],
      light: 3,
    });
    expect(r.ok).toBe(true);
  });

  it('rejects non-string id', () => {
    const r = validateZoneDefinition({ id: 42, name: 'X' });
    expect(r.ok).toBe(false);
  });

  it('rejects a non-array hazardRefs (string must not load-green)', () => {
    const r = validateZoneDefinition({
      id: 'void',
      name: 'Void',
      hazardRefs: 'hazard-void-drop',
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('hazardRefs'))).toBe(true);
  });

  it('accepts hazardRefs as a string array', () => {
    const r = validateZoneDefinition({
      id: 'void',
      name: 'Void',
      hazardRefs: ['hazard-void-drop'],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a non-object scene', () => {
    const r = validateZoneDefinition({ id: 'z', name: 'Z', scene: 'dusk-harbour' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('scene'))).toBe(true);
  });

  it('rejects an invalid scene.dressingDensity', () => {
    const r = validateZoneDefinition({
      id: 'z',
      name: 'Z',
      scene: { biome: 'harbour-stone', dressingDensity: 'packed' },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('dressingDensity'))).toBe(true);
  });

  it('accepts a well-shaped scene descriptor', () => {
    const r = validateZoneDefinition({
      id: 'z',
      name: 'Z',
      scene: { biome: 'harbour-stone', timeOfDay: 'dusk', dressingDensity: 'sparse', variantTags: ['wet'] },
    });
    expect(r.ok).toBe(true);
  });
});

describe('validateHazardDefinition (F-b6a8aa78)', () => {
  it('accepts a minimal typed hazard', () => {
    const r = validateHazardDefinition({
      id: 'fire',
      trigger: 'on-enter',
      effects: [{ kind: 'damage', amount: 2 }],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a non-object', () => {
    const r = validateHazardDefinition('whenever');
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message === 'must be an object')).toBe(true);
  });

  it('rejects missing id/trigger and a non-array effects', () => {
    const r = validateHazardDefinition({ trigger: 'whenever', effects: 'nope' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('id'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('effects'))).toBe(true);
  });

  it('rejects a non-object effects element', () => {
    const r = validateHazardDefinition({ id: 'x', trigger: 'on-enter', effects: ['nope'] });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('effects[0]'))).toBe(true);
  });
});

describe('validateItemRecord (F-b6a8aa78)', () => {
  it('accepts { id } and a fuller equipment-shaped record', () => {
    expect(validateItemRecord({ id: 'rope' }).ok).toBe(true);
    expect(validateItemRecord({
      id: 'worn-blade',
      name: 'Worn Blade',
      description: 'A simple blade.',
      slot: 'weapon',
      rarity: 'common',
    }).ok).toBe(true);
  });

  it('refuses a non-object and a non-string id', () => {
    expect(validateItemRecord(null).ok).toBe(false);
    expect(validateItemRecord({ id: 1 }).ok).toBe(false);
  });
});

describe('validateRoomDefinition', () => {
  it('accepts valid room with zones', () => {
    const r = validateRoomDefinition({
      id: 'ruined-chapel',
      name: 'Ruined Chapel',
      zones: [
        { id: 'zone-a', name: 'Zone A' },
        { id: 'zone-b', name: 'Zone B' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects missing zones', () => {
    const r = validateRoomDefinition({ id: 'x', name: 'X' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('zones'))).toBe(true);
  });

  it('validates nested zone errors', () => {
    const r = validateRoomDefinition({
      id: 'x',
      name: 'X',
      zones: [{ id: 123, name: '' }],
    });
    expect(r.ok).toBe(false);
  });
});

describe('validateQuestDefinition', () => {
  it('accepts a chained multi-stage quest', () => {
    const r = validateQuestDefinition({
      id: 'rescue',
      name: 'Rescue the Prisoner',
      stages: [
        { id: 'find', name: 'Find the key', nextStage: 'unlock', triggers: [{ event: 'world.zone.entered', effect: { type: 'advance', params: {} } }] },
        { id: 'unlock', name: 'Unlock the cell', triggers: [{ event: 'item.acquired', effect: { type: 'advance', params: {} } }] },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('accepts a single-stage quest with no nextStage (the final stage)', () => {
    const r = validateQuestDefinition({
      id: 'rescue',
      name: 'Rescue the Prisoner',
      stages: [{ id: 'find', name: 'Find the key' }],
    });
    expect(r.ok).toBe(true);
  });

  it('errors when a non-final stage has neither triggers nor nextStage (journal wallpaper)', () => {
    const r = validateQuestDefinition({
      id: 'rescue',
      name: 'Rescue the Prisoner',
      stages: [
        { id: 'find', name: 'Find the key' },
        { id: 'unlock', name: 'Unlock the cell' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('stages[0]') && e.message.includes('wallpaper'))).toBe(true);
  });

  // F-640e9025: nextStage/failStage were optStr only. `nextStage: 'later'` with
  // no such stage passed the wallpaper gate (a string is present) and left
  // quest-core unable to hop. Sibling of dialogue nextNodeId in this file.
  it('errors when nextStage names a stage that does not exist', () => {
    const r = validateQuestDefinition({
      id: 'rescue',
      name: 'Rescue the Prisoner',
      stages: [
        { id: 'find', name: 'Find the key', nextStage: 'does-not-exist' },
        { id: 'unlock', name: 'Unlock the cell' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(
      r.errors.some(
        (e) => e.path.includes('nextStage') && e.message.includes('does-not-exist'),
      ),
    ).toBe(true);
  });

  it('errors when failStage names a stage that does not exist', () => {
    const r = validateQuestDefinition({
      id: 'rescue',
      name: 'Rescue the Prisoner',
      stages: [{ id: 'find', name: 'Find the key', failStage: 'does-not-exist' }],
    });
    expect(r.ok).toBe(false);
    expect(
      r.errors.some(
        (e) => e.path.includes('failStage') && e.message.includes('does-not-exist'),
      ),
    ).toBe(true);
  });

  it('fantasy/merchant/Hue-and-Cry quest hops resolve (control)', () => {
    for (const quest of [...fantasyQuests, ...merchantQuests, ...bountyHunterQuests]) {
      const r = validateQuestDefinition(quest);
      expect(r.ok, quest.id).toBe(true);
    }
  });
});

describe('validateDistrictDefinition', () => {
  it('accepts a district with id/name/zoneIds/tags', () => {
    const r = validateDistrictDefinition({
      id: 'chapel-grounds',
      name: 'Chapel Grounds',
      zoneIds: ['chapel-nave'],
      tags: ['sacred'],
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a null district', () => {
    const r = validateDistrictDefinition(null);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('object'))).toBe(true);
  });

  it('rejects a district missing zoneIds', () => {
    const r = validateDistrictDefinition({ id: 'd', name: 'D', tags: [] });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('zoneIds'))).toBe(true);
  });
});

describe('validateRuleProfile (F-0987c369)', () => {
  it('accepts statMapping with attack/precision/resolve', () => {
    const r = validateRuleProfile({
      statMapping: { attack: 'will', precision: 'instinct', resolve: 'will' },
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a missing statMapping', () => {
    const r = validateRuleProfile({});
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('statMapping'))).toBe(true);
  });

  it('rejects a blank attack name', () => {
    const r = validateRuleProfile({
      statMapping: { attack: '', precision: 'instinct', resolve: 'will' },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('attack'))).toBe(true);
  });
});

describe('validateEncounterAnchorRecord', () => {
  const valid = {
    id: 'a1',
    zoneId: 'yard',
    encounterType: 'ambush',
    enemyIds: ['goblin'],
    probability: 0.4,
    cooldownTurns: 3,
    tags: [],
  };

  it('accepts a closed-set encounterType', () => {
    for (const encounterType of ['ambush', 'patrol', 'horde', 'duel']) {
      expect(validateEncounterAnchorRecord({ ...valid, encounterType }).ok).toBe(true);
    }
  });

  it('refuses boss-fight (deliberately absent from the channel map)', () => {
    const r = validateEncounterAnchorRecord({ ...valid, encounterType: 'boss-fight' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('encounterType'))).toBe(true);
  });

  it('refuses a typo', () => {
    const r = validateEncounterAnchorRecord({ ...valid, encounterType: 'ambushh' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('encounterType'))).toBe(true);
  });
});

describe('validateDialogueDefinition', () => {
  it('accepts the pilgrim dialogue', () => {
    const r = validateDialogueDefinition({
      id: 'pilgrim-talk',
      speakers: ['pilgrim'],
      entryNodeId: 'greeting',
      nodes: {
        greeting: {
          id: 'greeting',
          speaker: 'Pilgrim',
          text: 'Hello.',
          choices: [
            { id: 'ask', text: 'Tell me more.', nextNodeId: 'info' },
          ],
        },
        info: {
          id: 'info',
          speaker: 'Pilgrim',
          text: 'The end.',
        },
      },
    });
    expect(r.ok).toBe(true);
  });

  it('catches missing entry node', () => {
    const r = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'missing',
      nodes: {
        greeting: { id: 'greeting', speaker: 'NPC', text: 'Hi.' },
      },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('missing node "missing"'))).toBe(true);
  });

  it('catches broken choice nextNodeId', () => {
    const r = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'start',
      nodes: {
        start: {
          id: 'start',
          speaker: 'NPC',
          text: 'Hi.',
          choices: [{ id: 'c1', text: 'Bye', nextNodeId: 'ghost-node' }],
        },
      },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('ghost-node'))).toBe(true);
  });

  it('catches mismatched node id and key', () => {
    const r = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'start',
      nodes: {
        start: { id: 'wrong-id', speaker: 'NPC', text: 'Hi.' },
      },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('does not match key'))).toBe(true);
  });

  // CA-07: an unreachable (orphan) node is almost always an authoring mistake —
  // a node nothing links to. It is an advisory (the tree still loads), not an error.
  it('flags an orphan (unreachable) node as an advisory', () => {
    const r = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'start',
      nodes: {
        start: { id: 'start', speaker: 'NPC', text: 'Hi.' },
        // 'lost' is never referenced from start (no choices, no nextNodeId).
        lost: { id: 'lost', speaker: 'NPC', text: 'Nobody can reach me.' },
      },
    });
    // Structurally valid — the dialogue still loads.
    expect(r.ok).toBe(true);
    expect(r.advisories).toBeDefined();
    expect(
      r.advisories!.some((a) => a.message.includes('unreachable') && a.message.includes('lost')),
    ).toBe(true);
  });

  it('does not flag reachable nodes as orphans', () => {
    const r = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'start',
      nodes: {
        start: {
          id: 'start',
          speaker: 'NPC',
          text: 'Hi.',
          choices: [{ id: 'c1', text: 'Continue', nextNodeId: 'mid' }],
        },
        mid: { id: 'mid', speaker: 'NPC', text: 'More.', nextNodeId: 'end' },
        end: { id: 'end', speaker: 'NPC', text: 'Done.' },
      },
    });
    expect(r.ok).toBe(true);
    expect(r.advisories ?? []).toHaveLength(0);
  });

  it('accepts dialogue nodes with empty or missing speaker while still rejecting non-string speaker', () => {
    const valid = validateDialogueDefinition({
      id: 'd1',
      speakers: ['keeper'],
      entryNodeId: 'empty',
      nodes: {
        empty: { id: 'empty', speaker: '', text: 'Hello.', nextNodeId: 'omitted' },
        omitted: { id: 'omitted', text: 'Welcome.' },
      },
    });
    expect(valid.ok, JSON.stringify(valid.errors)).toBe(true);

    const badType = validateDialogueDefinition({
      id: 'd2',
      speakers: ['keeper'],
      entryNodeId: 'start',
      nodes: {
        start: { id: 'start', speaker: 42 as unknown as string, text: 'Oops.' },
      },
    });
    expect(badType.ok).toBe(false);
    expect(badType.errors.some((e) => e.path.endsWith('.nodes.start.speaker'))).toBe(true);
  });
});

describe('validateProgressionTreeDefinition', () => {
  it('accepts valid tree', () => {
    const r = validateProgressionTreeDefinition({
      id: 'skill-tree',
      name: 'Skills',
      currency: 'xp',
      nodes: [
        { id: 'slash', name: 'Slash', cost: 1, effects: [{ type: 'unlock-verb', params: { verb: 'slash' } }] },
        { id: 'whirlwind', name: 'Whirlwind', cost: 3, requires: ['slash'], effects: [{ type: 'unlock-verb', params: { verb: 'whirlwind' } }] },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('catches broken requires reference', () => {
    const r = validateProgressionTreeDefinition({
      id: 'tree',
      name: 'T',
      currency: 'xp',
      nodes: [
        { id: 'a', name: 'A', cost: 1, requires: ['nonexistent'], effects: [] },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('nonexistent'))).toBe(true);
  });
});

describe('validateSoundCueDefinition', () => {
  it('accepts valid cue', () => {
    const r = validateSoundCueDefinition({
      id: 'crypt-reveal',
      trigger: 'world.zone.entered',
      channel: 'stinger',
      priority: 'high',
    });
    expect(r.ok).toBe(true);
  });

  it('rejects invalid channel', () => {
    const r = validateSoundCueDefinition({
      id: 'x',
      trigger: 'y',
      channel: 'surround-sound',
    });
    expect(r.ok).toBe(false);
  });
});

describe('validateRulesetDefinition', () => {
  const validRuleset = {
    id: 'fantasy-minimal',
    name: 'Fantasy Minimal',
    version: '0.1.0',
    stats: [
      { id: 'vigor', name: 'Vigor', default: 5 },
      { id: 'instinct', name: 'Instinct', default: 5 },
      { id: 'will', name: 'Will', default: 5 },
    ],
    resources: [
      { id: 'hp', name: 'HP', min: 0, default: 20 },
      { id: 'stamina', name: 'Stamina', min: 0, default: 10 },
    ],
    verbs: [
      { id: 'move', name: 'Move' },
      { id: 'attack', name: 'Attack', tags: ['combat'] },
      { id: 'inspect', name: 'Inspect' },
      { id: 'speak', name: 'Speak' },
      { id: 'use', name: 'Use' },
    ],
    formulas: [
      { id: 'hit-chance', name: 'Hit Chance', inputs: ['attacker.instinct', 'target.instinct'], output: 'number' },
      { id: 'damage', name: 'Damage', inputs: ['attacker.vigor'], output: 'number' },
    ],
    defaultModules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
    progressionModels: [],
  };

  it('accepts valid fantasy ruleset', () => {
    const r = validateRulesetDefinition(validRuleset);
    expect(r.ok).toBe(true);
  });

  it('rejects missing required fields', () => {
    const r = validateRulesetDefinition({ id: 'x' });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('name'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('stats'))).toBe(true);
    expect(r.errors.some((e) => e.path.includes('verbs'))).toBe(true);
  });

  it('catches duplicate verb ids', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      verbs: [
        { id: 'attack', name: 'Attack' },
        { id: 'attack', name: 'Attack Again' },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate verb id'))).toBe(true);
  });

  it('validates nested stat definitions', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [{ id: 'x', name: 'X' }], // missing default
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('default'))).toBe(true);
  });

  // CA-04: stat/resource bounds must be internally consistent — min <= max and
  // min <= default <= max. An out-of-bounds default is a content bug, not a runtime
  // surprise.
  it('catches a stat whose default is above max', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [{ id: 'vigor', name: 'Vigor', min: 0, max: 10, default: 99 }],
    });
    expect(r.ok).toBe(false);
    expect(
      r.errors.some((e) => e.path.includes('vigor') || e.path.includes('stats')),
    ).toBe(true);
    expect(r.errors.some((e) => e.message.includes('default'))).toBe(true);
  });

  it('catches a stat whose default is below min', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [{ id: 'vigor', name: 'Vigor', min: 5, max: 10, default: 1 }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('default'))).toBe(true);
  });

  it('catches a stat whose min exceeds its max', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [{ id: 'vigor', name: 'Vigor', min: 10, max: 0, default: 5 }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('min') && e.message.includes('max'))).toBe(true);
  });

  it('catches a resource whose default is outside its bounds', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      resources: [{ id: 'hp', name: 'HP', min: 0, max: 50, default: 100 }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('default'))).toBe(true);
  });

  it('accepts a stat with default exactly on the boundary', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [
        { id: 'a', name: 'A', min: 0, max: 10, default: 0 },
        { id: 'b', name: 'B', min: 0, max: 10, default: 10 },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('accepts bounds when min/max are omitted (default unconstrained)', () => {
    const r = validateRulesetDefinition({
      ...validRuleset,
      stats: [{ id: 'a', name: 'A', default: 9999 }],
    });
    expect(r.ok).toBe(true);
  });
});

describe('validateStatusDefinitionPack', () => {
  const validDefs = [
    { id: 'mesmerized', name: 'Mesmerized', tags: ['control', 'debuff'], stacking: 'replace' },
    { id: 'terrified', name: 'Terrified', tags: ['fear', 'debuff'], stacking: 'replace' },
  ];

  it('accepts valid status definitions', () => {
    const r = validateStatusDefinitionPack(validDefs);
    expect(r.ok).toBe(true);
    expect(r.advisories).toHaveLength(0);
  });

  it('catches duplicate IDs', () => {
    const dups = [
      { id: 'mesmerized', name: 'Mesmerized', tags: ['control'], stacking: 'replace' },
      { id: 'mesmerized', name: 'Mesmerized Dup', tags: ['control'], stacking: 'replace' },
    ];
    const r = validateStatusDefinitionPack(dups);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('duplicate status id'))).toBe(true);
  });

  it('errors on unknown tags when knownTags is supplied (used ⊆ declared)', () => {
    const defs = [
      { id: 'x', name: 'X', tags: ['control', 'made-up-tag'], stacking: 'replace' },
    ];
    const r = validateStatusDefinitionPack(defs, ['control', 'debuff', 'fear']);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('made-up-tag'))).toBe(true);
  });

  it('does not invent a vocabulary when knownTags is omitted', () => {
    const defs = [
      { id: 'x', name: 'X', tags: ['made-up-tag'], stacking: 'replace' },
    ];
    const r = validateStatusDefinitionPack(defs);
    expect(r.ok).toBe(true);
    expect(r.advisories).toHaveLength(0);
  });

  it('no errors when tags match known vocabulary', () => {
    const r = validateStatusDefinitionPack(validDefs, ['control', 'debuff', 'fear']);
    expect(r.ok).toBe(true);
    expect(r.advisories).toHaveLength(0);
  });

  it('validateStatusPackAgainstRuleset binds used ⊆ declared via contentConventions.statusTags', () => {
    const unknown = validateStatusPackAgainstRuleset(
      [{ id: 'x', name: 'X', tags: ['made-up'], stacking: 'replace' }],
      { contentConventions: { statusTags: ['buff', 'debuff'] } },
    );
    expect(unknown.ok).toBe(false);
    const bound = validateStatusPackAgainstRuleset(validDefs, {
      contentConventions: { statusTags: ['control', 'debuff', 'fear'] },
    });
    expect(bound.ok).toBe(true);
  });

  it('validates structural issues in individual defs', () => {
    const bad = [{ id: 'x', name: 'X', tags: [], stacking: 'explode' }];
    const r = validateStatusDefinitionPack(bad);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes('replace, stack, refresh'))).toBe(true);
  });
});

describe('F-8ff6c29c — finite numbers at the content boundary', () => {
  it('JSON 1e1000 overflows to Infinity and ability.cooldown is refused', () => {
    const parsed = JSON.parse(
      '{"id":"slash","name":"Slash","verb":"attack","tags":[],"effects":[],"cooldown":1e1000}',
    );
    expect(parsed.cooldown).toBe(Infinity);
    const r = validateAbilityDefinition(parsed);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('cooldown') && e.message.includes('finite'))).toBe(true);
    expect(r.errors.some((e) => e.message.includes('JSON 1e1000'))).toBe(true);
  });

  it('in-memory NaN ResourceCost.amount is refused', () => {
    const r = validateAbilityDefinition({
      id: 'slash',
      name: 'Slash',
      verb: 'attack',
      tags: [],
      effects: [],
      costs: [{ resourceId: 'stamina', amount: NaN }],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('amount') && e.message.includes('finite'))).toBe(true);
    expect(r.errors.some((e) => e.message.includes('amount'))).toBe(true);
  });

  it('in-memory NaN EntityBlueprint.baseStats is refused', () => {
    const r = validateEntityBlueprint({
      id: 'goblin',
      type: 'enemy',
      name: 'Goblin',
      baseStats: { vigor: NaN },
    });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('baseStats.vigor') && e.message.includes('finite'))).toBe(true);
  });

  it('JSON 1e1000 EntityBlueprint.baseStats is refused', () => {
    const parsed = JSON.parse('{"id":"g","type":"enemy","name":"G","baseStats":{"vigor":1e1000}}');
    expect(parsed.baseStats.vigor).toBe(Infinity);
    const r = validateEntityBlueprint(parsed);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.path.includes('baseStats.vigor') && e.message.includes('Infinity'))).toBe(true);
  });
});

describe('formatErrors', () => {
  it('returns Valid for ok result', () => {
    expect(formatErrors({ ok: true, errors: [] })).toBe('Valid');
  });

  it('formats multiple errors', () => {
    const out = formatErrors({
      ok: false,
      errors: [
        { path: 'foo.id', message: 'required non-empty string' },
        { path: 'foo.name', message: 'required non-empty string' },
      ],
    });
    expect(out).toContain('foo.id');
    expect(out).toContain('foo.name');
  });
});

describe('Wave 2 validator hardening — F-8313eccc, F-973328f3, F-f1bf7597', () => {
  it('F-8313eccc: validateAbilityPack uses Map for statusTagCounts (prototype keys do not corrupt counts)', async () => {
    const { validateAbilityPack } = await import('./validate.js');
    const ruleset = { stats: [{ id: 'might' }], resources: [{ id: 'stamina' }] };
    const abilities = [
      {
        id: 'a1',
        name: 'A1',
        verb: 'attack',
        tags: [],
        target: { type: 'single' as const },
        costs: [{ resourceId: 'stamina', amount: 1 }],
        effects: [{ type: 'apply-status', params: { statusId: 'toString' } }],
        cooldown: 1,
      },
      {
        id: 'a2',
        name: 'A2',
        verb: 'attack',
        tags: [],
        target: { type: 'single' as const },
        costs: [{ resourceId: 'stamina', amount: 1 }],
        effects: [{ type: 'apply-status', params: { statusId: 'toString' } }],
        cooldown: 1,
      },
    ];
    const r = validateAbilityPack(abilities, ruleset);
    expect(r.ok).toBe(true);
    expect(r.advisories.some((a) => a.message.includes('"toString"') && a.message.includes('>50%'))).toBe(true);
  });

  it('F-973328f3: enforces non-negative costs/cooldown, positive integer maxStacks/tick duration, and finite ScalarValue params', () => {
    const badAbility = validateAbilityDefinition({
      id: 'neg',
      name: 'Neg',
      verb: 'attack',
      tags: [],
      target: { type: 'single' },
      costs: [{ resourceId: 'stamina', amount: -3 }],
      cooldown: -1,
      effects: [{ type: 'damage', params: { amount: Number.NaN } }],
      requirements: [{ type: 'has-stat', params: { min: Number.POSITIVE_INFINITY } }],
    });
    expect(badAbility.ok).toBe(false);
    expect(badAbility.errors.some((e) => e.path.includes('costs[0].amount'))).toBe(true);
    expect(badAbility.errors.some((e) => e.path.includes('cooldown'))).toBe(true);
    expect(badAbility.errors.some((e) => e.path.includes('effects[0].params.amount'))).toBe(true);
    expect(badAbility.errors.some((e) => e.path.includes('requirements[0].params.min'))).toBe(true);

    const badStatus = validateStatusDefinition({
      id: 's1',
      name: 'S1',
      tags: [],
      stacking: 'stack',
      maxStacks: 0,
      duration: { type: 'ticks', value: 1.5 },
    });
    expect(badStatus.ok).toBe(false);
    expect(badStatus.errors.some((e) => e.path.includes('maxStacks'))).toBe(true);
    expect(badStatus.errors.some((e) => e.path.includes('duration.value'))).toBe(true);
  });

  it('F-f1bf7597: validates quest rewards + duplicate stage ids, and progression duplicate node ids + dependency cycles', () => {
    const badQuest = validateQuestDefinition({
      id: 'q1',
      name: 'Q1',
      stages: [
        { id: 's1', name: 'S1', nextStage: 's1' },
        { id: 's1', name: 'Dup S1' },
      ],
      rewards: [{ type: '', params: 'nope' }, { type: 'gold', params: { amount: Number.NaN } }],
    });
    expect(badQuest.ok).toBe(false);
    expect(badQuest.errors.some((e) => e.message.includes('duplicate stage id "s1"'))).toBe(true);
    expect(badQuest.errors.some((e) => e.path.includes('rewards[0].type'))).toBe(true);
    expect(badQuest.errors.some((e) => e.path.includes('rewards[0].params'))).toBe(true);
    expect(badQuest.errors.some((e) => e.path.includes('rewards[1].params.amount'))).toBe(true);

    const badTree = validateProgressionTreeDefinition({
      id: 'tree',
      name: 'Tree',
      currency: 'xp',
      nodes: [
        { id: 'a', name: 'A', cost: 1, requires: ['b'], effects: [] },
        { id: 'b', name: 'B', cost: 1, requires: ['a'], effects: [] },
        { id: 'a', name: 'Dup A', cost: 1, effects: [] },
      ],
    });
    expect(badTree.ok).toBe(false);
    expect(badTree.errors.some((e) => e.message.includes('duplicate node id "a"'))).toBe(true);
    expect(badTree.errors.some((e) => e.message.includes('circular progression dependency'))).toBe(true);
  });

  it('F-c5469fa7: rejects ticks duration when value is omitted', () => {
    const res = validateStatusDefinition({
      id: 'burning',
      name: 'Burning',
      tags: ['debuff'],
      stacking: 'replace',
      duration: { type: 'ticks' },
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.path.endsWith('duration.value') && e.message.includes('required'))).toBe(true);
  });

  it('F-fdad17f6: rejects duplicate stat, resource, and formula IDs in validateRulesetDefinition', () => {
    const res = validateRulesetDefinition({
      id: 'dup-ruleset',
      name: 'Dup Ruleset',
      version: '1.0.0',
      stats: [
        { id: 'might', name: 'Might', default: 5 },
        { id: 'might', name: 'Might 2', default: 6 },
      ],
      resources: [
        { id: 'mp', name: 'MP', default: 10 },
        { id: 'mp', name: 'MP 2', default: 20 },
      ],
      verbs: [
        { id: 'strike', name: 'Strike' },
        { id: 'strike', name: 'Strike 2' },
      ],
      formulas: [
        { id: 'dmg', name: 'Dmg', inputs: ['might'], output: 'hp' },
        { id: 'dmg', name: 'Dmg 2', inputs: ['might'], output: 'hp' },
      ],
      defaultModules: [],
      progressionModels: [],
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.path.endsWith('.stats[1](might).id') && e.message.includes('duplicate stat id "might"') && e.message.includes('rename'))).toBe(true);
    expect(res.errors.some((e) => e.path.endsWith('.resources[1](mp).id') && e.message.includes('duplicate resource id "mp"') && e.message.includes('rename'))).toBe(true);
    expect(res.errors.some((e) => e.path.endsWith('.verbs[1](strike).id') && e.message.includes('duplicate verb id "strike"') && e.message.includes('rename'))).toBe(true);
    expect(res.errors.some((e) => e.path.endsWith('.formulas[1](dmg).id') && e.message.includes('duplicate formula id "dmg"') && e.message.includes('rename'))).toBe(true);
  });

  it('F-52506364: reqStr, reqEnum, optEnum, and reqStrArr include sanitized received values while preserving leading phrases', () => {
    const badEntity = validateEntityBlueprint({ id: '', type: 42, name: null });
    expect(badEntity.ok).toBe(false);
    expect(badEntity.errors.some((e) => e.path.endsWith('.id') && e.message.startsWith('required non-empty string') && e.message.includes('empty string'))).toBe(true);
    expect(badEntity.errors.some((e) => e.path.endsWith('.type') && e.message.startsWith('required non-empty string') && e.message.includes('42'))).toBe(true);

    const badStatus = validateStatusDefinition({
      id: 's1',
      name: 'S1',
      tags: ['ok', 7],
      stacking: 'bad\x1b[31m\nmode',
    });
    expect(badStatus.ok).toBe(false);
    const enumErr = badStatus.errors.find((e) => e.path.endsWith('.stacking'));
    expect(enumErr?.message).toContain('must be one of: replace, stack, refresh');
    expect(enumErr?.message).toContain('bad\\x1b[31m\\nmode');
    expect(enumErr?.message).not.toContain('\x1b');
    const tagErr = badStatus.errors.find((e) => e.path.endsWith('.tags[1]'));
    expect(tagErr?.message).toContain('must be a string');
    expect(tagErr?.message).toContain('7');

    const badCue = validateSoundCueDefinition({ id: 'c1', trigger: 't', channel: 'radio' });
    expect(badCue.ok).toBe(false);
    const optEnumErr = badCue.errors.find((e) => e.path.endsWith('.channel'));
    expect(optEnumErr?.message).toContain('must be one of: ambient, stinger, voice, ui');
    expect(optEnumErr?.message).toContain('"radio"');
  });

  it('F-fa0a3d9c: rejects negative progression cost & duplicate dialogue choice.id, advises on undeclared speaker id, and guards NaN in validateAbilityPack advisories', async () => {
    const negTree = validateProgressionTreeDefinition({
      id: 'tree',
      name: 'Tree',
      currency: 'xp',
      nodes: [{ id: 'n1', name: 'N1', cost: -5, effects: [] }],
    });
    expect(negTree.ok).toBe(false);
    expect(negTree.errors.some((e) => e.path.endsWith('.nodes[0].cost') && e.message.includes('non-negative'))).toBe(true);

    const badDialogue = validateDialogueDefinition({
      id: 'd1',
      speakers: ['keeper'],
      entryNodeId: 'start',
      nodes: {
        start: {
          id: 'start',
          speaker: 'ghost-npc',
          text: 'Hi.',
          choices: [
            { id: 'dup', text: 'A', nextNodeId: 'end' },
            { id: 'dup', text: 'B', nextNodeId: 'end' },
          ],
        },
        end: { id: 'end', speaker: 'keeper', text: 'Bye.' },
      },
    });
    expect(badDialogue.ok).toBe(false);
    expect(badDialogue.errors.some((e) => e.path.endsWith('.choices[1].id') && e.message.includes('duplicate choice id "dup"'))).toBe(true);
    expect(badDialogue.advisories.some((a) => a.path.endsWith('.nodes.start.speaker') && a.message.includes('ghost-npc'))).toBe(true);

    // Invalid NaN cost/damage in one ability must not poison pack-wide avgCost/minDamage advisories
    const { validateAbilityPack } = await import('./validate.js');
    const ruleset = { stats: [{ id: 'might' }], resources: [{ id: 'stamina' }] };
    const abRes = validateAbilityPack(
      [
        {
          id: 'nan-ab',
          name: 'NaN Ab',
          verb: 'attack',
          tags: [],
          target: { type: 'single' },
          costs: [{ resourceId: 'stamina', amount: Number.NaN }],
          effects: [{ type: 'damage', params: { amount: Number.NaN } }],
          cooldown: 1,
        },
        {
          id: 'cheap-strong',
          name: 'Cheap Strong',
          verb: 'attack',
          tags: [],
          target: { type: 'single' },
          costs: [{ resourceId: 'stamina', amount: 1 }],
          effects: [{ type: 'damage', params: { amount: 20 } }],
          cooldown: 1,
        },
        {
          id: 'expensive-weak',
          name: 'Expensive Weak',
          verb: 'attack',
          tags: [],
          target: { type: 'single' },
          costs: [{ resourceId: 'stamina', amount: 10 }],
          effects: [{ type: 'damage', params: { amount: 2 } }],
          cooldown: 1,
        },
      ],
      ruleset,
    );
    expect(abRes.ok).toBe(false);
    expect(abRes.advisories.some((a) => a.message.includes('Expensive Weak') && a.message.includes('lowest damage'))).toBe(true);
  });

  it('F-e06ded62: sanitizes ANSI/control characters in duplicate/ref diagnostics across status, quest, dialogue, progression, and ability validators', async () => {
    const { validateAbilityPack } = await import('./validate.js');
    const dirty = 'bad\x1b[31m\nid';
    const assertClean = (items: Array<{ path: string; message: string }>) => {
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(item.path).not.toContain('\x1b');
        expect(item.path).not.toContain('\n');
        expect(item.message).not.toContain('\x1b');
        expect(item.message).not.toContain('\n');
      }
    };

    const stRes = validateStatusDefinitionPack(
      [
        { id: dirty, name: 'S1', tags: ['t\x1b[32m\nbad'], stacking: 'replace' },
        { id: dirty, name: 'S2', tags: [], stacking: 'replace' },
      ],
      ['buff'],
    );
    assertClean(stRes.errors);
    expect(stRes.errors.some((e) => e.message.includes('bad\\x1b[31m\\nid'))).toBe(true);

    const qRes = validateQuestDefinition({
      id: 'q1',
      name: 'Q1',
      stages: [
        { id: dirty, name: 'S1', nextStage: 'missing\x1b[33m\nstage' },
        { id: dirty, name: 'S2', failStage: 'fail\x1b[34m\nstage' },
      ],
    });
    assertClean(qRes.errors);
    expect(qRes.errors.some((e) => e.message.includes('bad\\x1b[31m\\nid'))).toBe(true);

    const dRes = validateDialogueDefinition({
      id: 'd1',
      speakers: ['npc'],
      entryNodeId: 'missing\x1b[35m\nentry',
      nodes: {
        [dirty]: {
          id: 'other\x1b[36m\nid',
          text: 'hi',
          nextNodeId: 'ghost\x1b[37m\nnext',
          choices: [{ id: 'c1', text: 'go', nextNodeId: 'ghost\x1b[31m\nchoice' }],
        },
      },
    });
    assertClean(dRes.errors);
    expect(dRes.errors.some((e) => e.message.includes('missing\\x1b[35m\\nentry'))).toBe(true);

    const pRes = validateProgressionTreeDefinition({
      id: 't1',
      name: 'T1',
      currency: 'xp',
      nodes: [
        { id: dirty, name: 'N1', cost: 1, requires: ['missing\x1b[32m\nreq'], effects: [] },
        { id: dirty, name: 'N2', cost: 1, effects: [] },
      ],
    });
    assertClean(pRes.errors);
    expect(pRes.errors.some((e) => e.message.includes('bad\\x1b[31m\\nid'))).toBe(true);

    const abRes = validateAbilityPack(
      [
        { id: dirty, name: dirty, verb: 'cast', tags: [], target: { type: 'single' }, costs: [{ resourceId: 'res\x1b[33m\nbad', amount: 1 }], effects: [] },
        { id: dirty, name: 'Ab2', verb: 'cast', tags: [], target: { type: 'single' }, effects: [] },
      ],
      { stats: [{ id: 'might' }], resources: [{ id: 'mana' }] },
    );
    assertClean(abRes.errors);
    assertClean(abRes.advisories);
    expect(abRes.errors.some((e) => e.message.includes('bad\\x1b[31m\\nid'))).toBe(true);
  });

  it('F-51449a13: validateStatusPackAgainstRuleset and validateStatusDefinitionPack guard non-object ruleset and non-array knownTags', () => {
    const badRuleset = validateStatusPackAgainstRuleset(
      [],
      null as unknown as { contentConventions?: { statusTags?: string[] } },
    );
    expect(badRuleset.ok).toBe(false);
    expect(badRuleset.errors.some((e) => e.path.endsWith('.ruleset') && e.message.includes('got null'))).toBe(true);

    const badKnownTags = validateStatusDefinitionPack([], 42 as unknown as string[]);
    expect(badKnownTags.ok).toBe(false);
    expect(badKnownTags.errors.some((e) => e.path.endsWith('.knownTags') && e.message.includes('got 42'))).toBe(true);
  });

  it('F-8c158d49: statusTags vocabulary error lists declared tags and validator helpers include (got ...)', async () => {
    const unknownTag = validateStatusDefinitionPack(
      [{ id: 's1', name: 'S1', tags: ['made-up'], stacking: 'replace' }],
      ['debuff', 'buff', 'control'],
    );
    expect(unknownTag.ok).toBe(false);
    const vocabErr = unknownTag.errors.find((e) => e.path.endsWith('.tags[0]'));
    expect(vocabErr?.message).toContain('not in the declared statusTags vocabulary');
    expect(vocabErr?.message).toContain('buff, control, debuff');

    const badEntity = validateEntityBlueprint({
      id: 'e1',
      type: 'npc',
      name: 'E1',
      aiProfile: 123,
      tags: 'not-array',
      relations: { hero: [] },
      equipment: { main: 99 },
    });
    expect(badEntity.ok).toBe(false);
    expect(badEntity.errors.find((e) => e.path.endsWith('.aiProfile'))?.message).toContain('(got 123)');
    expect(badEntity.errors.find((e) => e.path.endsWith('.tags'))?.message).toContain('(got "not-array")');
    expect(badEntity.errors.find((e) => e.path.endsWith('.relations.hero'))?.message).toContain('(got array)');
    expect(badEntity.errors.find((e) => e.path.endsWith('.equipment.main'))?.message).toContain('(got 99)');

    const { validateBuildCatalog } = await import('./build-catalog.js');
    const badCatalog = validateBuildCatalog({ requiredFlaws: 'two', maxTraits: -1, traits: 'nope' });
    expect(badCatalog.ok).toBe(false);
    expect(badCatalog.errors.find((e) => e.path.endsWith('.requiredFlaws'))?.message).toContain('(got "two")');
    expect(badCatalog.errors.find((e) => e.path.endsWith('.maxTraits'))?.message).toContain('(got -1)');
    expect(badCatalog.errors.find((e) => e.path.endsWith('.traits'))?.message).toContain('(got "nope")');
  });
});
