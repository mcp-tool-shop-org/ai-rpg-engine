// Jade Veil — feudal mystery ronin starter content
// 5 zones, 3 NPCs, 2 enemies, 1 dialogue, 2 districts

import type { EntityState, ZoneState, GameManifest, ActionIntent, WorldState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { DialogueDefinition, ProgressionTreeDefinition, AbilityDefinition, StatusDefinition, QuestDefinition, ContentPack, EntityAiState, EntityBlueprint, ZoneDefinition } from '@ai-rpg-engine/content-schema';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import type { ItemCatalog } from '@ai-rpg-engine/equipment';
import type { DistrictDefinition, EncounterDefinition, BossDefinition, CurrencyReward, EncounterSpawnContent } from '@ai-rpg-engine/modules';
import { roninMinimalRuleset } from './ruleset.js';

export const manifest: GameManifest = {
  id: 'jade-veil',
  title: 'Jade Veil',
  version: '4.1.1',
  engineVersion: '>=4.0.0 <5.0.0',
  ruleset: 'ronin-minimal',
  modules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
  contentPacks: ['jade-veil'],
};

// --- Player ---

export const player: EntityState = {
  id: 'player',
  blueprintId: 'player',
  type: 'player',
  name: 'Ronin',
  tags: ['player', 'ronin', 'masterless'],
  stats: { discipline: 5, perception: 6, composure: 4 },
  resources: { hp: 20, maxHp: 20, stamina: 5, honor: 25, ki: 15 },
  statuses: [],
  // F-86b9145d: the same katana the kensei archetype starts with also rides
  // the authored player, so the equip loop is reachable without character
  // creation (created kensei characters carry it via startingInventory).
  inventory: ['katana'],
  zoneId: 'castle-gate',
};

// --- NPCs ---

export const lordTakeda: EntityState = {
  id: 'lord-takeda',
  blueprintId: 'lord-takeda',
  type: 'npc',
  name: 'Lord Takeda',
  // 'named' (V3R-NPC-2, v3.0 Living NPCs remediation): the poisoned lord at
  // the heart of the court intrigue — a notable, non-recruitable story NPC.
  // Makes him live in npc-agency's social/PEOPLE layer without an `ai`
  // block, which would wrongly make him a combatant.
  tags: ['npc', 'noble', 'poisoned', 'bedridden', 'named'],
  stats: { discipline: 6, perception: 4, composure: 7 },
  resources: { hp: 5, stamina: 2, honor: 28 },
  statuses: [],
  zoneId: 'lords-chamber',
};

export const ladyHimiko: EntityState = {
  id: 'lady-himiko',
  blueprintId: 'lady-himiko',
  type: 'npc',
  name: 'Lady Himiko',
  tags: ['npc', 'noble', 'suspect', 'recruitable', 'diplomat'],
  stats: { discipline: 3, perception: 5, composure: 7 },
  // maxHp/maxStamina (F-4b9c5aee): a recruitable companion needs the same
  // resources shape enemies carry — entityHpRatio/regen both read the max
  // fields, and without them the entity always reads as full HP regardless
  // of true damage taken.
  resources: { hp: 8, maxHp: 8, stamina: 2, maxStamina: 2, honor: 22 },
  statuses: [],
  zoneId: 'great-hall',
  custom: {
    companionRole: 'diplomat',
    companionAbilities: 'faction-route,rumor-suppression',
    personalGoal: 'Protect her husband and expose the true poisoner',
  },
};

export const magistrateSato: EntityState = {
  id: 'magistrate-sato',
  blueprintId: 'magistrate-sato',
  type: 'npc',
  name: 'Magistrate Sato',
  tags: ['npc', 'official', 'investigator', 'recruitable', 'scout'],
  stats: { discipline: 4, perception: 7, composure: 5 },
  // maxHp/maxStamina (F-4b9c5aee) — see Lady Himiko's comment above.
  resources: { hp: 10, maxHp: 10, stamina: 2, maxStamina: 2, honor: 20 },
  statuses: [],
  zoneId: 'great-hall',
  custom: {
    companionRole: 'scout',
    companionAbilities: 'scholarly-insight,witness-calming',
    personalGoal: 'Solve the poisoning through proper legal channels',
  },
};

// --- Enemies ---

export const shadowAssassin: EntityState = {
  id: 'shadow-assassin',
  blueprintId: 'shadow-assassin',
  type: 'enemy',
  name: 'Shadow Assassin',
  tags: ['enemy', 'assassin', 'hidden', 'role:skirmisher'],
  stats: { discipline: 7, perception: 5, composure: 6 },
  resources: { hp: 14, stamina: 6, ki: 20 },
  statuses: [],
  zoneId: 'hidden-passage',
  ai: { profileId: 'calculating', goals: ['eliminate-target'], fears: ['exposure', 'outnumbered'], alertLevel: 0, knowledge: {} },
};

export const corruptSamurai: EntityState = {
  id: 'corrupt-samurai',
  blueprintId: 'corrupt-samurai',
  type: 'enemy',
  name: 'Corrupt Samurai',
  tags: ['enemy', 'samurai', 'traitor', 'role:boss'],
  stats: { discipline: 6, perception: 4, composure: 3 },
  resources: { hp: 18, maxHp: 18, stamina: 5, maxStamina: 5, honor: 5 },
  statuses: [],
  zoneId: 'castle-gate',
  resistances: { fear: 'immune' },
  ai: { profileId: 'cautious', goals: ['guard-passage', 'conceal-guilt'], fears: ['accusation'], alertLevel: 0, knowledge: {} },
};

export const castleGuard: EntityState = {
  id: 'castle-guard',
  blueprintId: 'castle-guard',
  type: 'enemy',
  name: 'Castle Guard',
  tags: ['enemy', 'samurai', 'loyal', 'role:bodyguard'],
  stats: { discipline: 5, perception: 4, composure: 5 },
  resources: { hp: 18, stamina: 4, honor: 20 },
  statuses: [],
  zoneId: 'castle-gate',
  resistances: { stance: 'resistant' },
  ai: { profileId: 'territorial', goals: ['protect-castle', 'challenge-intruders'], fears: ['dishonor'], alertLevel: 0, knowledge: {} },
};

// --- Boss Definition ---

export const corruptSamuraiBoss: BossDefinition = {
  entityId: 'corrupt-samurai',
  phases: [
    {
      hpThreshold: 0.5,
      narrativeKey: 'fury-unleashed',
      addTags: ['enraged', 'reckless'],
    },
    {
      hpThreshold: 0.25,
      narrativeKey: 'final-stance',
      addTags: ['desperate', 'cornered'],
      removeTags: ['enraged'],
    },
  ],
};

// --- Encounters ---

export const gatePatrol: EncounterDefinition = {
  id: 'gate-patrol',
  name: 'Gate Patrol',
  participants: [
    { entityId: 'castle-guard', role: 'bodyguard' },
    { entityId: 'corrupt-samurai', role: 'boss' },
  ],
  composition: 'patrol',
  validZoneIds: ['castle-gate', 'great-hall'],
  narrativeHooks: { tone: 'formal', trigger: 'Armored guards patrol the castle corridors.', stakes: 'Suspicion falls on the masterless.' },
};

export const teaGardenAmbush: EncounterDefinition = {
  id: 'tea-garden-ambush',
  name: 'Tea Garden Ambush',
  participants: [
    { entityId: 'shadow-assassin', role: 'skirmisher' },
    { entityId: 'shadow-assassin', role: 'skirmisher' },
  ],
  composition: 'ambush',
  validZoneIds: ['tea-garden'],
  narrativeHooks: { tone: 'sudden', trigger: 'Shadows move among the cherry blossoms.', stakes: 'The assassin strikes without warning.' },
};

export const lordsChamberShowdown: EncounterDefinition = {
  id: 'lords-chamber-showdown',
  name: "Lord's Chamber Showdown",
  participants: [
    { entityId: 'corrupt-samurai', role: 'boss' },
    { entityId: 'castle-guard', role: 'bodyguard' },
  ],
  composition: 'boss-fight',
  validZoneIds: ['lords-chamber'],
  narrativeHooks: { tone: 'climactic', trigger: 'The traitor reveals himself at last.', stakes: 'Justice or death in the lord\'s own chamber.' },
};


/**
 * The castle's standing watch as a SPAWNABLE patrol. gate-patrol (above) is
 * authored with the corrupt samurai himself in it — he is the unique
 * `role:boss` and the CLI's victory check live-scans role:boss hostiles, so
 * cloning him from a random table could double the villain or un-win a won
 * game. That definition stays a placed set-piece; this guard pair is what a
 * random castle patrol actually looks like.
 */
export const corridorWatch: EncounterDefinition = {
  id: 'corridor-watch',
  name: 'Corridor Watch',
  participants: [
    { entityId: 'castle-guard', role: 'bodyguard' },
    { entityId: 'castle-guard', role: 'bodyguard' },
  ],
  composition: 'patrol',
  validZoneIds: ['castle-gate', 'great-hall'],
  narrativeHooks: { tone: 'formal', trigger: 'Sandaled footfalls echo in strict cadence.', stakes: 'A masterless sword invites questions.' },
};

// --- Encounter spawn wiring (F-ENG005-encounter-spawn-wiring) ---
//
// Per-zone encounter tables — the moral equivalent of content-schema's
// ZoneDefinition.encounterTable (string[]; weight is repetition).
// Loyal guard pairs walk the gate and hall (corridor-watch — see its note:
// gate-patrol as authored contains the unique role:boss villain and so stays
// a placed set-piece, never a random spawn); assassins strike in the tea
// garden. The lord's-chamber showdown is the placed boss set-piece.

export const encounterSpawnContent = {
  encounters: [gatePatrol, corridorWatch, teaGardenAmbush, lordsChamberShowdown],
  entityTemplates: [castleGuard, shadowAssassin],
  zoneTables: {
    'castle-gate': ['corridor-watch', 'corridor-watch'],
    'great-hall': ['corridor-watch'],
    'tea-garden': ['tea-garden-ambush', 'tea-garden-ambush'],
  },
} satisfies EncounterSpawnContent;

// --- Zones ---

export const zones: ZoneState[] = [
  {
    id: 'castle-gate',
    roomId: 'castle',
    name: 'Castle Gate',
    tags: ['exterior', 'guarded', 'formal'],
    neighbors: ['great-hall', 'tea-garden'],
    light: 4,
    interactables: ['iron-bound gates', 'stone lanterns', 'guard post'],
  },
  {
    id: 'great-hall',
    roomId: 'castle',
    name: 'Great Hall',
    tags: ['interior', 'formal', 'political'],
    neighbors: ['castle-gate', 'lords-chamber', 'tea-garden'],
    light: 4,
    interactables: ['audience dais', 'clan banners', 'ceremonial weapons'],
  },
  {
    id: 'tea-garden',
    roomId: 'castle',
    name: 'Tea Garden',
    tags: ['exterior', 'tranquil', 'social'],
    neighbors: ['castle-gate', 'great-hall', 'hidden-passage'],
    light: 4,
    interactables: ['stone bench', 'koi pond', 'cherry blossoms'],
  },
  {
    id: 'lords-chamber',
    roomId: 'castle',
    name: 'Lord\'s Chamber',
    tags: ['interior', 'private', 'guarded'],
    neighbors: ['great-hall', 'hidden-passage'],
    light: 2,
    interactables: ['sickbed', 'medicine tray', 'half-eaten meal'],
    hazards: ['poison-residue'],
  },
  {
    id: 'hidden-passage',
    roomId: 'castle',
    name: 'Hidden Passage',
    tags: ['interior', 'hidden', 'dark', 'dangerous', 'chokepoint'],
    neighbors: ['lords-chamber', 'tea-garden'],
    light: 1,
    interactables: ['secret door mechanism', 'poison vials', 'bloody cloth'],
    hazards: ['shadow-watch'],
  },
];

// --- Dialogue ---

export const magistrateDialogue: DialogueDefinition = {
  id: 'magistrate-briefing',
  speakers: ['magistrate-sato'],
  entryNodeId: 'greeting',
  nodes: {
    greeting: {
      id: 'greeting',
      speaker: 'Magistrate Sato',
      text: 'A ronin. Convenient. The lord was poisoned during the evening meal. Everyone at the table is a suspect — including his wife.',
      choices: [
        {
          id: 'ask-suspects',
          text: 'Who else was at the table?',
          nextNodeId: 'suspect-list',
        },
        {
          id: 'ask-poison',
          text: 'What kind of poison?',
          nextNodeId: 'poison-details',
        },
        {
          id: 'ask-authority',
          text: 'Why bring in a masterless warrior?',
          nextNodeId: 'ronin-role',
        },
      ],
    },
    'suspect-list': {
      id: 'suspect-list',
      speaker: 'Magistrate Sato',
      text: 'Lady Himiko, Captain Endo, the tea master, and the lord\'s own brother. Each had motive. Each had access. Tread carefully — a false accusation costs more than face.',
      choices: [
        {
          id: 'understood',
          text: 'I will investigate quietly.',
          nextNodeId: 'end-gift',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'magistrate-briefed', value: true } }],
        },
      ],
    },
    'poison-details': {
      id: 'poison-details',
      speaker: 'Magistrate Sato',
      text: 'Slow-acting. Not meant to kill quickly — meant to weaken over days. Someone wants him alive but powerless. That narrows the motive considerably.',
      choices: [
        {
          id: 'continue',
          text: 'A political poison, then.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'magistrate-briefed', value: true } }],
        },
      ],
    },
    'ronin-role': {
      id: 'ronin-role',
      speaker: 'Magistrate Sato',
      text: 'Because you owe no clan loyalty. You cannot be compromised by allegiance. That makes you either the perfect investigator or the perfect scapegoat.',
      choices: [
        {
          id: 'accept',
          text: 'I accept that risk.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'magistrate-briefed', value: true } }],
        },
      ],
    },
    'end-gift': {
      id: 'end-gift',
      speaker: 'Magistrate Sato',
      text: 'Take this incense kit. It reveals traces of certain compounds. And ronin — your honor here will speak louder than your blade.',
    },
    'end-info': {
      id: 'end-info',
      speaker: 'Magistrate Sato',
      text: 'The summit resumes at dawn. Find the poisoner before then, or the Takeda clan falls.',
    },
  },
};

