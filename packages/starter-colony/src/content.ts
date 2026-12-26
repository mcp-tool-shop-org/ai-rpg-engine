// Signal Loss — content definitions

import type { EntityState, ZoneState, GameManifest, ActionIntent, WorldState, ResolvedEvent } from '@ai-rpg-engine/core';
import type { DialogueDefinition, ProgressionTreeDefinition, AbilityDefinition, StatusDefinition, QuestDefinition, ContentPack, EntityAiState, EntityBlueprint, ZoneDefinition } from '@ai-rpg-engine/content-schema';
import type { DistrictDefinition, EncounterDefinition, BossDefinition, CurrencyReward, EncounterSpawnContent } from '@ai-rpg-engine/modules';
import type { PackMetadata } from '@ai-rpg-engine/pack-registry';
import type { BuildCatalog } from '@ai-rpg-engine/character-creation';
import type { ItemCatalog } from '@ai-rpg-engine/equipment';

// --- Manifest ---
import { colonyMinimalRuleset } from './ruleset.js';

export const manifest: GameManifest = {
  id: 'signal-loss',
  title: 'Signal Loss',
  version: '4.1.1',
  engineVersion: '>=4.0.0 <5.0.0',
  ruleset: 'colony-minimal',
  modules: [
    'traversal-core',
    'status-core',
    'combat-core',
    'inventory-core',
    'dialogue-core',
  ],
  contentPacks: ['signal-loss'],
};

// --- Player ---

export const player: EntityState = {
  id: 'commander',
  blueprintId: 'commander',
  type: 'player',
  name: 'Commander',
  tags: ['player', 'human', 'colonist', 'officer'],
  stats: { engineering: 4, command: 6, awareness: 5 },
  // F-92c78519: a modest starting coin balance so `buy` is reachable at
  // turn 1, not only after the commander's first sale.
  resources: { hp: 18, maxHp: 18, stamina: 5, power: 60, morale: 20, coin: 30 },
  statuses: [],
  // F-86b9145d: the armory issues the command tablet to the authored player
  // too, so the equip loop is reachable without character creation (created
  // colony-commander characters carry it via the archetype's startingInventory).
  inventory: ['command-tablet'],
  zoneId: 'command-module',
};

// --- NPCs ---

export const scientist: EntityState = {
  id: 'dr_vasquez',
  // blueprintId == id. defeat-fallout resolves a defeated entity's faction by
  // instance id OR blueprintId (P8-WL-004) so a roster naming an authored
  // entity also claims its encounter-spawned CLONES — and that only works if
  // the two agree. Five packs spelled them differently; see POR-1.
  blueprintId: 'dr_vasquez',
  type: 'npc',
  name: 'Dr. Vasquez',
  // 'named' (V3R-NPC-2, v3.0 Living NPCs remediation): the pack's one
  // dialogue-bearing story NPC (scientistDialogue) — alive in npc-agency's
  // social/PEOPLE layer from turn 1, independent of (and ahead of) whatever
  // 'companion' tag recruiting her later adds.
  tags: ['npc', 'colonist', 'scientist', 'female', 'recruitable', 'scholar', 'named'],
  stats: { engineering: 3, command: 2, awareness: 7 },
  // maxHp/maxStamina (F-4b9c5aee): a recruitable companion needs the same
  // resources shape enemies carry — entityHpRatio/regen both read the max
  // fields, and without them the entity always reads as full HP regardless
  // of true damage taken.
  resources: { hp: 12, maxHp: 12, stamina: 2, maxStamina: 2, power: 60, morale: 16 },
  statuses: [],
  zoneId: 'signal-tower',
  custom: {
    companionRole: 'scholar',
    companionAbilities: 'scholarly-insight,medical-support',
    personalGoal: 'Understand what the signal is trying to say',
  },
};

