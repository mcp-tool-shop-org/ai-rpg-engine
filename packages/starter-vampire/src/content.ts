// Crimson Court — gothic horror vampire starter content
// 5 zones, 3 NPCs, 2 enemies, 1 dialogue, 2 districts

import type { EntityState, ZoneState, GameManifest, ActionIntent, WorldState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { DialogueDefinition, ProgressionTreeDefinition, AbilityDefinition, StatusDefinition, QuestDefinition, ContentPack, EntityAiState, EntityBlueprint, ZoneDefinition } from '@ai-rpg-engine/content-schema';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import type { ItemCatalog } from '@ai-rpg-engine/equipment';
import type { DistrictDefinition, EncounterDefinition, BossDefinition, CurrencyReward, EncounterSpawnContent } from '@ai-rpg-engine/modules';
import { vampireMinimalRuleset } from './ruleset.js';

export const manifest: GameManifest = {
  id: 'crimson-court',
  title: 'Crimson Court',
  version: '4.3.1',
  engineVersion: '>=4.0.0 <5.0.0',
  ruleset: 'vampire-minimal',
  modules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
  contentPacks: ['crimson-court'],
};

// --- Player ---

export const player: EntityState = {
  id: 'player',
  blueprintId: 'player',
  type: 'player',
  name: 'Fledgling',
  tags: ['player', 'vampire', 'fledgling'],
  stats: { presence: 4, vitality: 5, cunning: 5 },
  resources: { hp: 20, maxHp: 20, stamina: 5, bloodlust: 10, humanity: 25 },
  statuses: [],
  // F-86b9145d: a masquerade mask so the equip loop is reachable without
  // character creation (deliberately NOT blood-vial — that id is already the
  // duchess's post-dialogue gift below, and giveItem's own dupe-guard would
  // make the gift a silent no-op for the authored player).
  inventory: ['masquerade-mask'],
  zoneId: 'grand-ballroom',
};

// --- NPCs ---

export const duchessMorvaine: EntityState = {
  id: 'duchess-morvaine',
  blueprintId: 'duchess-morvaine',
  type: 'npc',
  name: 'Duchess Morvaine',
  tags: ['npc', 'vampire', 'elder', 'recruitable', 'diplomat'],
  stats: { presence: 8, vitality: 4, cunning: 7 },
  // maxHp/maxStamina (F-4b9c5aee): a recruitable companion needs the same
  // resources shape enemies carry — entityHpRatio/regen both read the max
  // fields, and without them the entity always reads as full HP regardless
  // of true damage taken.
  resources: { hp: 15, maxHp: 15, stamina: 3, maxStamina: 3, bloodlust: 5, humanity: 8 },
  statuses: [],
  zoneId: 'grand-ballroom',
  custom: {
    companionRole: 'diplomat',
    companionAbilities: 'faction-route,rumor-suppression',
    personalGoal: 'Maintain House Morvaine dominance through the masquerade',
  },
};

export const cassius: EntityState = {
  id: 'cassius',
  blueprintId: 'cassius',
  type: 'npc',
  name: 'Cassius',
  // 'named' (V3R-NPC-2, v3.0 Living NPCs remediation): the player's vampire
  // rival — a notable, non-recruitable story NPC. Makes him live in
  // npc-agency's social/PEOPLE layer without an `ai` block, which would
  // wrongly make him a combatant.
  tags: ['npc', 'vampire', 'rival', 'named'],
  stats: { presence: 6, vitality: 6, cunning: 4 },
  resources: { hp: 18, stamina: 4, bloodlust: 30, humanity: 15 },
  statuses: [],
  zoneId: 'east-gallery',
};

export const servantElara: EntityState = {
  id: 'servant-elara',
  blueprintId: 'servant-elara',
  type: 'npc',
  name: 'Servant Elara',
  tags: ['npc', 'human', 'recruitable', 'scout'],
  stats: { presence: 3, vitality: 2, cunning: 6 },
  // maxHp/maxStamina (F-4b9c5aee) — see Duchess Morvaine's comment above.
  resources: { hp: 8, maxHp: 8, stamina: 2, maxStamina: 2 },
  statuses: [],
  zoneId: 'wine-cellar',
  custom: {
    companionRole: 'scout',
    companionAbilities: 'smuggling-contact,scholarly-insight',
    personalGoal: 'Escape the manor with her family alive',
  },
};

// --- Enemies ---

export const witchHunter: EntityState = {
  id: 'witch-hunter',
  blueprintId: 'witch-hunter',
  type: 'enemy',
  name: 'Witch Hunter',
  tags: ['enemy', 'human', 'hunter', 'role:elite'],
  stats: { presence: 3, vitality: 6, cunning: 5 },
  resources: { hp: 18, stamina: 5 },
  statuses: [],
  zoneId: 'bell-tower',
  ai: { profileId: 'calculating', goals: ['purge-vampires'], fears: ['outnumbered'], alertLevel: 0, knowledge: {} },
  resistances: { supernatural: 'resistant' },
};

export const feralThrall: EntityState = {
  id: 'feral-thrall',
  blueprintId: 'feral-thrall',
  type: 'enemy',
  name: 'Feral Thrall',
  tags: ['enemy', 'vampire', 'feral', 'role:minion'],
  stats: { presence: 1, vitality: 7, cunning: 2 },
  resources: { hp: 14, stamina: 6, bloodlust: 95 },
  statuses: [],
  zoneId: 'wine-cellar',
  ai: { profileId: 'aggressive', goals: ['feed'], fears: ['fire', 'sunlight'], alertLevel: 0, knowledge: {} },
};

export const elderVampire: EntityState = {
  id: 'elder-vampire',
  blueprintId: 'elder-vampire',
  type: 'enemy',
  name: 'Elder Vampire',
  tags: ['enemy', 'vampire', 'elder', 'role:boss'],
  stats: { presence: 8, vitality: 7, cunning: 6 },
  resources: { hp: 50, maxHp: 50, stamina: 14, maxStamina: 14, bloodlust: 5, humanity: 2 },
  statuses: [],
  zoneId: 'grand-ballroom',
  ai: { profileId: 'calculating', goals: ['dominate-court', 'feed-selectively'], fears: ['sunlight', 'fire'], alertLevel: 0, knowledge: {} },
  resistances: { fear: 'immune', control: 'resistant' },
};

// --- Boss Definition ---

export const elderVampireBoss: BossDefinition = {
  entityId: 'elder-vampire',
  phases: [
    {
      hpThreshold: 0.5,
      narrativeKey: 'mesmerize',
      addTags: ['mesmerizing', 'dominating'],
    },
    {
      hpThreshold: 0.25,
      narrativeKey: 'blood-frenzy',
      addTags: ['frenzied', 'desperate'],
      removeTags: ['mesmerizing'],
    },
  ],
};

// --- Encounters ---

export const cellarPatrol: EncounterDefinition = {
  id: 'cellar-patrol',
  name: 'Cellar Patrol',
  participants: [
    { entityId: 'feral-thrall', role: 'minion' },
    { entityId: 'feral-thrall', role: 'minion' },
    { entityId: 'witch-hunter', role: 'elite' },
  ],
  composition: 'patrol',
  validZoneIds: ['wine-cellar', 'moonlit-garden'],
  narrativeHooks: { tone: 'stalking', trigger: 'Shadows shift in the candlelight.', stakes: 'Blood or dust — someone feeds tonight.' },
};

export const galleryAmbush: EncounterDefinition = {
  id: 'gallery-ambush',
  name: 'Gallery Ambush',
  participants: [
    { entityId: 'witch-hunter', role: 'elite' },
    { entityId: 'witch-hunter', role: 'elite' },
  ],
  composition: 'ambush',
  validZoneIds: ['east-gallery'],
  narrativeHooks: { tone: 'sudden', trigger: 'Silver glints from behind the portraits.', stakes: 'The hunters have found their prey.' },
};

export const ballroomReckoning: EncounterDefinition = {
  id: 'ballroom-reckoning',
  name: 'Ballroom Reckoning',
  participants: [
    { entityId: 'elder-vampire', role: 'boss' },
    { entityId: 'feral-thrall', role: 'minion' },
  ],
  composition: 'boss-fight',
  validZoneIds: ['grand-ballroom'],
  narrativeHooks: { tone: 'climactic', trigger: 'The elder drops the masquerade.', stakes: 'The court will have a new master — or a new corpse.' },
};


// --- Encounter spawn wiring (F-ENG005-encounter-spawn-wiring) ---
//
// Per-zone encounter tables — the moral equivalent of content-schema's
// ZoneDefinition.encounterTable (string[]; weight is repetition).
// Thralls prowl the cellar dark and drift into the garden; hunters wait in
// the private gallery. The ballroom reckoning is the placed Elder set-piece —
// boss fights never enter random tables.

export const encounterSpawnContent = {
  encounters: [cellarPatrol, galleryAmbush, ballroomReckoning],
  entityTemplates: [feralThrall, witchHunter],
  zoneTables: {
    'wine-cellar': ['cellar-patrol', 'cellar-patrol'],
    'moonlit-garden': ['cellar-patrol'],
    'east-gallery': ['gallery-ambush', 'gallery-ambush'],
  },
} satisfies EncounterSpawnContent;

// --- Zones ---

export const zones: ZoneState[] = [
  {
    id: 'grand-ballroom',
    roomId: 'manor',
    name: 'Grand Ballroom',
    tags: ['interior', 'social', 'opulent'],
    neighbors: ['east-gallery', 'wine-cellar'],
    light: 3,
    interactables: ['crystal chandelier', 'masked dancers', 'blood-red curtains'],
  },
  {
    id: 'east-gallery',
    roomId: 'manor',
    name: 'East Gallery',
    tags: ['interior', 'private', 'dim'],
    neighbors: ['grand-ballroom', 'moonlit-garden'],
    light: 2,
    interactables: ['ancestral portraits', 'velvet chaise'],
  },
  {
    id: 'wine-cellar',
    roomId: 'manor',
    name: 'Wine Cellar',
    tags: ['interior', 'underground', 'dark'],
    neighbors: ['grand-ballroom', 'bell-tower'],
    light: 1,
    interactables: ['dusty casks', 'iron grate'],
    hazards: ['blood-scent'],
  },
  {
    id: 'moonlit-garden',
    roomId: 'grounds',
    name: 'Moonlit Garden',
    tags: ['exterior', 'open', 'moonlit'],
    neighbors: ['east-gallery', 'bell-tower'],
    light: 4,
    interactables: ['stone fountain', 'withered roses', 'garden gate'],
  },
  {
    id: 'bell-tower',
    roomId: 'grounds',
    name: 'Bell Tower',
    tags: ['interior', 'sacred', 'high'],
    neighbors: ['wine-cellar', 'moonlit-garden'],
    light: 2,
    interactables: ['cracked bell', 'hunter supplies'],
    hazards: ['consecrated-ground'],
  },
];

// --- Dialogue ---

export const duchessDialogue: DialogueDefinition = {
  id: 'duchess-audience',
  speakers: ['duchess-morvaine'],
  entryNodeId: 'greeting',
  nodes: {
    greeting: {
      id: 'greeting',
      speaker: 'Duchess Morvaine',
      text: 'Ah, the newly turned. You carry yourself well for one so... fresh. The court watches, fledgling.',
      choices: [
        {
          id: 'ask-court',
          text: 'What does the court expect of me?',
          nextNodeId: 'court-politics',
        },
        {
          id: 'ask-hunger',
          text: 'The hunger is difficult to control.',
          nextNodeId: 'hunger-advice',
        },
        {
          id: 'ask-hunter',
          text: 'There is a hunter in the tower.',
          nextNodeId: 'hunter-warning',
        },
      ],
    },
    'court-politics': {
      id: 'court-politics',
      speaker: 'Duchess Morvaine',
      text: 'Survive the night. Prove your worth. The houses will court you or consume you — it matters only which you choose.',
      choices: [
        {
          id: 'accept-guidance',
          text: 'I will earn my place.',
          nextNodeId: 'end-gift',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'duchess-guidance', value: true } }],
        },
      ],
    },
    'hunger-advice': {
      id: 'hunger-advice',
      speaker: 'Duchess Morvaine',
      text: 'Feed sparingly. Every drop costs you something no blood can replenish. The cellar holds... provisions, if you are discreet.',
      choices: [
        {
          id: 'thank',
          text: 'Thank you, Duchess.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'duchess-guidance', value: true } }],
        },
      ],
    },
    'hunter-warning': {
      id: 'hunter-warning',
      speaker: 'Duchess Morvaine',
      text: 'I am aware. He is... tolerated, for now. If he becomes inconvenient, that burden falls to those still eager to prove themselves.',
      choices: [
        {
          id: 'understood',
          text: 'Understood.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'duchess-guidance', value: true } }],
        },
      ],
    },
    'end-gift': {
      id: 'end-gift',
      speaker: 'Duchess Morvaine',
      text: 'A token of the house. It will steady the hunger, for a time.',
    },
    'end-info': {
      id: 'end-info',
      speaker: 'Duchess Morvaine',
      text: 'Go carefully, fledgling. The night is long, but not infinite.',
    },
  },
};