// --- Quests (F-ENG005-quest-loop-min) ---
//
// Two authored QuestDefinitions — the explicit reason to keep digging.
// Wired via buildWorldStack's `quests` config in setup.ts; quest-core
// validates them at construction (fail loud) and drives offer -> track ->
// complete -> reward off the live event stream. Both are completable inside
// a normal session with the shipped world alone: the shadow assassin stands
// placed in the hidden passage, and the corrupt samurai stands placed at the
// castle gate.
//
// Quest 2's offer trigger is deliberately NOT the castle gate itself: the
// corrupt samurai (its kill target) is placed there, but castle-gate is also
// the player's START zone — the initial placement never emits a
// world.zone.entered event (only a subsequent `move` does), so a trigger
// keyed to castle-gate would only fire on a LATER return visit. Keying the
// offer to lords-chamber instead (the room the poisoning happened in) avoids
// that fragility and fits the investigation's climax: seeing the evidence
// firsthand is what sends the ronin back to the gate to confront the guard
// captain. The kill itself has no zone dependency, so it resolves whenever
// the player finally corners him.

export const voicesInTheCourtQuest: QuestDefinition = {
  id: 'voices-in-the-court',
  name: 'Voices in the Court',
  // Offered on stepping into the great hall — the court's own ground.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'great-hall' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'reach-the-hidden-passage',
      name: 'Reach the Hidden Passage',
      description: 'A rumor points to a passage hidden behind the tea garden',
      objectives: ['Find the Hidden Passage'],
      triggers: [
        {
          event: 'world.zone.entered',
          condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'hidden-passage' } },
          effect: { type: 'advance', params: {} },
        },
      ],
      nextStage: 'silence-the-shadow',
    },
    {
      id: 'silence-the-shadow',
      name: 'Silence the Shadow',
      description: 'A shadow assassin waits in the dark for a clean strike',
      objectives: ['Defeat the Shadow Assassin'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'shadow-assassin' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [{ type: 'xp', params: { amount: 20 } }],
};

export const unmaskTheTraitorQuest: QuestDefinition = {
  id: 'unmask-the-traitor',
  name: 'Unmask the Traitor',
  // Offered on entering the lord's own chamber — the scene of the poisoning.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'lords-chamber' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'confront-the-traitor',
      name: 'Confront the Traitor',
      description: 'The corrupt samurai guards the gate — and a secret',
      objectives: ['Defeat the Corrupt Samurai'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'corrupt-samurai' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [
    { type: 'xp', params: { amount: 30 } },
    { type: 'item', params: { itemId: 'wakizashi' } },
  ],
};

export const roninQuests: QuestDefinition[] = [voicesInTheCourtQuest, unmaskTheTraitorQuest];

// --- Districts ---

export const districts: DistrictDefinition[] = [
  {
    id: 'castle-proper',
    name: 'Castle Proper',
    zoneIds: ['castle-gate', 'great-hall', 'lords-chamber'],
    tags: ['noble', 'formal'],
    controllingFaction: 'takeda-clan',
  },
  {
    id: 'servant-ward',
    name: 'Servant Ward',
    zoneIds: ['tea-garden', 'hidden-passage'],
    tags: ['common', 'accessible'],
  },
];

// --- Progression Trees ---

export const wayOfTheBladeTree: ProgressionTreeDefinition = {
  id: 'way-of-the-blade',
  name: 'Way of the Blade',
  currency: 'xp',
  nodes: [
    {
      id: 'steady-hand',
      name: 'Steady Hand',
      cost: 10,
      effects: [{ type: 'stat-boost', params: { stat: 'discipline', amount: 1 } }],
    },
    {
      id: 'inner-calm',
      name: 'Inner Calm',
      cost: 15,
      effects: [
        { type: 'resource-boost', params: { resource: 'ki', amount: 5 } },
        { type: 'stat-boost', params: { stat: 'composure', amount: 1 } },
      ],
    },
    {
      id: 'righteous-fury',
      name: 'Righteous Fury',
      cost: 25,
      requires: ['steady-hand'],
      effects: [
        { type: 'stat-boost', params: { stat: 'discipline', amount: 2 } },
        { type: 'grant-tag', params: { tag: 'righteous' } },
      ],
    },
  ],
};

// --- Items ---

export const incenseKitEffect = {
  itemId: 'incense-kit',
  use: (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
    const actor = world.entities[action.actorId];
    if (!actor) return [];
    const previous = actor.resources.ki ?? 0;
    actor.resources.ki = Math.min(20, previous + 5);
    return [{
      id: '',
      tick: action.issuedAtTick,
      type: 'resource.changed',
      actorId: action.actorId,
      payload: {
        entityId: actor.id,
        resource: 'ki',
        previous,
        current: actor.resources.ki,
        delta: actor.resources.ki - previous,
      },
    }];
  },
};

// --- Progression Rewards (T0-progression-ceiling) ---
//
// Kills alone cannot complete the way tree: 3 enemies x 15 = 45 XP vs a 50 XP tree. Max earnable: 45 + 5 (magistrate counsel) + 10 (5 zones x 2) + 10 (corrupt-samurai bonus) = 70 >= 50.
// Non-combat sources: a completed counsel with the magistrate, walking every road of the province, and cutting down the corrupt samurai.
// content-truth.test.ts pins this arithmetic against the live content.

/** Flat XP amounts per source — exported so tests can pin the progression arithmetic. */
export const xpAwards = {
  kill: 15,
  dialogueComplete: 5,
  firstVisit: 2,
  bossBonus: 10,
} as const;

/** Award `amount` once per unique key, tracked in world.globals (rides saves). */
function oncePer(
  amount: number,
  keyOf: (event: ResolvedEvent) => string | undefined,
): CurrencyReward['amount'] {
  return (event, world) => {
    const k = keyOf(event);
    if (!k) return 0;
    const flag = `xp-awarded:${k}`;
    if (world.globals[flag]) return 0;
    world.globals[flag] = true;
    return amount;
  };
}

/** Only the player earns exploration/story XP (NPC movement must not consume the once-gates). */
const playerOnly: CurrencyReward['recipient'] = (event, world) =>
  event.actorId === world.playerId ? event.actorId : undefined;

export const progressionRewards: CurrencyReward[] = [
  { eventPattern: 'combat.entity.defeated', currencyId: 'xp', amount: xpAwards.kill, recipient: 'actor' },
  {
    eventPattern: 'combat.entity.defeated',
    currencyId: 'xp',
    amount: oncePer(xpAwards.bossBonus, (e) =>
      e.payload.entityId === 'corrupt-samurai' ? 'boss:corrupt-samurai' : undefined),
    recipient: 'actor',
  },
  {
    eventPattern: 'dialogue.ended',
    currencyId: 'xp',
    amount: oncePer(xpAwards.dialogueComplete, (e) => `dialogue:${String(e.payload.dialogueId)}`),
    recipient: playerOnly,
  },
  {
    eventPattern: 'world.zone.entered',
    currencyId: 'xp',
    amount: oncePer(xpAwards.firstVisit, (e) => `zone:${String(e.payload.zoneId)}`),
    recipient: playerOnly,
  },
];

// --- Abilities ---

export const iaijutsuStrike: AbilityDefinition = {
  id: 'iaijutsu-strike',
  name: 'Iaijutsu Strike',
  verb: 'use-ability',
  tags: ['martial', 'combat', 'damage'],
  costs: [
    { resourceId: 'stamina', amount: 3 },
    { resourceId: 'ki', amount: 5 },
  ],
  target: { type: 'single' },
  checks: [{ stat: 'discipline', difficulty: 8, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 7, damageType: 'blade' } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'ronin' } }],
  ui: {
    text: 'Draw, cut, sheathe. One motion. One chance.',
    hitText: 'The blade whispers. A line of crimson blooms.',
    missText: 'The draw is slow. The moment passes.',
    soundCue: 'ability.iaijutsu-strike',
  },
};