export const security: EntityState = {
  id: 'chief_okafor',
  // blueprintId == id. defeat-fallout resolves a defeated entity's faction by
  // instance id OR blueprintId (P8-WL-004) so a roster naming an authored
  // entity also claims its encounter-spawned CLONES — and that only works if
  // the two agree. Five packs spelled them differently; see POR-1.
  blueprintId: 'chief_okafor',
  type: 'npc',
  name: 'Chief Okafor',
  tags: ['npc', 'colonist', 'security', 'male', 'recruitable', 'fighter'],
  stats: { engineering: 5, command: 5, awareness: 4 },
  // maxHp/maxStamina (F-4b9c5aee) — see Dr. Vasquez's comment above.
  resources: { hp: 20, maxHp: 20, stamina: 4, maxStamina: 4, power: 60, morale: 18 },
  statuses: [],
  zoneId: 'perimeter-fence',
  custom: {
    companionRole: 'fighter',
    companionAbilities: 'intimidation-backup,rumor-suppression',
    personalGoal: "Keep the colony's perimeter — and its people — intact",
  },
};

// --- Enemies ---

export const drone: EntityState = {
  id: 'breached_drone',
  // blueprintId == id. defeat-fallout resolves a defeated entity's faction by
  // instance id OR blueprintId (P8-WL-004) so a roster naming an authored
  // entity also claims its encounter-spawned CLONES — and that only works if
  // the two agree. Five packs spelled them differently; see POR-1.
  blueprintId: 'breached_drone',
  type: 'enemy',
  name: 'Breached Drone',
  tags: ['enemy', 'drone', 'mechanical', 'malfunctioning', 'role:bodyguard'],
  stats: { engineering: 6, command: 1, awareness: 5 },
  resources: { hp: 10, stamina: 4, power: 30, morale: 0 },
  statuses: [],
  zoneId: 'perimeter-fence',
  resistances: { breach: 'vulnerable' },
  ai: {
    profileId: 'aggressive',
    goals: ['patrol-perimeter', 'attack-unauthorized'],
    fears: [],
    alertLevel: 0,
    knowledge: {},
  },
};

export const resonance: EntityState = {
  id: 'resonance_entity',
  // blueprintId == id. defeat-fallout resolves a defeated entity's faction by
  // instance id OR blueprintId (P8-WL-004) so a roster naming an authored
  // entity also claims its encounter-spawned CLONES — and that only works if
  // the two agree. Five packs spelled them differently; see POR-1.
  blueprintId: 'resonance_entity',
  type: 'enemy',
  name: 'Resonance Entity',
  tags: ['enemy', 'alien', 'energy', 'enigmatic', 'role:boss'],
  stats: { engineering: 2, command: 1, awareness: 9 },
  resources: { hp: 8, maxHp: 8, stamina: 4, maxStamina: 4, power: 80, morale: 0 },
  statuses: [],
  zoneId: 'alien-cavern',
  resistances: { control: 'immune', breach: 'resistant' },
  ai: {
    profileId: 'territorial',
    goals: ['protect-signal', 'observe-colonists'],
    fears: ['high-power-weapons'],
    alertLevel: 0,
    knowledge: {},
  },
};

export const swarmLarva: EntityState = {
  id: 'swarm-larva',
  blueprintId: 'swarm-larva',
  type: 'enemy',
  name: 'Swarm Larva',
  tags: ['enemy', 'alien', 'swarm', 'role:minion'],
  stats: { engineering: 2, command: 1, awareness: 3 },
  resources: { hp: 6, stamina: 3, power: 10, morale: 0 },
  statuses: [],
  zoneId: 'alien-cavern',
  ai: { profileId: 'aggressive', goals: ['swarm-intruders'], fears: ['fire'], alertLevel: 0, knowledge: {} },
};

// --- Boss Definition ---

export const resonanceBoss: BossDefinition = {
  entityId: 'resonance_entity',
  phases: [
    {
      hpThreshold: 0.5,
      narrativeKey: 'harmonic-shift',
      addTags: ['resonating', 'amplified'],
    },
    {
      hpThreshold: 0.25,
      narrativeKey: 'signal-overload',
      addTags: ['overloading', 'desperate'],
      removeTags: ['resonating'],
    },
  ],
};

// --- Encounters ---

export const perimeterSweep: EncounterDefinition = {
  id: 'perimeter-sweep',
  name: 'Perimeter Sweep',
  participants: [
    { entityId: 'breached_drone', role: 'bodyguard' },
    { entityId: 'swarm-larva', role: 'minion' },
  ],
  composition: 'patrol',
  validZoneIds: ['perimeter-fence', 'hydroponics'],
  narrativeHooks: { tone: 'tense', trigger: 'The perimeter sensors flicker.', stakes: 'The breach widens with every patrol cycle.' },
};

