// Neon Lockbox — cyberpunk micro-demo content
// 3 zones, 2 NPCs, 3 enemies, 7 items, 1 dialogue

import type { EntityState, ZoneState, GameManifest, ActionIntent, WorldState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { CurrencyReward } from '@ai-rpg-engine/modules';
import type { DialogueDefinition, QuestDefinition, ContentPack, EntityAiState, EntityBlueprint, ZoneDefinition } from '@ai-rpg-engine/content-schema';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import type { ItemCatalog } from '@ai-rpg-engine/equipment';
import type { AbilityDefinition, StatusDefinition } from '@ai-rpg-engine/content-schema';
import { cyberpunkMinimalRuleset } from './ruleset.js';

export const manifest: GameManifest = {
  id: 'neon-lockbox',
  title: 'Neon Lockbox',
  version: '4.3.0',
  engineVersion: '>=4.0.0 <5.0.0',
  ruleset: 'cyberpunk-minimal',
  modules: ['traversal-core', 'status-core', 'combat-core', 'inventory-core', 'dialogue-core'],
  contentPacks: ['neon-lockbox'],
};

// --- Player ---

export const player: EntityState = {
  id: 'runner',
  blueprintId: 'runner',
  type: 'player',
  name: 'Ghost',
  tags: ['player', 'netrunner'],
  stats: { chrome: 3, reflex: 5, netrunning: 7 },
  resources: { hp: 15, maxHp: 15, stamina: 6, ice: 10, bandwidth: 8 },
  statuses: [],
  // F-86b9145d: the fixer's own armory issues the street-razor kit to the
  // authored player too, so the equip loop is reachable without character
  // creation (created street-razor characters carry it via the archetype's
  // startingInventory).
  inventory: ['mono-blade'],
  zoneId: 'street-level',
};

// --- NPCs ---

export const fixer: EntityState = {
  id: 'fixer',
  blueprintId: 'fixer',
  type: 'npc',
  name: 'Kira',
  // 'named' (V3R-NPC-2, v3.0 Living NPCs remediation): the pack's one
  // dialogue-bearing story NPC (fixerDialogue) — alive in npc-agency's
  // social/PEOPLE layer from turn 1, independent of (and ahead of) whatever
  // 'companion' tag recruiting her later adds.
  tags: ['npc', 'fixer', 'recruitable', 'fighter', 'named'],
  stats: { chrome: 2, reflex: 4, netrunning: 3 },
  // maxHp/stamina/maxStamina (F-4b9c5aee): a recruitable companion needs the
  // same resources shape enemies carry — without a real stamina value, every
  // stamina-gated verb (attack/guard) rejects with "not enough stamina"
  // forever (combat-core.ts's `resources.stamina ?? 0` fallback), so a
  // recruited companion could never take a combat turn.
  resources: { hp: 10, maxHp: 10, stamina: 4, maxStamina: 4 },
  statuses: [],
  zoneId: 'street-level',
  custom: {
    companionRole: 'fighter',
    companionAbilities: 'intimidation-backup,trade-advantage',
    personalGoal: 'Track down the source of the lockbox data',
  },
};

export const rez: EntityState = {
  id: 'rez',
  blueprintId: 'rez',
  type: 'npc',
  name: 'Rez',
  tags: ['npc', 'recruitable', 'scout'],
  stats: { chrome: 1, reflex: 6, netrunning: 5 },
  // maxHp/stamina/maxStamina (F-4b9c5aee) — see Kira's comment above.
  resources: { hp: 8, maxHp: 8, stamina: 2, maxStamina: 2 },
  statuses: [],
  zoneId: 'server-room',
  custom: {
    companionRole: 'scout',
    companionAbilities: 'smuggling-contact,rumor-suppression',
    personalGoal: 'Erase his identity from the corporate databases',
  },
};

// --- Enemies ---

export const iceAgent: EntityState = {
  id: 'ice-sentry',
  blueprintId: 'ice-sentry',
  type: 'enemy',
  name: 'ICE Sentry',
  tags: ['enemy', 'ice-agent', 'autonomous', 'role:bodyguard'],
  stats: { chrome: 6, reflex: 4, netrunning: 2 },
  resources: { hp: 10, ice: 15 },
  statuses: [],
  zoneId: 'data-vault',
  resistances: { control: 'resistant' },
  ai: { profileId: 'aggressive', goals: ['guard-vault'], fears: [], alertLevel: 0, knowledge: {} },
};

export const streetRunner: EntityState = {
  id: 'street-runner',
  blueprintId: 'street-runner',
  type: 'enemy',
  name: 'Street Runner',
  tags: ['enemy', 'gang', 'netrunner', 'role:skirmisher'],
  stats: { chrome: 3, reflex: 6, netrunning: 4 },
  resources: { hp: 10, stamina: 5, ice: 5 },
  statuses: [],
  zoneId: 'street-level',
  ai: { profileId: 'aggressive', goals: ['defend-turf', 'hack-intruders'], fears: ['ice-overload'], alertLevel: 0, knowledge: {} },
};

export const vaultOverseer: EntityState = {
  id: 'vault-overseer',
  blueprintId: 'vault-overseer',
  type: 'enemy',
  name: 'Vault Overseer',
  tags: ['enemy', 'corporate', 'ai-construct', 'role:boss'],
  stats: { chrome: 7, reflex: 5, netrunning: 8 },
  resources: { hp: 45, maxHp: 45, stamina: 12, maxStamina: 12, ice: 30 },
  statuses: [],
  zoneId: 'data-vault',
  resistances: { breach: 'resistant' },
  ai: { profileId: 'calculating', goals: ['protect-data', 'eliminate-intruders'], fears: [], alertLevel: 0, knowledge: {} },
};

// --- Boss Definition ---

export const vaultOverseerBoss: BossDefinition = {
  entityId: 'vault-overseer',
  phases: [
    {
      hpThreshold: 0.5,
      narrativeKey: 'firewall-up',
      addTags: ['shielded', 'counter-hacking'],
    },
    {
      hpThreshold: 0.25,
      narrativeKey: 'system-crash',
      addTags: ['glitching', 'desperate'],
      removeTags: ['shielded'],
    },
  ],
  immovable: true,
};

// --- Encounters ---

export const streetSweep: EncounterDefinition = {
  id: 'street-sweep',
  name: 'Street Sweep',
  participants: [
    { entityId: 'street-runner', role: 'skirmisher' },
    { entityId: 'ice-sentry', role: 'bodyguard' },
  ],
  composition: 'patrol',
  validZoneIds: ['street-level'],
  narrativeHooks: { tone: 'tense', trigger: 'Neon shadows shift — someone is scanning.', stakes: 'Get spotted and the whole block locks down.' },
};

export const serverBreach: EncounterDefinition = {
  id: 'server-breach',
  name: 'Server Breach',
  participants: [
    { entityId: 'street-runner', role: 'skirmisher' },
    { entityId: 'street-runner', role: 'skirmisher' },
  ],
  composition: 'ambush',
  validZoneIds: ['server-room'],
  narrativeHooks: { tone: 'urgent', trigger: 'Alarms blare — ICE countermeasures activate.', stakes: 'Jack out or get flatlined.' },
};

export const vaultLockdown: EncounterDefinition = {
  id: 'vault-lockdown',
  name: 'Vault Lockdown',
  participants: [
    { entityId: 'vault-overseer', role: 'boss' },
    { entityId: 'ice-sentry', role: 'bodyguard' },
  ],
  composition: 'boss-fight',
  validZoneIds: ['data-vault'],
  narrativeHooks: { tone: 'climactic', trigger: 'The Overseer manifests in the datastream.', stakes: 'Crack the vault or lose everything.' },
};


// --- Encounter spawn wiring (F-ENG005-encounter-spawn-wiring) ---
//
// Per-zone encounter tables — the moral equivalent of content-schema's
// ZoneDefinition.encounterTable (string[]; weight is repetition).
// Gangers sweep the neon block; ICE counter-runs trip in the dead server
// room. The vault lockdown is the placed Overseer set-piece — boss fights
// never enter random tables.

export const encounterSpawnContent = {
  encounters: [streetSweep, serverBreach, vaultLockdown],
  entityTemplates: [streetRunner, iceAgent],
  zoneTables: {
    'street-level': ['street-sweep', 'street-sweep'],
    'server-room': ['server-breach', 'server-breach'],
  },
} satisfies EncounterSpawnContent;

// --- Zones ---

export const zones: ZoneState[] = [
  {
    id: 'street-level',
    roomId: 'neon-block',
    name: 'Neon Block — Street Level',
    tags: ['exterior', 'neon', 'crowded'],
    neighbors: ['server-room'],
    light: 7,
    interactables: ['vending terminal', 'flickering sign'],
  },
  {
    id: 'server-room',
    roomId: 'neon-block',
    name: 'Abandoned Server Room',
    tags: ['interior', 'dark', 'networked'],
    neighbors: ['street-level', 'data-vault'],
    light: 2,
    interactables: ['dusty rack', 'blinking console'],
    hazards: ['exposed wiring'],
  },
  {
    id: 'data-vault',
    roomId: 'neon-block',
    name: 'Data Vault',
    tags: ['interior', 'secure', 'networked'],
    neighbors: ['server-room'],
    light: 1,
    interactables: ['lockbox terminal', 'encrypted archive'],
  },
];

// --- Dialogue ---

export const fixerDialogue: DialogueDefinition = {
  id: 'fixer-briefing',
  speakers: ['fixer'],
  entryNodeId: 'greeting',
  nodes: {
    greeting: {
      id: 'greeting',
      speaker: 'Kira',
      text: 'Ghost. The lockbox is in the vault behind the server room. ICE is active. You ready?',
      choices: [
        {
          id: 'ask-details',
          text: 'What am I looking for?',
          nextNodeId: 'details',
        },
        {
          id: 'ask-ice',
          text: 'How tough is the ICE?',
          nextNodeId: 'ice-info',
        },
        {
          id: 'go-now',
          text: 'I was born ready.',
          nextNodeId: 'dismiss',
        },
      ],
    },
    details: {
      id: 'details',
      speaker: 'Kira',
      text: 'A data shard. Client code NEON-7. Should be in the encrypted archive. Grab it and get out.',
      choices: [
        {
          id: 'accept',
          text: 'Consider it done.',
          nextNodeId: 'end-briefed',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'briefed', value: true } }],
        },
      ],
    },
    'ice-info': {
      id: 'ice-info',
      speaker: 'Kira',
      text: 'Standard sentry. Chrome-heavy but netrunning is basic. Brute force or hack your way through. Here, take this.',
      choices: [
        {
          id: 'take-prog',
          text: 'Thanks for the program.',
          nextNodeId: 'end-equipped',
          effects: [{ type: 'set-global', target: 'actor', params: { key: 'briefed', value: true } }],
        },
      ],
    },
    dismiss: {
      id: 'dismiss',
      speaker: 'Kira',
      text: 'Confidence without intel gets runners flatlined. Your call.',
    },
    'end-briefed': {
      id: 'end-briefed',
      speaker: 'Kira',
      text: 'Good luck, Ghost. Signal me when you have the shard.',
    },
    'end-equipped': {
      id: 'end-equipped',
      speaker: 'Kira',
      text: 'That will scramble the ICE for a few cycles. Use it wisely.',
    },
  },
};