// --- Quests (F-ENG005-quest-loop-min) ---
//
// Two authored QuestDefinitions — the explicit reason to survive the night.
// Wired via buildWorldStack's `quests` config in setup.ts; quest-core
// validates them at construction (fail loud) and drives offer -> track ->
// complete -> reward off the live event stream. Both are completable inside
// a normal session with the shipped world alone: the witch hunter and the
// elder vampire both stand placed in the bell tower and the grand ballroom
// respectively.
//
// Quest 2's offer trigger is deliberately NOT the grand ballroom itself: the
// elder vampire (its kill target) is placed there, but grand-ballroom is
// also the player's START zone — the initial placement never emits a
// world.zone.entered event (only a subsequent `move` does), so a trigger
// keyed to grand-ballroom would only fire on a LATER return visit. Keying
// the offer to the bell tower instead (where the fledgling learns enough
// from the hunter's own trail to move against the elder) avoids that
// fragility. The kill itself has no zone dependency, so it resolves whenever
// the player finally returns to confront him.

export const thirstAndShadowsQuest: QuestDefinition = {
  id: 'thirst-and-shadows',
  name: 'Thirst and Shadows',
  // Offered on descending into the wine cellar — the Duchess's own hint.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'wine-cellar' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'reach-the-bell-tower',
      name: 'Reach the Bell Tower',
      description: 'Hunter supplies were seen near the old bell tower',
      objectives: ['Reach the Bell Tower'],
      triggers: [
        {
          event: 'world.zone.entered',
          condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'bell-tower' } },
          effect: { type: 'advance', params: {} },
        },
      ],
      nextStage: 'put-down-the-hunter',
    },
    {
      id: 'put-down-the-hunter',
      name: 'Put Down the Hunter',
      description: 'A witch hunter has made the consecrated tower his own',
      objectives: ['Defeat the Witch Hunter'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'witch-hunter' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [{ type: 'xp', params: { amount: 20 } }],
};

export const eldersReckoningQuest: QuestDefinition = {
  id: 'the-elders-reckoning',
  name: "The Elder's Reckoning",
  // Offered on reaching the bell tower — the same event that can also
  // advance Thirst and Shadows' first stage.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'bell-tower' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'end-the-elder',
      name: 'End the Elder',
      description: 'The Elder Vampire rules the court from the grand ballroom',
      objectives: ['Destroy the Elder Vampire'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'elder-vampire' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [
    { type: 'xp', params: { amount: 30 } },
    { type: 'item', params: { itemId: 'obsidian-ring' } },
  ],
};

export const vampireQuests: QuestDefinition[] = [thirstAndShadowsQuest, eldersReckoningQuest];

// --- Districts ---

export const districts: DistrictDefinition[] = [
  {
    id: 'manor-halls',
    name: 'Manor Halls',
    zoneIds: ['grand-ballroom', 'east-gallery', 'moonlit-garden'],
    tags: ['aristocratic', 'vampiric'],
    controllingFaction: 'house-morvaine',
  },
  {
    id: 'servant-quarters',
    name: 'Servant Quarters',
    zoneIds: ['wine-cellar', 'bell-tower'],
    tags: ['underground', 'human'],
  },
];

// --- Progression Trees ---

export const bloodMasteryTree: ProgressionTreeDefinition = {
  id: 'blood-mastery',
  name: 'Blood Mastery',
  currency: 'xp',
  nodes: [
    {
      id: 'iron-will',
      name: 'Iron Will',
      cost: 10,
      effects: [{ type: 'resource-boost', params: { resource: 'humanity', amount: 3 } }],
    },
    {
      id: 'mesmerist',
      name: 'Mesmerist',
      cost: 15,
      effects: [
        { type: 'stat-boost', params: { stat: 'presence', amount: 1 } },
        { type: 'grant-tag', params: { tag: 'mesmerist' } },
      ],
    },
    {
      id: 'apex-predator',
      name: 'Apex Predator',
      cost: 25,
      requires: ['iron-will'],
      effects: [
        { type: 'stat-boost', params: { stat: 'vitality', amount: 2 } },
        { type: 'grant-tag', params: { tag: 'apex-predator' } },
      ],
    },
  ],
};

// --- Progression Rewards (T0-progression-ceiling) ---
//
// Kills alone cannot complete blood-mastery: 3 enemies x 15 = 45 XP vs a
// 50 XP tree. Non-combat sources close the gap and reward playing the court
// game the pack is about: a completed audience with the Duchess, exploring
// the manor's five spaces, and the elder's fall (the pack's climax).
// Max earnable: 45 (kills) + 5 (audience) + 10 (5 zones x 2) + 10 (elder
// bonus) = 70 >= 50. content-truth.test.ts pins this arithmetic.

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
      e.payload.entityId === 'elder-vampire' ? 'boss:elder-vampire' : undefined),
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

// --- Items ---

export const bloodVialEffect = {
  itemId: 'blood-vial',
  use: (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
    const actor = world.entities[action.actorId];
    if (!actor) return [];
    const previous = actor.resources.bloodlust ?? 0;
    actor.resources.bloodlust = Math.max(0, previous - 15);
    return [{
      id: '',
      tick: action.issuedAtTick,
      type: 'resource.changed',
      actorId: action.actorId,
      payload: {
        entityId: actor.id,
        resource: 'bloodlust',
        previous,
        current: actor.resources.bloodlust,
        delta: actor.resources.bloodlust - previous,
      },
    }];
  },
};

// --- Abilities ---

export const bloodDrain: AbilityDefinition = {
  id: 'blood-drain',
  name: 'Blood Drain',
  verb: 'use-ability',
  tags: ['predatory', 'combat', 'damage', 'heal'],
  costs: [{ resourceId: 'stamina', amount: 2 }],
  target: { type: 'single' },
  checks: [{ stat: 'vitality', difficulty: 7, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 4, damageType: 'predatory' } },
    { type: 'heal', target: 'actor', params: { amount: 3, resource: 'hp' } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'bloodlust', amount: 8 } },
  ],
  cooldown: 2,
  requirements: [{ type: 'has-tag', params: { tag: 'vampire' } }],
  ui: {
    text: 'Sink your fangs into the target, draining their vitality.',
    hitText: 'Blood flows — the hunger is briefly sated.',
    missText: 'The bite finds only a glancing wound.',
    soundCue: 'ability.blood-drain',
  },
};

