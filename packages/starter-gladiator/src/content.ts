// Iron Colosseum — historical gladiator arena starter content
// 5 zones, 3 NPCs, 2 enemies, 1 dialogue, 2 districts

import type { EntityState, ZoneState, GameManifest, ActionIntent, WorldState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { DialogueDefinition, ProgressionTreeDefinition, AbilityDefinition, StatusDefinition, QuestDefinition, ContentPack, EntityAiState, EntityBlueprint, ZoneDefinition } from '@ai-rpg-engine/content-schema';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import type { ItemCatalog } from '@ai-rpg-engine/equipment';
import type { DistrictDefinition, EncounterDefinition, BossDefinition, CurrencyReward } from '@ai-rpg-engine/modules';
import { gladiatorMinimalRuleset } from './ruleset.js';

export const manifest: GameManifest = {
  id: 'iron-colosseum',
  title: 'Iron Colosseum',
  version: '4.3.0',
  engineVersion: '>=4.0.0 <5.0.0',
  ruleset: 'gladiator-minimal',
  modules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
  contentPacks: ['iron-colosseum'],
};

// --- Player ---

export const player: EntityState = {
  id: 'player',
  blueprintId: 'player',
  type: 'player',
  name: 'Gladiator',
  tags: ['player', 'gladiator', 'enslaved'],
  stats: { might: 5, agility: 5, showmanship: 4 },
  // coin (F-92c78519): trade-core's 'buy' verb is always wired in via
  // buildWorldStack (universal, every pack), but no starter ever seeded a
  // starting balance — a fresh player could never afford a single purchase.
  // 15 (winnings quietly kept back from a bout, despite being enslaved)
  // covers a modest buy at typical district pricing (SELL_BASE_VALUE=10 *
  // BUY_MARKUP_MULTIPLIER=1.3 ≈ 13/item at neutral supply). The engine's own
  // resource clamp (min 0, open ceiling — WorldStore.modifyResource) applies
  // whether or not 'coin' is declared in the ruleset's resources list, so no
  // ruleset.ts change is required for this seed to behave correctly.
  resources: { hp: 25, maxHp: 25, stamina: 6, fatigue: 0, 'crowd-favor': 40, coin: 15 },
  statuses: [],
  // F-ENG008: the armory issues the retiarius kit to the authored player too,
  // so the equip loop is reachable without character creation (created
  // retiarius characters carry it via the archetype's startingInventory).
  inventory: ['trident-and-net'],
  zoneId: 'holding-cells',
};

// --- NPCs ---

export const lanistaBrutus: EntityState = {
  id: 'lanista-brutus',
  blueprintId: 'lanista-brutus',
  type: 'npc',
  name: 'Lanista Brutus',
  // 'named' (V3R-NPC-2, v3.0 Living NPCs remediation): the arena-master who
  // oversees the player's fate — a notable, non-recruitable story NPC.
  // Makes him live in npc-agency's social/PEOPLE layer without an `ai`
  // block, which would wrongly make him a combatant.
  tags: ['npc', 'arena-master', 'authority', 'named'],
  stats: { might: 4, agility: 3, showmanship: 6 },
  resources: { hp: 12, stamina: 2 },
  statuses: [],
  zoneId: 'holding-cells',
};

export const dominaValeria: EntityState = {
  id: 'domina-valeria',
  blueprintId: 'domina-valeria',
  type: 'npc',
  name: 'Domina Valeria',
  tags: ['npc', 'patron', 'wealthy', 'recruitable', 'diplomat'],
  stats: { might: 2, agility: 3, showmanship: 7 },
  // maxHp/maxStamina (F-4b9c5aee): a recruitable companion needs the same
  // resources shape enemies carry — entityHpRatio/regen both read the max
  // fields, and without them the entity always reads as full HP regardless
  // of true damage taken.
  resources: { hp: 8, maxHp: 8, stamina: 2, maxStamina: 2 },
  statuses: [],
  zoneId: 'patron-gallery',
  custom: {
    companionRole: 'diplomat',
    companionAbilities: 'trade-advantage,faction-route',
    personalGoal: 'Acquire the most celebrated gladiator in the arena',
  },
};

export const nerva: EntityState = {
  id: 'nerva',
  blueprintId: 'nerva',
  type: 'npc',
  name: 'Nerva',
  tags: ['npc', 'gladiator', 'veteran', 'recruitable', 'fighter'],
  stats: { might: 6, agility: 5, showmanship: 3 },
  // maxHp/maxStamina (F-4b9c5aee) — see Domina Valeria's comment above.
  resources: { hp: 20, maxHp: 20, stamina: 5, maxStamina: 5, fatigue: 5 },
  statuses: [],
  zoneId: 'holding-cells',
  custom: {
    companionRole: 'fighter',
    companionAbilities: 'intimidation-backup,medical-support',
    personalGoal: 'Earn enough victories to buy his freedom',
  },
};

// --- Enemies ---

export const arenaChampion: EntityState = {
  id: 'arena-champion',
  blueprintId: 'arena-champion',
  type: 'enemy',
  name: 'Arena Champion',
  tags: ['enemy', 'gladiator', 'champion', 'role:elite'],
  stats: { might: 7, agility: 6, showmanship: 5 },
  resources: { hp: 30, stamina: 8, fatigue: 0, 'crowd-favor': 70 },
  statuses: [],
  zoneId: 'arena-floor',
  resistances: { control: 'resistant' },
  ai: { profileId: 'aggressive', goals: ['defend-title'], fears: ['crowd-turning'], alertLevel: 0, knowledge: {} },
};

export const warBeast: EntityState = {
  id: 'war-beast',
  blueprintId: 'war-beast',
  type: 'enemy',
  name: 'War Beast',
  tags: ['enemy', 'beast', 'feral', 'role:brute'],
  stats: { might: 8, agility: 4, showmanship: 0 },
  resources: { hp: 22, stamina: 6 },
  statuses: [],
  zoneId: 'arena-floor',
  ai: { profileId: 'aggressive', goals: ['kill-prey'], fears: ['fire'], alertLevel: 0, knowledge: {} },
};

export const arenaOverlord: EntityState = {
  id: 'arena-overlord',
  blueprintId: 'arena-overlord',
  type: 'enemy',
  name: 'The Overlord',
  tags: ['enemy', 'gladiator', 'role:boss'],
  stats: { might: 9, agility: 5, showmanship: 6 },
  resources: { hp: 60, maxHp: 60, stamina: 15, maxStamina: 15, fatigue: 0, 'crowd-favor': 90 },
  statuses: [],
  zoneId: 'arena-floor',
  resistances: { fear: 'immune', control: 'resistant' },
  ai: { profileId: 'territorial', goals: ['dominate-arena'], fears: ['rebellion'], alertLevel: 0, knowledge: {} },
};

export const arenaOverlordBoss: BossDefinition = {
  entityId: 'arena-overlord',
  phases: [
    {
      hpThreshold: 0.75,
      narrativeKey: 'calls-reinforcements',
      addTags: ['rallying'],
    },
    {
      hpThreshold: 0.5,
      narrativeKey: 'berserker',
      addTags: ['enraged'],
      removeTags: ['rallying'],
    },
    {
      hpThreshold: 0.25,
      narrativeKey: 'desperate-last-stand',
      addTags: ['desperate'],
      removeTags: ['enraged'],
    },
  ],
  immovable: true,
};

export const championshipBout: EncounterDefinition = {
  id: 'championship-bout',
  name: 'The Championship Bout',
  participants: [
    { entityId: 'arena-overlord', role: 'boss' },
    { entityId: 'war-beast', role: 'brute' },
  ],
  composition: 'boss-fight',
  validZoneIds: ['arena-floor'],
  narrativeHooks: {
    tone: 'spectacle, roaring crowd, blood and glory',
    trigger: 'The final challenge for freedom',
    stakes: 'Freedom or death in the arena',
  },
};

export const arenaPatrol: EncounterDefinition = {
  id: 'arena-patrol',
  name: 'Arena Patrol',
  participants: [
    { entityId: 'arena-champion', role: 'elite' },
    { entityId: 'war-beast', role: 'brute' },
  ],
  composition: 'patrol',
  validZoneIds: ['arena-floor', 'armory'],
  narrativeHooks: {
    tone: 'tension, sizing up the competition',
    trigger: 'The champion stalks the arena grounds between bouts',
    stakes: 'Reputation and readiness',
  },
};

export const beastAmbush: EncounterDefinition = {
  id: 'beast-ambush',
  name: 'Beast Pen Ambush',
  participants: [
    { entityId: 'war-beast', role: 'brute' },
    { entityId: 'war-beast', role: 'brute' },
  ],
  composition: 'ambush',
  validZoneIds: ['tunnel-exit', 'holding-cells'],
  narrativeHooks: {
    tone: 'feral rage, echoing roars in confined tunnels',
    trigger: 'War beasts escape their pens during a bout',
    stakes: 'Survival in the underground passages',
  },
};

export const looseBeast: EncounterDefinition = {
  id: 'loose-beast',
  name: 'Loose War Beast',
  participants: [{ entityId: 'war-beast', role: 'brute' }],
  composition: 'ambush',
  validZoneIds: ['armory'],
  narrativeHooks: {
    tone: 'panic among the weapon racks, a chain still swinging',
    trigger: 'A handler loses his grip and a war beast slips its chain',
    stakes: 'Cornered among the racks with nowhere to run',
  },
};

// --- Encounter spawn tables (W7-gladiator-encounter-tables) ---
//
// Zone-entry spawn content for modules' encounter-spawn (shipped by the
// wave-7 t1-encounters branch; this branch predates that module, so the
// object is authored plain — its shape matches EncounterSpawnContent:
// { encounters, entityTemplates, zoneTables }). Constraints honored per the
// module's fail-closed validator: table entries are string[] encounter ids
// (weight = repetition), every placement respects the encounter's own
// validZoneIds, and no boss-fight composition or role:boss participant is
// listed (championshipBout stays out — spawning a second Overlord could
// un-win a won game). Registration seam lives in setup.ts.
export const encounterSpawnContent = {
  encounters: [beastAmbush, looseBeast],
  entityTemplates: [warBeast],
  zoneTables: {
    // The pens are down here — escapes are twice as likely at the tunnel.
    'tunnel-exit': ['beast-ambush', 'beast-ambush'],
    'holding-cells': ['beast-ambush'],
    'armory': ['loose-beast'],
  } as Record<string, string[]>,
};

// --- Zones ---

export const zones: ZoneState[] = [
  {
    id: 'holding-cells',
    roomId: 'arena-underground',
    name: 'Holding Cells',
    tags: ['interior', 'underground', 'confined'],
    neighbors: ['arena-floor', 'armory'],
    light: 2,
    interactables: ['iron bars', 'scratched tally marks', 'straw bedding'],
  },
  {
    id: 'arena-floor',
    roomId: 'arena',
    name: 'Arena Floor',
    tags: ['exterior', 'combat', 'open', 'sand'],
    // F-7902facb: patron-gallery lists arena-floor as a neighbor (you can
    // walk down into the arena from the gallery); this reciprocates it so
    // the passage isn't one-way. patron-gallery is an ordinary viewing box
    // (tags: interior/elevated/social/wealthy), not a drop/hazard like
    // tunnel-exit (tags: escape/hidden), so there is no design reason for
    // the trip back up to require detouring via holding-cells -> armory.
    neighbors: ['holding-cells', 'tunnel-exit', 'patron-gallery'],
    light: 5,
    interactables: ['bloodstained sand', 'discarded weapons', 'gate mechanisms'],
    hazards: ['scorching-sand'],
  },
  {
    id: 'patron-gallery',
    roomId: 'arena',
    name: 'Patron Gallery',
    tags: ['interior', 'elevated', 'social', 'wealthy'],
    neighbors: ['arena-floor', 'armory'],
    light: 4,
    interactables: ['cushioned seats', 'wine goblets', 'betting tablets'],
  },
  {
    id: 'armory',
    roomId: 'arena-underground',
    name: 'Armory',
    tags: ['interior', 'underground', 'weapons'],
    neighbors: ['holding-cells', 'patron-gallery'],
    light: 3,
    interactables: ['weapon racks', 'armor stands', 'oil lamps'],
  },
  {
    id: 'tunnel-exit',
    roomId: 'arena-underground',
    name: 'Tunnel Exit',
    tags: ['interior', 'underground', 'escape', 'hidden'],
    neighbors: ['arena-floor'],
    light: 1,
    interactables: ['collapsed stones', 'rusted gate'],
    hazards: ['trap-pit'],
  },
];

// --- Dialogue ---

export const patronDialogue: DialogueDefinition = {
  id: 'patron-audience',
  speakers: ['domina-valeria'],
  entryNodeId: 'greeting',
  nodes: {
    greeting: {
      id: 'greeting',
      speaker: 'Domina Valeria',
      text: 'You fight with promise. The crowd noticed. More importantly, I noticed.',
      choices: [
        {
          id: 'ask-patronage',
          text: 'What does your patronage offer?',
          nextNodeId: 'patronage-offer',
        },
        {
          id: 'ask-freedom',
          text: 'I fight for freedom, not favors.',
          nextNodeId: 'freedom-path',
        },
        {
          id: 'ask-champion',
          text: 'Tell me about the champion.',
          nextNodeId: 'champion-intel',
        },
      ],
    },
    'patronage-offer': {
      id: 'patronage-offer',
      speaker: 'Domina Valeria',
      text: 'Better weapons. Healing between bouts. Protection from... convenient accidents. All I ask is that you dedicate your victories to House Valeria.',
      choices: [
        {
          id: 'accept',
          text: 'I accept your patronage.',
          nextNodeId: 'end-gift',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'patron-accepted', value: true } }],
        },
      ],
    },
    'freedom-path': {
      id: 'freedom-path',
      speaker: 'Domina Valeria',
      text: 'Freedom is earned in the sand, not demanded from a cell. Win the crowd, win the title, and the Senate may grant your petition. Until then, you need allies.',
      choices: [
        {
          id: 'consider',
          text: 'I will consider it.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'patron-accepted', value: true } }],
        },
      ],
    },
    'champion-intel': {
      id: 'champion-intel',
      speaker: 'Domina Valeria',
      text: 'Magnus the Unbroken. Thirty victories, no defeats. He tires in the third exchange — his left guard drops. Remember that.',
      choices: [
        {
          id: 'thanks',
          text: 'Useful information.',
          nextNodeId: 'end-info',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'patron-accepted', value: true } }],
        },
      ],
    },
    'end-gift': {
      id: 'end-gift',
      speaker: 'Domina Valeria',
      text: 'A patron token. Show it to the armorer. And here — something to steady your nerves before the next bout.',
    },
    'end-info': {
      id: 'end-info',
      speaker: 'Domina Valeria',
      text: 'Win spectacularly, gladiator. The crowd has a short memory.',
    },
  },
};