// --- Quests (F-ENG005-quest-loop-min) ---
//
// Two authored QuestDefinitions — the explicit reason to push past the
// street. Wired via buildWorldStack's `quests` config in setup.ts; quest-core
// validates them at construction (fail loud) and drives offer -> track ->
// complete -> reward off the live event stream. Both are completable inside a
// normal session with the shipped world alone: the ICE sentry and the vault
// overseer both stand placed in the data vault.
//
// Ordering note (avoids a re-entry trap): each quest's zone-entry stage
// targets a zone not yet visited when that stage becomes current, so the kill
// stage that follows it never needs a FRESH zone-entry event — the kill
// target already stands in the zone just reached.

export const ghostInTheWiresQuest: QuestDefinition = {
  id: 'ghost-in-the-wires',
  name: 'Ghost in the Wires',
  // Offered the moment the runner leaves the street — the point of no return.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'server-room' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'reach-the-vault',
      name: 'Reach the Vault',
      description: 'The lockbox sits behind the server room — push deeper',
      objectives: ['Reach the Data Vault'],
      triggers: [
        {
          event: 'world.zone.entered',
          condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'data-vault' } },
          effect: { type: 'advance', params: {} },
        },
      ],
      nextStage: 'silence-the-ice',
    },
    {
      id: 'silence-the-ice',
      name: 'Silence the ICE',
      description: 'An ICE Sentry stands watch over the lockbox',
      objectives: ['Take down the ICE Sentry'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-entity-has-tag', params: { tag: 'ice-agent' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [{ type: 'xp', params: { amount: 20 } }],
};

export const crackTheVaultQuest: QuestDefinition = {
  id: 'crack-the-vault',
  name: 'Crack the Vault',
  // Offered on setting foot in the vault itself — the Overseer's ground.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'data-vault' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'break-the-overseer',
      name: 'Break the Overseer',
      description: 'The Vault Overseer guards the shard behind the last firewall',
      objectives: ['Destroy the Vault Overseer'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'vault-overseer' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [
    { type: 'xp', params: { amount: 30 } },
    { type: 'item', params: { itemId: 'neural-link' } },
  ],
};

export const cyberpunkQuests: QuestDefinition[] = [ghostInTheWiresQuest, crackTheVaultQuest];

// --- Districts ---

import type { DistrictDefinition, EncounterDefinition, BossDefinition, EncounterSpawnContent } from '@ai-rpg-engine/modules';

export const districts: DistrictDefinition[] = [
  {
    id: 'neon-street',
    name: 'Neon Street Block',
    zoneIds: ['street-level'],
    tags: ['exterior', 'public'],
  },
  {
    id: 'vault-complex',
    name: 'Vault Complex',
    zoneIds: ['server-room', 'data-vault'],
    tags: ['secure', 'networked'],
    controllingFaction: 'vault-ice',
  },
];

// --- Progression Trees ---

import type { ProgressionTreeDefinition } from '@ai-rpg-engine/content-schema';

export const netrunningTree: ProgressionTreeDefinition = {
  id: 'netrunning-skills',
  name: 'Netrunning Skills',
  currency: 'xp',
  nodes: [
    {
      id: 'packet-sniffer',
      name: 'Packet Sniffer',
      cost: 10,
      effects: [{ type: 'stat-boost', params: { stat: 'netrunning', amount: 1 } }],
    },
    {
      id: 'ice-hardening',
      name: 'ICE Hardening',
      cost: 15,
      effects: [{ type: 'resource-boost', params: { resource: 'ice', amount: 5 } }],
    },
    {
      id: 'neural-boost',
      name: 'Neural Boost',
      cost: 30,
      requires: ['packet-sniffer'],
      effects: [
        { type: 'stat-boost', params: { stat: 'reflex', amount: 1 } },
        { type: 'grant-tag', params: { tag: 'neural-boosted' } },
      ],
    },
  ],
};

// --- Items ---

export const iceBreaker = {
  itemId: 'ice-breaker',
  use: (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
    // Damages ICE on target
    const targetId = action.targetIds?.[0];
    if (!targetId) return [];
    const target = world.entities[targetId];
    if (!target) return [];
    const prevIce = target.resources.ice ?? 0;
    target.resources.ice = Math.max(0, prevIce - 8);
    return [{
      id: '',
      tick: action.issuedAtTick,
      type: 'netrunning.ice.breached',
      actorId: action.actorId,
      targetIds: [targetId],
      payload: {
        targetId,
        iceRemoved: prevIce - target.resources.ice,
        iceRemaining: target.resources.ice,
      },
    }];
  },
};

// --- Progression Rewards (T0-progression-ceiling) ---
//
// Kills alone cannot complete the runner tree: 3 enemies x 20 = 60 XP vs a 55 XP tree (already completable); non-combat sources keep it true when content shifts. Max earnable: 60 + 5 (fixer meeting) + 6 (3 zones x 2) + 10 (vault-overseer bonus) = 81 >= 55.
// Non-combat sources: a completed meeting with the fixer, mapping every corner of the grid, and cracking the vault overseer.
// content-truth.test.ts pins this arithmetic against the live content.

/** Flat XP amounts per source — exported so tests can pin the progression arithmetic. */
export const xpAwards = {
  kill: 20,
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
      e.payload.entityId === 'vault-overseer' ? 'boss:vault-overseer' : undefined),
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

export const iceBreakAbility: AbilityDefinition = {
  id: 'ice-breaker-hack',
  name: 'ICE Breaker',
  verb: 'use-ability',
  tags: ['netrunning', 'combat', 'damage'],
  costs: [{ resourceId: 'bandwidth', amount: 4 }],
  target: { type: 'single' },
  checks: [{ stat: 'netrunning', difficulty: 7, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 5, damageType: 'net' } },
    { type: 'apply-status', target: 'target', params: { statusId: 'system-breach', duration: 2, stacking: 'replace' } },
  ],
  cooldown: 2,
  ui: {
    text: 'Deploy an intrusion package to shatter ICE defenses.',
    hitText: 'ICE barriers fracture — system breach detected.',
    missText: 'The intrusion script bounces — firewall holds.',
    soundCue: 'ability.ice-breaker',
  },
};

export const debugProtocol: AbilityDefinition = {
  id: 'debug-protocol',
  name: 'Debug Protocol',
  verb: 'use-ability',
  tags: ['netrunning', 'support', 'cleanse'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'ice', amount: 2 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'netrunning', difficulty: 6, onFail: 'abort' }],
  effects: [
    { type: 'remove-status-by-tag', target: 'actor', params: { tags: 'breach' } },
  ],
  cooldown: 3,
  ui: {
    text: 'Run emergency diagnostics to patch system vulnerabilities.',
    hitText: 'Firewall restored — breach contained.',
    missText: 'Debug protocol failed — system too compromised.',
    soundCue: 'ability.debug-protocol',
  },
};