export const mesmerize: AbilityDefinition = {
  id: 'mesmerize',
  name: 'Mesmerize',
  verb: 'use-ability',
  tags: ['supernatural', 'debuff', 'social'],
  costs: [
    { resourceId: 'stamina', amount: 3 },
    { resourceId: 'humanity', amount: 2 },
  ],
  target: { type: 'single' },
  checks: [{ stat: 'presence', difficulty: 8, onFail: 'abort' }],
  effects: [
    { type: 'apply-status', target: 'target', params: { statusId: 'mesmerized', duration: 3, stacking: 'replace' } },
    { type: 'stat-modify', target: 'target', params: { stat: 'cunning', amount: -2 } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'vampire' } }],
  ui: {
    text: 'Lock eyes with your prey — bend their will to yours.',
    hitText: 'Their gaze goes glassy. They are yours, for a moment.',
    missText: 'They resist — your presence is not yet commanding enough.',
    soundCue: 'ability.mesmerize',
  },
};

export const crimsonFury: AbilityDefinition = {
  id: 'crimson-fury',
  name: 'Crimson Fury',
  verb: 'use-ability',
  tags: ['predatory', 'combat', 'damage', 'aoe'],
  costs: [
    { resourceId: 'stamina', amount: 4 },
    { resourceId: 'bloodlust', amount: 20 },
  ],
  target: { type: 'all-enemies' },
  checks: [{ stat: 'vitality', difficulty: 9, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 5, damageType: 'predatory' } },
    { type: 'apply-status', target: 'target', params: { statusId: 'terrified', duration: 2, stacking: 'replace' } },
  ],
  cooldown: 5,
  requirements: [{ type: 'has-tag', params: { tag: 'vampire' } }],
  ui: {
    text: 'Unleash the beast within — bloodlust fuels a savage frenzy.',
    hitText: 'A whirlwind of fangs and fury. None are spared.',
    missText: 'The beast surges but cannot find its mark.',
    soundCue: 'ability.crimson-fury',
  },
};