export const innerCalm: AbilityDefinition = {
  id: 'inner-calm',
  name: 'Inner Calm',
  verb: 'use-ability',
  tags: ['spiritual', 'buff', 'support'],
  costs: [{ resourceId: 'stamina', amount: 2 }],
  target: { type: 'self' },
  checks: [{ stat: 'composure', difficulty: 6, onFail: 'abort' }],
  effects: [
    { type: 'resource-modify', target: 'actor', params: { resource: 'ki', amount: 8 } },
    { type: 'heal', target: 'actor', params: { amount: 3, resource: 'hp' } },
    { type: 'stat-modify', target: 'actor', params: { stat: 'perception', amount: 1 } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'ronin' } }],
  ui: {
    text: 'Center your breathing. Let the world fall silent.',
    hitText: 'Ki flows. The mind sharpens.',
    missText: 'The mind is too turbulent. Calm does not come.',
    soundCue: 'ability.inner-calm',
  },
};

export const bladeWard: AbilityDefinition = {
  id: 'blade-ward',
  name: 'Blade Ward',
  verb: 'use-ability',
  tags: ['martial', 'combat', 'debuff', 'defensive'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'ki', amount: 3 },
  ],
  target: { type: 'single' },
  checks: [{ stat: 'perception', difficulty: 7, onFail: 'abort' }],
  effects: [
    { type: 'apply-status', target: 'target', params: { statusId: 'off-balance', duration: 2, stacking: 'replace' } },
    { type: 'stat-modify', target: 'target', params: { stat: 'discipline', amount: -2 } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'honor', amount: 2 } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'ronin' } }],
  ui: {
    text: "Read the opponent's intent. Deflect and disrupt.",
    hitText: 'The parry finds its mark — your opponent stumbles.',
    missText: 'You misread the strike. The ward fails.',
    soundCue: 'ability.blade-ward',
  },
};