export const nanoRepair: AbilityDefinition = {
  id: 'nano-repair',
  name: 'Nano-Repair',
  verb: 'use-ability',
  tags: ['netrunning', 'support', 'heal'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'ice', amount: 2 },
  ],
  target: { type: 'self' },
  checks: [{ stat: 'netrunning', difficulty: 5, onFail: 'abort' }],
  effects: [
    { type: 'heal', target: 'actor', params: { amount: 3 } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'bandwidth', amount: 4 } },
  ],
  cooldown: 3,
  ui: {
    text: 'Activate nanite swarm — repair tissue, restore bandwidth.',
    hitText: 'Nanites surge through your system. Damage patched, bandwidth restored.',
    missText: 'Nanite injection rejected — system too degraded.',
    soundCue: 'ability.nano-repair',
  },
};

export const cyberpunkAbilities: AbilityDefinition[] = [iceBreakAbility, debugProtocol, nanoRepair];

// --- Status Definitions ---

export const cyberpunkStatusDefinitions: StatusDefinition[] = [
  {
    id: 'system-breach',
    name: 'System Breach',
    tags: ['breach', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 2 },
    ui: { icon: '⚡', color: '#e74c3c', description: 'Firewall compromised — systems exposed' },
  },
];

// --- Pack Metadata ---