export const cavernAmbush: EncounterDefinition = {
  id: 'cavern-ambush',
  name: 'Cavern Ambush',
  participants: [
    { entityId: 'swarm-larva', role: 'minion' },
    { entityId: 'swarm-larva', role: 'minion' },
    { entityId: 'swarm-larva', role: 'minion' },
  ],
  composition: 'ambush',
  validZoneIds: ['alien-cavern'],
  narrativeHooks: { tone: 'dread', trigger: 'Bioluminescence pulses in the dark.', stakes: 'The swarm closes in.' },
};

export const signalConfrontation: EncounterDefinition = {
  id: 'signal-confrontation',
  name: 'Signal Confrontation',
  participants: [
    { entityId: 'resonance_entity', role: 'boss' },
    { entityId: 'swarm-larva', role: 'minion' },
    { entityId: 'breached_drone', role: 'bodyguard' },
  ],
  composition: 'boss-fight',
  validZoneIds: ['signal-tower'],
  narrativeHooks: { tone: 'climactic', trigger: 'The signal reaches deafening intensity.', stakes: 'First contact — or last stand.' },
};


// --- Encounter spawn wiring (F-ENG005-encounter-spawn-wiring) ---
//
// Per-zone encounter tables — the moral equivalent of content-schema's
// ZoneDefinition.encounterTable (string[]; weight is repetition).
// The swarm nests thickest in its own cavern, the breach line walks the
// perimeter fence, and hydroponics sees the stray incursion. The signal
// confrontation is the placed tower set-piece — boss fights never enter
// random tables.

export const encounterSpawnContent = {
  encounters: [perimeterSweep, cavernAmbush, signalConfrontation],
  entityTemplates: [drone, swarmLarva],
  zoneTables: {
    'alien-cavern': ['cavern-ambush', 'cavern-ambush'],
    'perimeter-fence': ['perimeter-sweep', 'perimeter-sweep'],
    'hydroponics': ['perimeter-sweep'],
  },
} satisfies EncounterSpawnContent;

// --- Zones ---

export const zones: ZoneState[] = [
  {
    id: 'command-module',
    roomId: 'colony',
    name: 'Command Module',
    tags: ['indoor', 'safe', 'colony-core'],
    neighbors: ['hydroponics', 'perimeter-fence'],
    light: 5,
    interactables: ['console', 'power-grid', 'comms-array', 'status-board'],
  },
  {
    id: 'hydroponics',
    roomId: 'colony',
    name: 'Hydroponics Bay',
    tags: ['indoor', 'life-support', 'colony'],
    neighbors: ['command-module', 'signal-tower'],
    light: 4,
    interactables: ['grow-pods', 'water-recycler', 'nutrient-tanks'],
  },
  {
    id: 'perimeter-fence',
    roomId: 'colony',
    name: 'Perimeter Fence',
    tags: ['outdoor', 'defensive', 'exposed'],
    neighbors: ['command-module', 'alien-cavern'],
    light: 3,
    noise: 5,
    hazards: ['power-drain'],
    interactables: ['fence-generator', 'sentry-mount', 'breach-point'],
  },
  {
    id: 'signal-tower',
    roomId: 'outskirts',
    name: 'Signal Tower',
    tags: ['outdoor', 'elevated', 'scientific'],
    neighbors: ['hydroponics', 'alien-cavern'],
    light: 6,
    interactables: ['antenna-array', 'signal-decoder', 'recording-device'],
  },
  {
    id: 'alien-cavern',
    roomId: 'outskirts',
    name: 'Alien Cavern',
    tags: ['underground', 'alien', 'dangerous', 'enigmatic', 'chokepoint'],
    neighbors: ['perimeter-fence', 'signal-tower'],
    light: 1,
    noise: 2,
    stability: 3,
    hazards: ['resonance-field', 'low-oxygen'],
    interactables: ['crystal-formation', 'signal-source', 'bio-luminescent-pool'],
  },
];

// --- Dialogue ---