export const centeredMind: AbilityDefinition = {
  id: 'centered-mind',
  name: 'Centered Mind',
  verb: 'use-ability',
  tags: ['discipline', 'support', 'cleanse'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'ki', amount: 3 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'composure', difficulty: 6, onFail: 'abort' }],
  effects: [
    { type: 'remove-status-by-tag', target: 'actor', params: { tags: 'fear,control' } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'ronin' } }],
  ui: {
    text: 'Still the mind. Let the storm pass through you.',
    hitText: 'Inner calm restores — clarity returns like morning light.',
    missText: 'The turmoil runs deeper than meditation can reach.',
    soundCue: 'ability.centered-mind',
  },
};

export const roninAbilities: AbilityDefinition[] = [iaijutsuStrike, innerCalm, bladeWard, centeredMind];

// --- Status Definitions ---

export const roninStatusDefinitions: StatusDefinition[] = [
  {
    id: 'off-balance',
    name: 'Off-Balance',
    tags: ['stance', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 2 },
    ui: { icon: '⚖️', color: '#3498db', description: 'Footing disrupted — vulnerable to follow-up' },
  },
];

// --- Pack Metadata ---

export const packMeta: PackMetadata = {
  id: 'jade-veil',
  name: 'Jade Veil',
  tagline: 'Every accusation costs honor. Every silence costs lives.',
  genres: ['historical', 'mystery'],
  difficulty: 'advanced',
  tones: ['atmospheric', 'tense'],
  tags: ['feudal', 'ronin', 'investigation', 'honor', 'poison', 'court'],
  engineVersion: '>=4.0.0 <5.0.0',
  version: '4.1.1',
  description: 'Investigate a lord\'s poisoning in a feudal castle where every accusation costs honor. Navigate court politics, duel suspects, and find the truth before dawn.',
  narratorTone: 'feudal court, restrained, precise, weighted with consequence',
};