// --- Quests (F-c07d6024-gladiator-quest-loop) ---
//
// Two authored QuestDefinitions — Iron Colosseum shipped with quest-core
// reachable (buildWorldStack wires it whenever `quests` is passed) but zero
// authored quest content, despite already carrying everything a quest needs:
// placed kill targets, zones, and a patron dialogue. Wired via
// buildWorldStack's `quests` config in setup.ts; quest-core validates them at
// construction (fail-loud) and drives offer → track → complete → reward off
// the live event stream. Both are completable inside a normal session with
// the shipped world alone: war-beast and arena-overlord both stand PLACED at
// arena-floor from setup (never spawned/random — the encounter-spawn tables
// never enter this arithmetic, same discipline as fantasy/zombie's own
// quests).
//
// Stage triggers use quest-core's authored vocabulary: `advance` (done on one
// matching event), condition `payload-equals` (a specific entity kill).

export const firstBloodQuest: QuestDefinition = {
  id: 'first-blood',
  name: 'First Blood in the Sand',
  // Offered the moment the player first steps onto the arena floor — the
  // instant the fight stops being a rumor and starts being real.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'arena-floor' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'draw-first-blood',
      name: 'Draw First Blood',
      description: "A war beast prowls the sand — put it down and earn the crowd's attention",
      objectives: ['Defeat the War Beast'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'war-beast' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [{ type: 'xp', params: { amount: 15 } }],
};

export const overlordsDueQuest: QuestDefinition = {
  id: 'the-overlords-due',
  name: "The Overlord's Due",
  // Offered on entering the patron gallery — Domina Valeria's world, and the
  // moment freedom stops being an abstraction and starts naming its price.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'patron-gallery' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'topple-the-overlord',
      name: 'Topple the Overlord',
      description: 'The Overlord holds the arena, and your freedom, in his fist',
      objectives: ['Destroy the Overlord'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'arena-overlord' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [
    { type: 'xp', params: { amount: 25 } },
    { type: 'item', params: { itemId: 'victory-wreath' } },
  ],
};

export const gladiatorQuests: QuestDefinition[] = [firstBloodQuest, overlordsDueQuest];

// --- Districts ---

export const districts: DistrictDefinition[] = [
  {
    id: 'arena-grounds',
    name: 'Arena Grounds',
    zoneIds: ['holding-cells', 'arena-floor', 'armory', 'tunnel-exit'],
    tags: ['combat', 'enslaved'],
    controllingFaction: 'arena-stable',
  },
  {
    id: 'patron-quarter',
    name: 'Patron Quarter',
    zoneIds: ['patron-gallery'],
    tags: ['wealthy', 'political'],
    controllingFaction: 'patron-circle',
  },
];

// --- Progression Trees ---

export const arenaGloryTree: ProgressionTreeDefinition = {
  id: 'arena-glory',
  name: 'Arena Glory',
  currency: 'xp',
  nodes: [
    {
      id: 'crowd-pleaser',
      name: 'Crowd Pleaser',
      cost: 10,
      effects: [
        { type: 'stat-boost', params: { stat: 'showmanship', amount: 1 } },
        { type: 'resource-boost', params: { resource: 'crowd-favor', amount: 10 } },
      ],
    },
    {
      id: 'iron-endurance',
      name: 'Iron Endurance',
      cost: 15,
      effects: [
        { type: 'resource-boost', params: { resource: 'hp', amount: 5 } },
      ],
    },
    {
      id: 'freedom-fighter',
      name: 'Freedom Fighter',
      cost: 25,
      requires: ['iron-endurance'],
      effects: [
        { type: 'stat-boost', params: { stat: 'might', amount: 2 } },
        { type: 'grant-tag', params: { tag: 'defiant' } },
      ],
    },
  ],
};

// --- Items ---

export const patronTokenEffect = {
  itemId: 'patron-token',
  use: (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
    const actor = world.entities[action.actorId];
    if (!actor) return [];
    const previous = actor.resources['crowd-favor'] ?? 0;
    actor.resources['crowd-favor'] = Math.min(100, previous + 15);
    return [{
      id: '',
      tick: action.issuedAtTick,
      type: 'resource.changed',
      actorId: action.actorId,
      payload: {
        entityId: actor.id,
        resource: 'crowd-favor',
        previous,
        current: actor.resources['crowd-favor'],
        delta: actor.resources['crowd-favor'] - previous,
      },
    }];
  },
};

// --- Progression Rewards (T0-progression-ceiling) ---
//
// Kills alone cannot complete the arena tree: 3 enemies x 15 = 45 XP vs a 50 XP tree. Max earnable: 45 + 5 (patron audience) + 10 (5 zones x 2) + 10 (overlord purse) = 70 >= 50.
// Non-combat sources: a completed audience with the patron, learning every corner of the arena complex, and the overlord's purse.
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
      e.payload.entityId === 'arena-overlord' ? 'boss:arena-overlord' : undefined),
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

export const crowdCleave: AbilityDefinition = {
  id: 'crowd-cleave',
  name: 'Crowd Cleave',
  verb: 'use-ability',
  tags: ['spectacle', 'combat', 'damage'],
  costs: [{ resourceId: 'stamina', amount: 3 }],
  target: { type: 'single' },
  checks: [{ stat: 'might', difficulty: 7, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 5, damageType: 'melee' } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'crowd-favor', amount: 10 } },
  ],
  cooldown: 2,
  requirements: [{ type: 'has-tag', params: { tag: 'gladiator' } }],
  ui: {
    text: 'A sweeping strike designed to thrill the crowd.',
    hitText: 'The blade arcs wide — the crowd roars approval!',
    missText: 'The swing goes wide. A gasp, then silence.',
    soundCue: 'ability.crowd-cleave',
  },
};