export const packMeta: PackMetadata = {
  id: 'neon-lockbox',
  name: 'Neon Lockbox',
  tagline: 'A rain-slicked alley hides a data vault guarded by autonomous ICE.',
  genres: ['cyberpunk'],
  difficulty: 'beginner',
  tones: ['noir', 'gritty'],
  tags: ['hacking', 'neon', 'corporate', 'netrunning'],
  engineVersion: '>=4.0.0 <5.0.0',
  version: '4.3.0',
  description: 'Meet a fixer in a neon-lit alley, breach a server corridor, and crack a data vault defended by an ICE sentry.',
  narratorTone: 'cyberpunk noir, terse, neon-lit, paranoid',
};

// --- Build Catalog ---

export const buildCatalog: BuildCatalog = {
  packId: 'neon-lockbox',
  statBudget: 3,
  maxTraits: 3,
  requiredFlaws: 1,
  archetypes: [
    {
      id: 'netrunner',
      name: 'Netrunner',
      description: 'Data thief, fast and fragile',
      statPriorities: { chrome: 2, reflex: 4, netrunning: 8 },
      startingTags: ['hacker', 'netrunner'],
      progressionTreeId: 'netrunning-skills',
    },
    {
      id: 'street-razor',
      name: 'Street Razor',
      description: 'Chrome-heavy enforcer',
      statPriorities: { chrome: 7, reflex: 5, netrunning: 2 },
      startingTags: ['enforcer', 'chromed'],
      // F-86b9145d: gives the equip loop a reachable entry from character
      // creation too — mono-blade carries no requiredTags, so it equips
      // cleanly regardless of which archetype/background combo carries it.
      startingInventory: ['mono-blade'],
      progressionTreeId: 'netrunning-skills',
    },
    {
      id: 'ghost-fixer',
      name: 'Ghost Fixer',
      description: 'Broker who never stays in one place',
      statPriorities: { chrome: 3, reflex: 7, netrunning: 4 },
      startingTags: ['fixer', 'ghost'],
      progressionTreeId: 'netrunning-skills',
    },
  ],
  backgrounds: [
    {
      id: 'corporate-dropout',
      name: 'Corporate Dropout',
      description: 'Left the corp towers with secrets and enemies',
      statModifiers: { netrunning: 1, chrome: -1 },
      startingTags: ['ex-corp'],
    },
    {
      id: 'gutter-rat',
      name: 'Gutter Rat',
      description: 'Grew up in the neon gutters',
      statModifiers: { reflex: 1, netrunning: -1 },
      startingTags: ['street-born'],
    },
    {
      id: 'lab-escapee',
      name: 'Lab Escapee',
      description: 'Experimental chrome, unstable but powerful',
      statModifiers: { chrome: 1 },
      startingTags: ['chrome-unstable'],
    },
  ],
  traits: [
    {
      id: 'hardwired-reflexes',
      name: 'Hardwired Reflexes',
      description: 'Synaptic accelerators wired at birth',
      category: 'perk',
      effects: [{ type: 'stat-modifier', stat: 'reflex', amount: 1 }],
    },
    {
      id: 'ice-familiarity',
      name: 'ICE Familiarity',
      description: 'Knows how intrusion countermeasures think',
      category: 'perk',
      effects: [{ type: 'resource-modifier', resource: 'ice', amount: 3 }],
    },
    {
      id: 'glitch-cascade',
      name: 'Glitch Cascade',
      description: 'Neural implants occasionally misfire',
      category: 'flaw',
      effects: [{ type: 'resource-modifier', resource: 'bandwidth', amount: -2 }],
    },
    {
      id: 'chrome-rejection',
      name: 'Chrome Rejection',
      description: 'Body fights its own augmentations',
      category: 'flaw',
      effects: [
        { type: 'stat-modifier', stat: 'chrome', amount: -1 },
        { type: 'grant-tag', tag: 'rejection-syndrome' },
      ],
      incompatibleWith: ['hardwired-reflexes'],
    },
  ],
  disciplines: [
    {
      id: 'medtech',
      name: 'Medtech',
      description: 'Field medic with scanner implants',
      grantedVerb: 'scan',
      passive: { type: 'stat-modifier', stat: 'chrome', amount: 1 },
      drawback: { type: 'resource-modifier', resource: 'bandwidth', amount: -2 },
    },
    {
      id: 'saboteur',
      name: 'Saboteur',
      description: 'Demolitions and infrastructure disruption',
      grantedVerb: 'barricade',
      passive: { type: 'stat-modifier', stat: 'reflex', amount: 1 },
      drawback: { type: 'faction-modifier', faction: 'vault-ice', amount: -10 },
    },
  ],
  crossTitles: [
    { archetypeId: 'netrunner', disciplineId: 'medtech', title: 'Synapse Surgeon', tags: ['synapse-surgeon'] },
    { archetypeId: 'netrunner', disciplineId: 'saboteur', title: 'Codebreaker', tags: ['codebreaker'] },
    { archetypeId: 'street-razor', disciplineId: 'medtech', title: 'Chrome Doc', tags: ['chrome-doc'] },
    { archetypeId: 'street-razor', disciplineId: 'saboteur', title: 'Wrecking Crew', tags: ['wrecking-crew'] },
    { archetypeId: 'ghost-fixer', disciplineId: 'medtech', title: 'Pulse Dealer', tags: ['pulse-dealer'] },
    { archetypeId: 'ghost-fixer', disciplineId: 'saboteur', title: 'Shadow Arsonist', tags: ['shadow-arsonist'] },
  ],
  entanglements: [
    {
      id: 'netrunner-saboteur',
      archetypeId: 'netrunner',
      disciplineId: 'saboteur',
      description: 'Netrunners who sabotage infrastructure risk bricking their own access nodes',
      effects: [{ type: 'grant-tag', tag: 'node-risky' }],
    },
  ],
};