// --- Build Catalog ---

export const buildCatalog: BuildCatalog = {
  packId: 'jade-veil',
  statBudget: 3,
  maxTraits: 3,
  requiredFlaws: 1,
  archetypes: [
    {
      id: 'kensei',
      name: 'Kensei',
      description: 'Sword saint — discipline made flesh',
      statPriorities: { discipline: 6, perception: 4, composure: 4 },
      // 'ronin' is the pack-identity tag every ability requirement gates on
      // (T0-tag-gate: a created character without it hides gated abilities).
      startingTags: ['ronin', 'blade-master', 'martial'],
      startingInventory: ['katana'],
      progressionTreeId: 'way-of-the-blade',
    },
    {
      id: 'investigator',
      name: 'Investigator',
      description: 'Sees what others overlook, hears what others silence',
      statPriorities: { discipline: 3, perception: 6, composure: 5 },
      startingTags: ['ronin', 'keen-eye', 'methodical'],
      progressionTreeId: 'way-of-the-blade',
    },
    {
      id: 'courtier',
      name: 'Courtier',
      description: 'Navigates politics with grace and calculated silence',
      statPriorities: { discipline: 4, perception: 4, composure: 6 },
      resourceOverrides: { honor: 28 },
      startingTags: ['ronin', 'courtly', 'composed'],
      progressionTreeId: 'way-of-the-blade',
    },
  ],
  backgrounds: [
    {
      id: 'fallen-samurai',
      name: 'Fallen Samurai',
      description: 'Once served a lord — now serves only justice',
      statModifiers: { discipline: 1, composure: -1 },
      startingTags: ['disgraced'],
    },
    {
      id: 'merchants-guard',
      name: 'Merchant\'s Guard',
      description: 'Protected caravans, learned to read people',
      statModifiers: { perception: 1, discipline: -1 },
      startingTags: ['street-smart'],
    },
    {
      id: 'temple-student',
      name: 'Temple Student',
      description: 'Trained in martial arts and meditation at a mountain temple',
      statModifiers: { composure: 1 },
      startingTags: ['temple-trained'],
    },
  ],
  traits: [
    {
      id: 'immovable-stance',
      name: 'Immovable Stance',
      description: 'Rooted and centered in any confrontation',
      category: 'perk',
      effects: [{ type: 'resource-modifier', resource: 'ki', amount: 3 }],
    },
    {
      id: 'keen-senses',
      name: 'Keen Senses',
      description: 'Notices details others miss',
      category: 'perk',
      effects: [
        { type: 'stat-modifier', stat: 'perception', amount: 1 },
        { type: 'grant-tag', tag: 'observant' },
      ],
    },
    {
      id: 'stained-honor',
      name: 'Stained Honor',
      description: 'A past failure haunts your reputation',
      category: 'flaw',
      effects: [{ type: 'resource-modifier', resource: 'honor', amount: -3 }],
    },
    {
      id: 'hot-blooded',
      name: 'Hot-Blooded',
      description: 'Quick to anger, slow to forgive',
      category: 'flaw',
      effects: [
        { type: 'stat-modifier', stat: 'composure', amount: -1 },
        { type: 'grant-tag', tag: 'impulsive' },
      ],
      incompatibleWith: ['immovable-stance'],
    },
  ],
  disciplines: [
    {
      id: 'poison-expert',
      name: 'Poison Expert',
      description: 'Understands toxins — how to identify, create, and counter them',
      grantedVerb: 'analyze',
      passive: { type: 'stat-modifier', stat: 'perception', amount: 1 },
      drawback: { type: 'resource-modifier', resource: 'honor', amount: -2 },
    },
    {
      id: 'shadow-step',
      name: 'Shadow Step',
      description: 'Moves unseen through guarded spaces',
      grantedVerb: 'infiltrate',
      passive: { type: 'stat-modifier', stat: 'discipline', amount: 1 },
      drawback: { type: 'faction-modifier', faction: 'takeda-clan', amount: -10 },
    },
  ],
  crossTitles: [
    { archetypeId: 'kensei', disciplineId: 'poison-expert', title: 'Venomed Blade', tags: ['venomed-blade'] },
    { archetypeId: 'kensei', disciplineId: 'shadow-step', title: 'Ghost Ronin', tags: ['ghost-ronin'] },
    { archetypeId: 'investigator', disciplineId: 'poison-expert', title: 'Toxin Scholar', tags: ['toxin-scholar'] },
    { archetypeId: 'investigator', disciplineId: 'shadow-step', title: 'Silent Witness', tags: ['silent-witness'] },
    { archetypeId: 'courtier', disciplineId: 'poison-expert', title: 'Jade Serpent', tags: ['jade-serpent'] },
    { archetypeId: 'courtier', disciplineId: 'shadow-step', title: 'Silk Shadow', tags: ['silk-shadow'] },
  ],
  entanglements: [
    {
      id: 'courtier-shadow',
      archetypeId: 'courtier',
      disciplineId: 'shadow-step',
      description: 'Courtiers who sneak through shadows lose the trust they built in the open',
      effects: [{ type: 'grant-tag', tag: 'double-faced' }],
    },
  ],
};