export const rallyCrowd: AbilityDefinition = {
  id: 'rally-crowd',
  name: 'Rally the Crowd',
  verb: 'use-ability',
  tags: ['spectacle', 'buff', 'support'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'crowd-favor', amount: 15 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'showmanship', difficulty: 7, onFail: 'abort' }],
  effects: [
    { type: 'heal', target: 'actor', params: { amount: 5, resource: 'hp' } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'fatigue', amount: -5 } },
    { type: 'stat-modify', target: 'actor', params: { stat: 'might', amount: 2 } },
  ],
  cooldown: 4,
  ui: {
    text: 'Raise your weapon and let the crowd fuel your second wind.',
    hitText: 'The arena shakes with their chant. Strength returns!',
    missText: 'The crowd is unmoved. You stand alone.',
    soundCue: 'ability.rally-crowd',
  },
};

export const gladiatorChallenge: AbilityDefinition = {
  id: 'gladiators-challenge',
  name: "Gladiator's Challenge",
  verb: 'use-ability',
  tags: ['spectacle', 'combat', 'debuff'],
  costs: [{ resourceId: 'stamina', amount: 2 }],
  target: { type: 'single' },
  checks: [{ stat: 'showmanship', difficulty: 6, onFail: 'half-damage' }],
  effects: [
    { type: 'apply-status', target: 'target', params: { statusId: 'challenged', duration: 3, stacking: 'replace' } },
    { type: 'stat-modify', target: 'target', params: { stat: 'agility', amount: -2 } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'crowd-favor', amount: 5 } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'gladiator' } }],
  ui: {
    text: 'Point your weapon and declare your challenge — the crowd holds its breath.',
    hitText: 'The challenge is accepted! The crowd loves a duel.',
    missText: 'Your opponent scoffs — the crowd murmurs.',
    soundCue: 'ability.gladiator-challenge',
  },
};