export const scientistDialogue: DialogueDefinition = {
  id: 'vasquez-briefing',
  // Must be the entity id (not the display name) — dialogue-core's
  // speakHandler auto-discovers a dialogue via `speakers.includes(targetId)`
  // using the real entity id when no explicit dialogueId is passed.
  speakers: ['dr_vasquez'],
  entryNodeId: 'greeting',
  nodes: {
    greeting: {
      id: 'greeting',
      speaker: 'Dr. Vasquez',
      text: "Commander. The signal from the cavern has changed pattern. It's not random — it's structured. Something down there is responding to us. And the colony council is... divided on what to do about it.",
      choices: [
        {
          id: 'ask-signal',
          text: "What kind of signal? Break it down for me.",
          nextNodeId: 'signal-analysis',
        },
        {
          id: 'ask-council',
          text: "What's the council's position?",
          nextNodeId: 'council-politics',
        },
      ],
    },
    'signal-analysis': {
      id: 'signal-analysis',
      speaker: 'Dr. Vasquez',
      text: "Harmonic resonance at frequencies our equipment wasn't designed to detect. The pattern repeats every 47 seconds. It accelerated after we activated the perimeter fence. Whatever is down there, it noticed us.",
      choices: [
        {
          id: 'investigate',
          text: "I'll go down there. What do I need?",
          nextNodeId: 'mission-prep',
        },
        { id: 'cautious', text: "We should wait and observe.", nextNodeId: 'end' },
      ],
    },
    'council-politics': {
      id: 'council-politics',
      speaker: 'Dr. Vasquez',
      text: "Okafor wants to seal the cavern and forget it exists. Half the engineering team thinks we should study it. And there's a faction — small but growing — that wants to shut down the colony and evacuate. Morale is fragile.",
      choices: [
        { id: 'to-signal', text: 'Tell me about the signal itself.', nextNodeId: 'signal-analysis' },
        { id: 'leave-politics', text: "I'll handle the council. Focus on the data.", nextNodeId: 'end' },
      ],
    },
    'mission-prep': {
      id: 'mission-prep',
      speaker: 'Dr. Vasquez',
      text: "Take an emergency power cell — the resonance field drains colony systems. Your suit has basic shielding, but don't stay in the cavern too long. And Commander... if the signal changes again, get out.",
      effects: [
        { type: 'set-global', target: 'actor', params: { key: 'cavern-mission', value: true } },
      ],
    },
    end: {
      id: 'end',
      speaker: 'Dr. Vasquez',
      text: "I'll keep monitoring from the tower. Be careful, Commander.",
    },
  },
};

// --- Quests (F-c07d6024, mirroring F-ENG005-quest-loop-min) ---
//
// Two authored QuestDefinitions — the explicit reason to push past the
// command module. Wired via buildWorldStack's `quests` config in setup.ts;
// quest-core validates them at construction (fail loud) and drives
// offer → track → complete → reward off the live event stream. Both are
// completable inside a normal session with the shipped world alone (the
// signal tower and the resonance entity both stand placed at setup).