export const itemCatalog: ItemCatalog = {
  items: [
    {
      id: 'katana',
      name: 'Katana',
      description: 'A curved blade of folded steel — the soul of a warrior.',
      slot: 'weapon',
      rarity: 'uncommon',
      statModifiers: { discipline: 1 },
      grantedTags: ['armed', 'blade-wielder'],
      grantedVerbs: ['strike'],
      provenance: { origin: 'Unknown master smith', lore: 'The blade bears no clan mark — like its wielder' },
    },
    {
      id: 'wakizashi',
      name: 'Wakizashi',
      description: 'A short companion blade — for close quarters and last resorts.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { discipline: 1 },
      grantedTags: ['armed', 'close-quarters'],
    },
    {
      id: 'silk-kimono',
      name: 'Silk Kimono',
      description: 'Fine court attire that commands respect.',
      slot: 'armor',
      rarity: 'common',
      resourceModifiers: { hp: 2 },
      grantedTags: ['courtly'],
      statModifiers: { composure: 1 },
    },
    {
      id: 'jade-pendant',
      name: 'Jade Pendant',
      description: 'A carved jade stone on a silk cord — a ward against deception.',
      slot: 'accessory',
      rarity: 'uncommon',
      grantedTags: ['jade-protected'],
      statModifiers: { perception: 1 },
      provenance: { origin: 'Temple of the Jade Mountain', flags: ['blessed'], lore: 'Said to glow faintly in the presence of lies' },
    },
    {
      id: 'incense-kit',
      name: 'Incense Kit',
      description: 'Ritual incense for meditation and trace detection.',
      slot: 'tool',
      rarity: 'common',
      grantedTags: ['analyst'],
      grantedVerbs: ['detect'],
    },
    {
      id: 'magistrate-seal',
      name: 'Magistrate\'s Seal',
      description: 'An official seal granting authority to investigate.',
      slot: 'accessory',
      rarity: 'uncommon',
      grantedTags: ['authorized', 'official'],
      provenance: { origin: 'Magistrate Sato', factionId: 'takeda-clan', flags: ['heirloom'], lore: 'Lent reluctantly — return is expected' },
    },
    {
      id: 'shadow-kunai',
      name: 'Shadow Kunai',
      description: 'A blackened throwing blade used by assassins.',
      slot: 'weapon',
      rarity: 'rare',
      statModifiers: { discipline: 1 },
      grantedTags: ['concealed-weapon', 'thrown'],
      provenance: { flags: ['stolen', 'contraband'], lore: 'Taken from an assassin who no longer needed it' },
    },
  ],
};