export const ironResolve: AbilityDefinition = {
  id: 'iron-resolve',
  name: 'Iron Resolve',
  verb: 'use-ability',
  tags: ['spectacle', 'support', 'cleanse'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'fatigue', amount: 3 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'might', difficulty: 6, onFail: 'abort' }],
  effects: [
    { type: 'remove-status-by-tag', target: 'actor', params: { tags: 'control,fear' } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'gladiator' } }],
  ui: {
    text: 'Clench your fists and shake off the fear — the crowd demands strength.',
    hitText: 'Iron will surges through you. The crowd roars at your defiance!',
    missText: 'You stumble — the crowd murmurs with doubt.',
    soundCue: 'ability.iron-resolve',
  },
};

export const gladiatorAbilities: AbilityDefinition[] = [crowdCleave, rallyCrowd, gladiatorChallenge, ironResolve];

// --- Status Definitions ---

export const gladiatorStatusDefinitions: StatusDefinition[] = [
  {
    id: 'challenged',
    name: 'Challenged',
    tags: ['control', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 3 },
    ui: { icon: '⚔️', color: '#e67e22', description: 'Called out before the crowd — honor demands you answer' },
  },
];

// --- Pack Metadata ---

export const packMeta: PackMetadata = {
  id: 'iron-colosseum',
  name: 'Iron Colosseum',
  tagline: 'Freedom is earned in blood and spectacle.',
  genres: ['historical'],
  difficulty: 'intermediate',
  tones: ['gritty', 'heroic'],
  tags: ['gladiator', 'arena', 'combat', 'freedom', 'spectacle', 'roman'],
  engineVersion: '>=4.0.0 <5.0.0',
  version: '4.3.0',
  description: 'Fight for freedom in a crumbling arena. Earn crowd favor through spectacle, secure patrons, and survive long enough to challenge the undefeated champion.',
  narratorTone: 'roman arena, visceral, theatrical, defiant',
};