export const itemCatalog: ItemCatalog = {
  items: [
    {
      id: 'mono-blade',
      name: 'Mono-Blade',
      description: 'A monomolecular-edged street knife.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { reflex: 1 },
      grantedTags: ['armed'],
      grantedVerbs: ['slash'],
    },
    {
      id: 'ice-breaker',
      name: 'ICE Breaker',
      description: 'A portable intrusion countermeasure cracker.',
      slot: 'tool',
      rarity: 'common',
      grantedVerbs: ['hack'],
      grantedTags: ['net-armed'],
      provenance: { factionId: 'syndicate', flags: ['contraband'], lore: 'Stripped from a corporate courier' },
    },
    {
      id: 'synth-vest',
      name: 'Synth-Weave Vest',
      description: 'Lightweight ballistic mesh under a street jacket.',
      slot: 'armor',
      rarity: 'common',
      resourceModifiers: { hp: 5 },
    },
    {
      id: 'neural-link',
      name: 'Neural Uplink',
      description: 'A cranial interface for direct net access.',
      slot: 'accessory',
      rarity: 'uncommon',
      statModifiers: { netrunning: 2 },
      grantedTags: ['jacked-in'],
    },
    {
      id: 'chrome-knuckles',
      name: 'Chrome Knuckles',
      description: 'Reinforced titanium hand augments.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { chrome: 1 },
      grantedVerbs: ['pummel'],
    },
    {
      id: 'scrambler-chip',
      name: 'Scrambler Chip',
      description: 'Implanted chip that masks biometric signatures.',
      slot: 'trinket',
      rarity: 'uncommon',
      grantedTags: ['ghost-signal'],
      statModifiers: { reflex: 1 },
      provenance: { flags: ['stolen'], lore: 'Serial number filed off — previous owner unknown' },
    },
    {
      id: 'military-exo',
      name: 'Military Exoskeleton',
      description: 'Salvaged powered frame from a corporate PMC.',
      slot: 'armor',
      rarity: 'rare',
      resourceModifiers: { hp: 8 },
      statModifiers: { chrome: 2 },
      requiredTags: ['chrome-compatible'],
      provenance: { origin: 'Corporate PMC unit', factionId: 'corpo-sec', flags: ['trophy', 'contraband'], lore: 'Salvaged from a fallen corporate soldier' },
    },
  ],
};

// --- ContentPack (uniform data export, aligned with starter-fantasy) ---------

const LIVE_ENTITIES: EntityState[] = [
  player, fixer, rez, iceAgent, streetRunner, vaultOverseer,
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
  dialogues: [fixerDialogue],
  quests: cyberpunkQuests,
  districts,
  buildCatalog: buildCatalog as ContentPack['buildCatalog'],
  progressionTrees: [netrunningTree],
  statuses: cyberpunkStatusDefinitions,
  abilities: cyberpunkAbilities,
  items: itemCatalog.items as ContentPack['items'],
  entityAi,
  ruleset: cyberpunkMinimalRuleset,
};

export function toContentPack(): ContentPack {
  return pack;
}