// --- ContentPack (uniform data export, aligned with starter-fantasy) ---------

const LIVE_ENTITIES: EntityState[] = [
  player, lordTakeda, ladyHimiko, magistrateSato, shadowAssassin, corruptSamurai, castleGuard,
];

function toBlueprint(e: EntityState): EntityBlueprint {
  const equipment = e.equipment
    ? Object.fromEntries(
      Object.entries(e.equipment).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )
    : undefined;
  const bp: EntityBlueprint = {
    id: e.id,
    type: e.type,
    name: e.name,
    tags: [...e.tags],
    baseStats: { ...e.stats },
    baseResources: { ...e.resources },
  };
  if (e.inventory) bp.inventory = [...e.inventory];
  if (equipment && Object.keys(equipment).length > 0) bp.equipment = equipment;
  if (e.ai?.profileId) bp.aiProfile = e.ai.profileId;
  if (e.relations) bp.relations = { ...e.relations };
  if (e.custom) bp.custom = { ...e.custom };
  if (e.resistances) bp.resistances = { ...e.resistances };
  if (e.faction) bp.faction = e.faction;
  if (e.ruleProfileId) bp.ruleProfileId = e.ruleProfileId;
  return bp;
}

function toZoneDef(z: ZoneState): ZoneDefinition {
  const def: ZoneDefinition = {
    id: z.id,
    name: z.name,
    tags: [...z.tags],
    neighbors: [...z.neighbors],
  };
  if (z.light !== undefined) def.light = z.light;
  if (z.noise !== undefined) def.noise = z.noise;
  if (z.hazards) def.hazards = [...z.hazards];
  if (z.interactables) def.interactables = [...z.interactables];
  return def;
}

export const entityAi: Record<string, EntityAiState> = Object.fromEntries(
  LIVE_ENTITIES.filter((e) => e.ai).map((e) => [
    e.id,
    {
      profileId: e.ai!.profileId,
      goals: [...e.ai!.goals],
      fears: [...e.ai!.fears],
      alertLevel: e.ai!.alertLevel,
      knowledge: { ...e.ai!.knowledge },
    },
  ]),
);

export const pack: ContentPack = {
  meta: packMeta,
  manifest,
  entities: LIVE_ENTITIES.map(toBlueprint),
  zones: zones.map(toZoneDef),
  placements: LIVE_ENTITIES
    .filter((e) => typeof e.zoneId === 'string')
    .map((e) => ({ entityId: e.id, zoneId: e.zoneId as string })),
  dialogues: [magistrateDialogue],
  quests: roninQuests,
  districts,
  buildCatalog: buildCatalog as ContentPack['buildCatalog'],
  progressionTrees: [wayOfTheBladeTree],
  statuses: roninStatusDefinitions,
  abilities: roninAbilities,
  items: itemCatalog.items as ContentPack['items'],
  entityAi,
  ruleset: roninMinimalRuleset,
};

export function toContentPack(): ContentPack {
  return pack;
}