// --- Build Catalog ---

export const buildCatalog: BuildCatalog = {
  packId: 'iron-colosseum',
  statBudget: 3,
  maxTraits: 3,
  requiredFlaws: 1,
  archetypes: [
    {
      id: 'retiarius',
      name: 'Retiarius',
      description: 'Net-and-trident fighter, quick and theatrical',
      statPriorities: { might: 3, agility: 6, showmanship: 5 },
      // 'gladiator' is the pack-identity tag every ability requirement gates on
      // (T0-tag-gate: a created character without it hides gated abilities).
      startingTags: ['gladiator', 'net-fighter', 'agile'],
      startingInventory: ['trident-and-net'],
      progressionTreeId: 'arena-glory',
    },
    {
      id: 'murmillo',
      name: 'Murmillo',
      description: 'Heavy fighter, shield and sword, built to endure',
      statPriorities: { might: 6, agility: 4, showmanship: 3 },
      startingTags: ['gladiator', 'heavy-fighter', 'armored'],
      resourceOverrides: { hp: 30 },
      progressionTreeId: 'arena-glory',
    },
    {
      id: 'provocator',
      name: 'Provocator',
      description: 'Showman first, fighter second — lives for the crowd',
      statPriorities: { might: 4, agility: 4, showmanship: 6 },
      startingTags: ['gladiator', 'showman', 'crowd-favorite'],
      resourceOverrides: { 'crowd-favor': 55 },
      progressionTreeId: 'arena-glory',
    },
  ],
  backgrounds: [
    {
      id: 'war-captive',
      name: 'War Captive',
      description: 'Taken in conquest, forged in the arena',
      statModifiers: { might: 1, showmanship: -1 },
      startingTags: ['war-hardened'],
    },
    {
      id: 'debt-slave',
      name: 'Debt Slave',
      description: 'Sold to pay a family debt',
      statModifiers: { agility: 1, might: -1 },
      startingTags: ['desperate'],
    },
    {
      id: 'volunteer',
      name: 'Volunteer',
      description: 'Chose the arena for glory and coin',
      statModifiers: { showmanship: 1 },
      startingTags: ['glory-seeker'],
    },
  ],
  traits: [
    {
      id: 'crowd-darling',
      name: 'Crowd Darling',
      description: 'The audience loves you before you even fight',
      category: 'perk',
      effects: [{ type: 'resource-modifier', resource: 'crowd-favor', amount: 10 }],
    },
    {
      id: 'iron-body',
      name: 'Iron Body',
      description: 'Built like a siege engine',
      category: 'perk',
      effects: [
        { type: 'stat-modifier', stat: 'might', amount: 1 },
        { type: 'grant-tag', tag: 'tough' },
      ],
    },
    {
      id: 'glass-jaw',
      name: 'Glass Jaw',
      description: 'One clean hit and the lights go out',
      category: 'flaw',
      effects: [{ type: 'resource-modifier', resource: 'hp', amount: -4 }],
    },
    {
      id: 'arena-dread',
      name: 'Arena Dread',
      description: 'The roar of the crowd freezes your blood',
      category: 'flaw',
      effects: [
        { type: 'stat-modifier', stat: 'showmanship', amount: -1 },
        { type: 'grant-tag', tag: 'stage-fright' },
      ],
      incompatibleWith: ['crowd-darling'],
    },
  ],
  disciplines: [
    {
      id: 'beast-handler',
      name: 'Beast Handler',
      description: 'Trained with war beasts — knows their patterns',
      grantedVerb: 'command',
      passive: { type: 'stat-modifier', stat: 'agility', amount: 1 },
      drawback: { type: 'resource-modifier', resource: 'crowd-favor', amount: -5 },
    },
    {
      id: 'pit-doctor',
      name: 'Pit Doctor',
      description: 'Heals wounds between bouts with crude skill',
      grantedVerb: 'mend',
      passive: { type: 'stat-modifier', stat: 'might', amount: 1 },
      drawback: { type: 'faction-modifier', faction: 'patron-circle', amount: -10 },
    },
  ],
  crossTitles: [
    { archetypeId: 'retiarius', disciplineId: 'beast-handler', title: 'Net Wrangler', tags: ['net-wrangler'] },
    { archetypeId: 'retiarius', disciplineId: 'pit-doctor', title: 'Sand Surgeon', tags: ['sand-surgeon'] },
    { archetypeId: 'murmillo', disciplineId: 'beast-handler', title: 'Iron Tamer', tags: ['iron-tamer'] },
    { archetypeId: 'murmillo', disciplineId: 'pit-doctor', title: 'Shield Medic', tags: ['shield-medic'] },
    { archetypeId: 'provocator', disciplineId: 'beast-handler', title: 'Beast Showman', tags: ['beast-showman'] },
    { archetypeId: 'provocator', disciplineId: 'pit-doctor', title: 'Bloody Entertainer', tags: ['bloody-entertainer'] },
  ],
  entanglements: [
    {
      id: 'showman-doctor',
      archetypeId: 'provocator',
      disciplineId: 'pit-doctor',
      description: 'Showmen who heal their opponents confuse the crowd and lose favor',
      effects: [{ type: 'grant-tag', tag: 'crowd-confused' }],
    },
  ],
};