export const bloodPurge: AbilityDefinition = {
  id: 'blood-purge',
  name: 'Blood Purge',
  verb: 'use-ability',
  tags: ['supernatural', 'support', 'cleanse'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'humanity', amount: 3 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'vitality', difficulty: 7, onFail: 'abort' }],
  effects: [
    { type: 'remove-status-by-tag', target: 'actor', params: { tags: 'control,blind' } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'vampire' } }],
  ui: {
    text: 'Burn away impurities with the fire in your blood.',
    hitText: 'The tainted blood boils away. Clarity returns.',
    missText: 'The corruption runs too deep to purge.',
    soundCue: 'ability.blood-purge',
  },
};

export const vampireAbilities: AbilityDefinition[] = [bloodDrain, mesmerize, crimsonFury, bloodPurge];

// --- Status Definitions ---

export const vampireStatusDefinitions: StatusDefinition[] = [
  {
    id: 'mesmerized',
    name: 'Mesmerized',
    tags: ['control', 'supernatural', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 3 },
    ui: { icon: '🌀', color: '#9b59b6', description: 'Mind locked by vampiric presence' },
  },
  {
    id: 'terrified',
    name: 'Terrified',
    tags: ['fear', 'supernatural', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 2 },
    ui: { icon: '😱', color: '#e74c3c', description: 'Overcome with primal terror' },
  },
];