export const signalTraceQuest: QuestDefinition = {
  id: 'signal-trace',
  name: 'Signal Trace',
  // Offered the moment the commander steps into hydroponics — the first
  // stride beyond the command module's walls.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'hydroponics' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'reach-the-tower',
      name: 'Reach the Signal Tower',
      description: 'Dr. Vasquez wants eyes on the antenna array in person',
      objectives: ['Reach the Signal Tower'],
      triggers: [
        {
          event: 'world.zone.entered',
          condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'signal-tower' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [{ type: 'xp', params: { amount: 15 } }],
};

export const signalSourceQuest: QuestDefinition = {
  id: 'the-signal-source',
  name: 'The Signal Source',
  // Offered on setting foot in the alien cavern itself — the resonance
  // entity's ground.
  triggers: [
    {
      event: 'world.zone.entered',
      condition: { type: 'payload-equals', params: { key: 'zoneId', value: 'alien-cavern' } },
      effect: { type: 'offer', params: {} },
    },
  ],
  stages: [
    {
      id: 'silence-the-source',
      name: 'Silence the Source',
      description: 'The resonance entity stands between the colony and an answer',
      objectives: ['Destroy the Resonance Entity'],
      triggers: [
        {
          event: 'combat.entity.defeated',
          condition: { type: 'payload-equals', params: { key: 'entityId', value: 'resonance_entity' } },
          effect: { type: 'advance', params: {} },
        },
      ],
    },
  ],
  rewards: [
    { type: 'xp', params: { amount: 30 } },
    { type: 'item', params: { itemId: 'signal-booster' } },
  ],
};

export const colonyQuests: QuestDefinition[] = [signalTraceQuest, signalSourceQuest];

// --- Districts ---

export const districts: DistrictDefinition[] = [
  {
    id: 'colony',
    name: 'Colony Proper',
    zoneIds: ['command-module', 'hydroponics', 'perimeter-fence'],
    tags: ['colonist', 'defended'],
    controllingFaction: 'colony-council',
  },
  {
    id: 'outskirts',
    name: 'Colony Outskirts',
    zoneIds: ['signal-tower', 'alien-cavern'],
    tags: ['exposed', 'alien', 'scientific'],
  },
];

// --- Progression ---

export const commanderTree: ProgressionTreeDefinition = {
  id: 'commander',
  name: 'Commander',
  currency: 'xp',
  nodes: [
    {
      id: 'field-engineer',
      name: 'Field Engineer',
      cost: 10,
      effects: [
        { type: 'stat-boost', params: { stat: 'engineering', amount: 1 } },
        { type: 'resource-boost', params: { resource: 'power', amount: 10 } },
      ],
    },
    {
      id: 'sharp-sensors',
      name: 'Sharp Sensors',
      cost: 12,
      effects: [
        { type: 'stat-boost', params: { stat: 'awareness', amount: 1 } },
        { type: 'grant-tag', params: { tag: 'enhanced-sensors' } },
      ],
    },
    {
      id: 'unshakeable',
      name: 'Unshakeable',
      cost: 25,
      requires: ['field-engineer', 'sharp-sensors'],
      effects: [
        { type: 'stat-boost', params: { stat: 'command', amount: 2 } },
        { type: 'resource-boost', params: { resource: 'morale', amount: 8 } },
      ],
    },
  ],
};

// --- Item Effect ---

export const emergencyCellEffect = {
  itemId: 'emergency-cell',
  use: (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
    const actor = world.entities[action.actorId];
    if (!actor) return [];

    const previous = actor.resources.power ?? 0;
    actor.resources.power = Math.min(100, previous + 20);

    return [{
      id: '',
      tick: action.issuedAtTick,
      type: 'resource.changed',
      actorId: action.actorId,
      payload: {
        entityId: actor.id,
        resource: 'power',
        previous,
        current: actor.resources.power,
        delta: actor.resources.power - previous,
      },
    }];
  },
};

// --- Progression Rewards (T0-progression-ceiling) ---
//
// Kills alone cannot complete the command tree: 3 enemies x 10 = 30 XP vs a 47 XP tree. Max earnable: 30 + 5 (debrief) + 10 (5 zones x 2) + 10 (resonance-entity bonus) = 55 >= 47.
// Non-combat sources: a completed debrief with the scientist, surveying every station sector, and putting down the resonance entity.
// content-truth.test.ts pins this arithmetic against the live content.

/** Flat XP amounts per source — exported so tests can pin the progression arithmetic. */
export const xpAwards = {
  kill: 10,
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
      e.payload.entityId === 'resonance_entity' ? 'boss:resonance_entity' : undefined),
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

export const plasmaBurst: AbilityDefinition = {
  id: 'plasma-burst',
  name: 'Plasma Burst',
  verb: 'use-ability',
  tags: ['combat', 'damage'],
  costs: [{ resourceId: 'stamina', amount: 2 }, { resourceId: 'power', amount: 10 }],
  target: { type: 'single' },
  checks: [{ stat: 'engineering', difficulty: 5, onFail: 'half-damage' }],
  effects: [
    { type: 'damage', target: 'target', params: { amount: 5, damageType: 'energy' } },
  ],
  cooldown: 2,
  requirements: [{ type: 'has-tag', params: { tag: 'colonist' } }],
  ui: {
    text: 'Route colony power to the plasma emitter. Fire.',
    hitText: 'The burst connects — superheated plasma sears the target.',
    missText: 'The capacitor misfires. Power wasted.',
    soundCue: 'ability.plasma-burst',
  },
};

export const emergencyProtocol: AbilityDefinition = {
  id: 'emergency-protocol',
  name: 'Emergency Protocol',
  verb: 'use-ability',
  tags: ['support', 'heal'],
  costs: [{ resourceId: 'stamina', amount: 3 }],
  target: { type: 'self' },
  checks: [{ stat: 'command', difficulty: 5, onFail: 'abort' }],
  effects: [
    { type: 'heal', target: 'actor', params: { amount: 4, resource: 'hp' } },
    { type: 'resource-modify', target: 'actor', params: { resource: 'power', amount: 5 } },
  ],
  cooldown: 4,
  ui: {
    text: 'Activate emergency systems. Reroute power. Stabilize.',
    hitText: 'Systems respond — hull integrity restored, power rerouted.',
    missText: 'The command fails. Systems unresponsive.',
    soundCue: 'ability.emergency-protocol',
  },
};

export const systemOverride: AbilityDefinition = {
  id: 'system-override',
  name: 'System Override',
  verb: 'use-ability',
  tags: ['combat', 'debuff'],
  costs: [
    { resourceId: 'stamina', amount: 2 },
    { resourceId: 'power', amount: 15 },
  ],
  target: { type: 'single' },
  checks: [{ stat: 'engineering', difficulty: 6, onFail: 'abort' }],
  effects: [
    { type: 'apply-status', target: 'target', params: { statusId: 'disrupted', duration: 2, stacking: 'replace' } },
    { type: 'stat-modify', target: 'target', params: { stat: 'awareness', amount: -2 } },
  ],
  cooldown: 4,
  requirements: [{ type: 'has-tag', params: { tag: 'colonist' } }],
  ui: {
    text: 'Hack into their systems. Scramble everything.',
    hitText: 'Override accepted — their systems convulse.',
    missText: 'Access denied. The firewall holds.',
    soundCue: 'ability.system-override',
  },
};

export const rebootSystems: AbilityDefinition = {
  id: 'reboot-systems',
  name: 'Reboot Systems',
  verb: 'use-ability',
  tags: ['support', 'cleanse'],
  costs: [{ resourceId: 'stamina', amount: 2 }, { resourceId: 'power', amount: 5 }],
  target: { type: 'self' },
  checks: [{ stat: 'engineering', difficulty: 5, onFail: 'abort' }],
  effects: [
    { type: 'remove-status-by-tag', target: 'actor', params: { tags: 'breach,control' } },
  ],
  cooldown: 3,
  requirements: [{ type: 'has-tag', params: { tag: 'colonist' } }],
  ui: {
    text: 'Full system reboot. Clear the corruption.',
    hitText: 'Systems online. All clear.',
    missText: 'Reboot fails — corruption persists.',
    soundCue: 'ability.reboot-systems',
  },
};

export const colonyAbilities: AbilityDefinition[] = [plasmaBurst, emergencyProtocol, systemOverride, rebootSystems];

// --- Status Definitions ---

export const colonyStatusDefinitions: StatusDefinition[] = [
  {
    id: 'disrupted',
    name: 'Disrupted',
    tags: ['breach', 'control', 'debuff'],
    stacking: 'replace',
    duration: { type: 'ticks', value: 2 },
    ui: { icon: '⚡', color: '#f39c12', description: 'Systems scrambled — sensors offline, controls unresponsive' },
  },
];

// --- Pack Metadata ---

export const packMeta: PackMetadata = {
  id: 'signal-loss',
  name: 'Signal Loss',
  tagline: 'Something beneath the colony is listening. And it just started talking back.',
  genres: ['sci-fi'],
  difficulty: 'advanced',
  tones: ['tense', 'atmospheric'],
  tags: ['colony', 'alien', 'management', 'first-contact', 'power'],
  engineVersion: '>=4.0.0 <5.0.0',
  version: '4.1.1',
  description: 'Command a struggling colony on an alien world. Manage dwindling power, navigate political fractures, and investigate a signal from beneath the surface.',
  narratorTone: 'hard sci-fi, clinical, tense, vast',
};

// --- Build Catalog ---

export const buildCatalog: BuildCatalog = {
  packId: 'signal-loss',
  statBudget: 3,
  maxTraits: 3,
  requiredFlaws: 1,
  archetypes: [
    {
      id: 'field-engineer',
      name: 'Field Engineer',
      description: 'Keeps the colony running with wire and will',
      statPriorities: { engineering: 7, command: 3, awareness: 4 },
      // 'colonist' is the pack-identity tag every ability requirement gates on
      // (T0-tag-gate: a created character without it hides gated abilities).
      startingTags: ['colonist', 'engineer', 'field-engineer'],
      // F-86b9145d: the equip loop needs a real starting kit — arc-welder
      // carries no requiredTags, so every field-engineer can equip it.
      startingInventory: ['arc-welder'],
      progressionTreeId: 'commander',
    },
    {
      id: 'colony-commander',
      name: 'Colony Commander',
      description: 'Holds the crew together, makes the calls',
      statPriorities: { engineering: 3, command: 7, awareness: 4 },
      startingTags: ['colonist', 'leader', 'colony-commander'],
      startingInventory: ['command-tablet'],
      progressionTreeId: 'commander',
    },
    {
      id: 'outrider',
      name: 'Outrider',
      description: 'Scouts the perimeter, reads the signals',
      statPriorities: { engineering: 4, command: 3, awareness: 7 },
      startingTags: ['colonist', 'scout', 'outrider'],
      startingInventory: ['diagnostic-scanner'],
      progressionTreeId: 'commander',
    },
  ],
  backgrounds: [
    {
      id: 'terraform-corps',
      name: 'Terraform Corps',
      description: 'Trained to shape hostile worlds into homes',
      statModifiers: { engineering: 1, awareness: -1 },
      startingTags: ['terra-trained'],
    },
    {
      id: 'command-academy',
      name: 'Command Academy',
      description: 'Fleet-trained leadership, by the book',
      statModifiers: { command: 1, engineering: -1 },
      startingTags: ['academy-graduate'],
    },
    {
      id: 'frontier-scout',
      name: 'Frontier Scout',
      description: 'First boots on alien soil, every time',
      statModifiers: { awareness: 1 },
      startingTags: ['pathfinder'],
    },
  ],
  traits: [
    {
      id: 'power-efficiency',
      name: 'Power Efficiency',
      description: 'Runs systems lean, wastes nothing',
      category: 'perk',
      effects: [{ type: 'resource-modifier', resource: 'power', amount: 10 }],
    },
    {
      id: 'keen-sensors',
      name: 'Keen Sensors',
      description: 'Notices what the instruments miss',
      category: 'perk',
      effects: [
        { type: 'stat-modifier', stat: 'awareness', amount: 1 },
        { type: 'grant-tag', tag: 'enhanced-sensors' },
      ],
    },
    {
      id: 'system-dependency',
      name: 'System Dependency',
      description: 'Cannot function without full infrastructure',
      category: 'flaw',
      effects: [{ type: 'resource-modifier', resource: 'power', amount: -10 }],
      incompatibleWith: ['power-efficiency'],
    },
    {
      id: 'crew-friction',
      name: 'Crew Friction',
      description: 'Abrasive personality that grinds on the crew',
      category: 'flaw',
      effects: [
        { type: 'resource-modifier', resource: 'morale', amount: -5 },
        { type: 'grant-tag', tag: 'abrasive' },
      ],
    },
  ],
  disciplines: [
    {
      id: 'xenobiologist',
      name: 'Xenobiologist',
      description: 'Studies the alien presence with fascination, not fear',
      grantedVerb: 'commune',
      passive: { type: 'stat-modifier', stat: 'awareness', amount: 1 },
      drawback: { type: 'stat-modifier', stat: 'command', amount: -1 },
    },
    {
      id: 'salvage-specialist',
      name: 'Salvage Specialist',
      description: 'Strips derelict systems for parts and power',
      grantedVerb: 'scavenge',
      passive: { type: 'stat-modifier', stat: 'engineering', amount: 1 },
      drawback: { type: 'resource-modifier', resource: 'morale', amount: -3 },
    },
  ],
  crossTitles: [
    { archetypeId: 'field-engineer', disciplineId: 'xenobiologist', title: 'Resonance Technician', tags: ['resonance-technician'] },
    { archetypeId: 'field-engineer', disciplineId: 'salvage-specialist', title: 'Junk Architect', tags: ['junk-architect'] },
    { archetypeId: 'colony-commander', disciplineId: 'xenobiologist', title: 'First Contact Officer', tags: ['first-contact-officer'] },
    { archetypeId: 'colony-commander', disciplineId: 'salvage-specialist', title: 'Resource Czar', tags: ['resource-czar'] },
    { archetypeId: 'outrider', disciplineId: 'xenobiologist', title: 'Signal Prophet', tags: ['signal-prophet'] },
    { archetypeId: 'outrider', disciplineId: 'salvage-specialist', title: 'Perimeter Hawk', tags: ['perimeter-hawk'] },
  ],
  entanglements: [
    {
      id: 'commander-salvage',
      archetypeId: 'colony-commander',
      disciplineId: 'salvage-specialist',
      description: 'A commander who strips systems for parts undermines crew confidence in the colony infrastructure',
      effects: [{ type: 'resource-modifier', resource: 'morale', amount: -3 }],
    },
  ],
};

// --- Item Catalog ---

export const itemCatalog: ItemCatalog = {
  items: [
    {
      id: 'plasma-cutter',
      name: 'Plasma Cutter',
      description: 'An industrial cutting tool repurposed for defense.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { engineering: 1 },
      grantedTags: ['armed'],
      grantedVerbs: ['cut'],
    },
    {
      id: 'diagnostic-scanner',
      name: 'Diagnostic Scanner',
      description: 'A handheld device that reads colony system health.',
      slot: 'tool',
      rarity: 'common',
      statModifiers: { awareness: 1 },
      grantedVerbs: ['scan'],
    },
    {
      id: 'enviro-suit',
      name: 'Enviro-Suit',
      description: 'Pressurized suit for hostile atmosphere exposure.',
      slot: 'armor',
      rarity: 'common',
      resourceModifiers: { hp: 5 },
      grantedTags: ['sealed'],
    },
    {
      id: 'command-tablet',
      name: 'Command Tablet',
      description: 'A ruggedized tablet linked to colony systems.',
      slot: 'accessory',
      rarity: 'uncommon',
      statModifiers: { command: 2 },
      grantedTags: ['command-link'],
    },
    {
      id: 'arc-welder',
      name: 'Arc Welder',
      description: 'A heavy welding tool — builds and burns.',
      slot: 'weapon',
      rarity: 'common',
      statModifiers: { engineering: 1 },
      grantedVerbs: ['weld'],
      grantedTags: ['armed'],
    },
    {
      id: 'signal-booster',
      name: 'Signal Booster',
      description: 'Amplifies comms range beyond normal parameters.',
      slot: 'trinket',
      rarity: 'uncommon',
      grantedTags: ['signal-boosted'],
      statModifiers: { awareness: 1 },
    },
    {
      id: 'xeno-sample-kit',
      name: 'Xeno-Sample Kit',
      description: 'Collection tools for alien biological specimens.',
      slot: 'tool',
      rarity: 'rare',
      statModifiers: { awareness: 2 },
      grantedVerbs: ['collect'],
      grantedTags: ['xeno-researcher'],
      requiredTags: ['pathfinder'],
    },
    {
      // F-d70c722d: granted via the dialogue.ended listener in setup.ts
      // (emergencyCellEffect) but had no itemCatalog entry — mirrors the
      // healing-draught/antibiotics fix (F-a7a22999/F-b34a5c82).
      id: 'emergency-cell',
      name: 'Emergency Cell',
      description: 'A charged power cell scavenged for a jolt when systems fail.',
      slot: 'tool',
      rarity: 'common',
    },
  ],
};

// --- ContentPack (uniform data export, aligned with starter-fantasy) ---------

const LIVE_ENTITIES: EntityState[] = [
  player, scientist, security, drone, resonance, swarmLarva,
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
  dialogues: [scientistDialogue],
  quests: colonyQuests,
  districts,
  buildCatalog: buildCatalog as ContentPack['buildCatalog'],
  progressionTrees: [commanderTree],
  statuses: colonyStatusDefinitions,
  abilities: colonyAbilities,
  items: itemCatalog.items as ContentPack['items'],
  entityAi,
  ruleset: colonyMinimalRuleset,
};

export function toContentPack(): ContentPack {
  return pack;
}