export const itemCatalog: ItemCatalog = {
  items: [
    {
      id: 'gladius',
      name: 'Gladius',
      description: 'A short, brutal sword built for close-quarters killing.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { might: 1 },
      grantedTags: ['armed'],
      grantedVerbs: ['strike'],
    },
    {
      id: 'trident-and-net',
      name: 'Trident & Net',
      description: 'The retiarius arsenal — reach and entanglement.',
      slot: 'weapon',
      rarity: 'uncommon',
      statModifiers: { agility: 1 },
      grantedTags: ['armed', 'entangler'],
      grantedVerbs: ['ensnare'],
      provenance: { origin: 'Arena armory', lore: 'Favored by fighters who prefer cunning to brawn' },
    },
    {
      id: 'lorica-segmentata',
      name: 'Lorica Segmentata',
      description: 'Segmented plate armor — heavy but formidable.',
      slot: 'armor',
      rarity: 'uncommon',
      resourceModifiers: { hp: 5 },
    },
    {
      id: 'patron-token',
      name: 'Patron Token',
      description: 'A golden disc bearing a patron house seal — favor made tangible.',
      slot: 'trinket',
      rarity: 'uncommon',
      grantedTags: ['patronized'],
      provenance: { origin: 'House Valeria', factionId: 'patron-circle', flags: ['heirloom'], lore: 'Granted to fighters deemed worthy of investment' },
    },
    {
      id: 'sand-cloak',
      name: 'Sand Cloak',
      description: 'A rough cloak that blends with arena dust.',
      slot: 'armor',
      rarity: 'common',
      resourceModifiers: { hp: 2 },
      grantedTags: ['dust-camouflage'],
    },
    {
      id: 'iron-manacles',
      name: 'Iron Manacles',
      description: 'Broken chains still attached — a reminder and a weapon.',
      slot: 'accessory',
      rarity: 'common',
      statModifiers: { might: 1 },
      grantedTags: ['chain-fighter'],
      provenance: { flags: ['trophy'], lore: 'Broken free during an arena revolt' },
    },
    {
      id: 'victory-wreath',
      name: 'Victory Wreath',
      description: 'A laurel crown awarded for exceptional combat.',
      slot: 'accessory',
      rarity: 'rare',
      statModifiers: { showmanship: 1 },
      grantedTags: ['celebrated'],
      provenance: { origin: 'Senate award', flags: ['heirloom', 'trophy'], lore: 'Only the greatest receive the laurel' },
    },
  ],
};

// --- ContentPack (uniform data export, aligned with starter-fantasy) ---------

const LIVE_ENTITIES: EntityState[] = [
  player, lanistaBrutus, dominaValeria, nerva, arenaChampion, warBeast, arenaOverlord,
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
  dialogues: [patronDialogue],
  quests: gladiatorQuests,
  districts,
  buildCatalog: buildCatalog as ContentPack['buildCatalog'],
  progressionTrees: [arenaGloryTree],
  statuses: gladiatorStatusDefinitions,
  abilities: gladiatorAbilities,
  items: itemCatalog.items as ContentPack['items'],
  entityAi,
  ruleset: gladiatorMinimalRuleset,
};

export function toContentPack(): ContentPack {
  return pack;
}