// --- Pack Metadata ---

export const packMeta: PackMetadata = {
  id: 'crimson-court',
  name: 'Crimson Court',
  tagline: 'A masked ball where the predators are the guests.',
  genres: ['horror', 'historical'],
  difficulty: 'intermediate',
  tones: ['dark', 'noir'],
  tags: ['vampire', 'aristocracy', 'hunger', 'politics', 'gothic'],
  engineVersion: '>=4.0.0 <5.0.0',
  version: '4.3.1',
  description: 'Navigate vampire court politics during a decadent masked ball. Feed sparingly, enthrall carefully, and survive the night without losing your humanity.',
  narratorTone: 'gothic horror, intimate, decadent, predatory',
};

// --- Build Catalog ---

export const buildCatalog: BuildCatalog = {
  packId: 'crimson-court',
  statBudget: 3,
  maxTraits: 3,
  requiredFlaws: 1,
  archetypes: [
    {
      id: 'courtier',
      name: 'Courtier',
      description: 'A social predator who rules through charm',
      statPriorities: { presence: 6, vitality: 3, cunning: 5 },
      // 'vampire' is the pack-identity tag every ability requirement gates on
      // (T0-tag-gate): a created character without it sees an empty ability
      // menu. Every archetype in this pack IS a vampire — carry the tag.
      startingTags: ['vampire', 'aristocrat', 'charming'],
      progressionTreeId: 'blood-mastery',
    },
    {
      id: 'stalker',
      name: 'Stalker',
      description: 'A shadow who hunts from darkness',
      statPriorities: { presence: 3, vitality: 6, cunning: 5 },
      startingTags: ['vampire', 'predator', 'shadow'],
      startingInventory: ['blood-vial'],
      progressionTreeId: 'blood-mastery',
    },
    {
      id: 'aesthete',
      name: 'Aesthete',
      description: 'A connoisseur who savors every sensation',
      statPriorities: { presence: 5, vitality: 3, cunning: 6 },
      resourceOverrides: { humanity: 28 },
      startingTags: ['vampire', 'refined', 'perceptive'],
      progressionTreeId: 'blood-mastery',
    },
  ],
  backgrounds: [
    {
      id: 'fallen-noble',
      name: 'Fallen Noble',
      description: 'Once held title and land, now holds only thirst',
      statModifiers: { presence: 1, vitality: -1 },
      startingTags: ['noble-blood'],
    },
    {
      id: 'street-urchin',
      name: 'Street Urchin',
      description: 'Survived the gutters before surviving the bite',
      statModifiers: { cunning: 1, presence: -1 },
      startingTags: ['street-wise'],
    },
    {
      id: 'scholar',
      name: 'Scholar',
      description: 'Sought immortality in books before finding it in blood',
      statModifiers: { cunning: 1 },
      startingTags: ['learned'],
    },
  ],
  traits: [
    {
      id: 'iron-constitution',
      name: 'Iron Constitution',
      description: 'The hunger rises slower than most',
      category: 'perk',
      effects: [{ type: 'resource-modifier', resource: 'humanity', amount: 3 }],
    },
    {
      id: 'predator-instinct',
      name: 'Predator Instinct',
      description: 'Senses sharpen when blood is near',
      category: 'perk',
      effects: [
        { type: 'stat-modifier', stat: 'cunning', amount: 1 },
        { type: 'grant-tag', tag: 'blood-sense' },
      ],
    },
    {
      id: 'thin-blood',
      name: 'Thin Blood',
      description: 'The turning did not take fully',
      category: 'flaw',
      effects: [{ type: 'resource-modifier', resource: 'hp', amount: -3 }],
    },
    {
      id: 'beast-within',
      name: 'Beast Within',
      description: 'The feral nature lurks close to the surface',
      category: 'flaw',
      effects: [
        { type: 'stat-modifier', stat: 'presence', amount: -1 },
        { type: 'grant-tag', tag: 'feral-edge' },
      ],
      incompatibleWith: ['iron-constitution'],
    },
  ],
  disciplines: [
    {
      id: 'blood-alchemist',
      name: 'Blood Alchemist',
      description: 'Transmutes blood into elixirs of power',
      grantedVerb: 'distill',
      passive: { type: 'stat-modifier', stat: 'cunning', amount: 1 },
      drawback: { type: 'resource-modifier', resource: 'humanity', amount: -2 },
    },
    {
      id: 'shadow-dancer',
      name: 'Shadow Dancer',
      description: 'Moves unseen through the night',
      grantedVerb: 'vanish',
      passive: { type: 'stat-modifier', stat: 'vitality', amount: 1 },
      drawback: { type: 'faction-modifier', faction: 'house-morvaine', amount: -10 },
    },
  ],
  crossTitles: [
    { archetypeId: 'courtier', disciplineId: 'blood-alchemist', title: 'Crimson Vintner', tags: ['crimson-vintner'] },
    { archetypeId: 'courtier', disciplineId: 'shadow-dancer', title: 'Phantom Host', tags: ['phantom-host'] },
    { archetypeId: 'stalker', disciplineId: 'blood-alchemist', title: 'Vein Harvester', tags: ['vein-harvester'] },
    { archetypeId: 'stalker', disciplineId: 'shadow-dancer', title: 'Night Wraith', tags: ['night-wraith'] },
    { archetypeId: 'aesthete', disciplineId: 'blood-alchemist', title: 'Scarlet Savant', tags: ['scarlet-savant'] },
    { archetypeId: 'aesthete', disciplineId: 'shadow-dancer', title: 'Velvet Phantom', tags: ['velvet-phantom'] },
  ],
  entanglements: [
    {
      id: 'predator-alchemist',
      archetypeId: 'stalker',
      disciplineId: 'blood-alchemist',
      description: 'Stalkers who practice blood alchemy attract unwanted attention from elder vampires',
      effects: [{ type: 'grant-tag', tag: 'marked-by-elders' }],
    },
  ],
};

export const itemCatalog: ItemCatalog = {
  items: [
    {
      id: 'silver-cane',
      name: 'Silver Cane',
      description: 'An elegant walking cane concealing a silver blade.',
      slot: 'weapon',
      rarity: 'uncommon',
      statModifiers: { vitality: 1 },
      grantedTags: ['armed', 'concealed-weapon'],
      grantedVerbs: ['strike'],
      provenance: { origin: 'House Morvaine armory', factionId: 'house-morvaine', flags: ['heirloom'], lore: 'Carried by three generations of Morvaine enforcers' },
    },
    {
      id: 'masquerade-mask',
      name: 'Masquerade Mask',
      description: 'A porcelain mask that conceals more than the face.',
      slot: 'accessory',
      rarity: 'common',
      statModifiers: { presence: 1 },
      grantedTags: ['masked', 'anonymous'],
    },
    {
      id: 'blood-vial',
      name: 'Blood Vial',
      description: 'A crystal vial of preserved blood — dulls the hunger.',
      slot: 'trinket',
      rarity: 'uncommon',
      grantedTags: ['sustenance'],
    },
    {
      id: 'moon-silk-cloak',
      name: 'Moon-Silk Cloak',
      description: 'A gossamer cloak woven under moonlight.',
      slot: 'armor',
      rarity: 'rare',
      resourceModifiers: { hp: 3 },
      grantedTags: ['moon-touched'],
      statModifiers: { cunning: 1 },
    },
    {
      id: 'ivory-fan',
      name: 'Ivory Fan',
      description: 'A fan carved from bone — a tool of court intrigue.',
      slot: 'tool',
      rarity: 'common',
      grantedTags: ['courtly'],
      grantedVerbs: ['signal'],
    },
    {
      id: 'hunters-journal',
      name: 'Hunter\'s Journal',
      description: 'A leather-bound journal detailing vampire weaknesses.',
      slot: 'tool',
      rarity: 'uncommon',
      grantedTags: ['knowledge-hunter'],
      provenance: { flags: ['stolen', 'contraband'], lore: 'Taken from a dead witch hunter' },
    },
    {
      id: 'obsidian-ring',
      name: 'Obsidian Ring',
      description: 'A ring of black glass that hums faintly in moonlight.',
      slot: 'accessory',
      rarity: 'rare',
      grantedTags: ['nightbound'],
      statModifiers: { presence: 1 },
      provenance: { origin: 'Unknown elder', flags: ['cursed', 'heirloom'], lore: 'Its last three owners vanished before dawn' },
    },
  ],
};

// --- ContentPack (uniform data export, aligned with starter-fantasy) ---------

const LIVE_ENTITIES: EntityState[] = [
  player, duchessMorvaine, cassius, servantElara, witchHunter, feralThrall, elderVampire,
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
  dialogues: [duchessDialogue],
  quests: vampireQuests,
  districts,
  buildCatalog: buildCatalog as ContentPack['buildCatalog'],
  progressionTrees: [bloodMasteryTree],
  statuses: vampireStatusDefinitions,
  abilities: vampireAbilities,
  items: itemCatalog.items as ContentPack['items'],
  entityAi,
  ruleset: vampireMinimalRuleset,
};

export function toContentPack(): ContentPack {
  return pack;
}
