// combat-role-data.ts — zero-dependency role templates and companion role biases.
//
// Pillar 4 (F-aa1ec3d6): extracted from combat-roles.ts so combat-intent.ts and
// combat-roles.ts both import downward without pulling combat-core / tag-taxonomy
// into combat-intent's dependency graph.

import type { PackBias } from './combat-intent.js';
import type { CompanionRole } from './companion-core.js';

export type CombatRole =
  | 'brute'
  | 'skirmisher'
  | 'backliner'
  | 'bodyguard'
  | 'coward'
  | 'boss'
  | 'minion'
  | 'elite';

export type CombatRoleTemplate = {
  role: CombatRole;
  /** PackBias to apply when this role is active */
  bias: PackBias;
  /** Tags to add for engagement system (e.g. 'ranged' -> BACKLINE, 'bodyguard' -> PROTECTED) */
  engagementTags: string[];
  /** HP multiplier relative to base (1.0 = no change) */
  hpMultiplier: number;
  /** Stamina multiplier relative to base */
  staminaMultiplier: number;
  /** Stat emphasis hints (advisory for content authors) */
  statEmphasis: { primary: string; secondary?: string };
  /** Description for content authors */
  description: string;
};

export const BUILTIN_COMBAT_ROLES: Record<CombatRole, CombatRoleTemplate> = {
  brute: {
    role: 'brute',
    bias: {
      tag: 'role:brute',
      name: 'brute-aggression',
      modifiers: { attack: 5, guard: -2, disengage: -3, finish: 3 },
      moraleFleeThreshold: 15,
    },
    engagementTags: [],
    hpMultiplier: 1.5,
    staminaMultiplier: 1.0,
    statEmphasis: { primary: 'attack' },
    description: 'Heavy hitter. High HP, aggressive, hard to scare off.',
  },
  skirmisher: {
    role: 'skirmisher',
    bias: {
      tag: 'role:skirmisher',
      name: 'skirmisher-flanker',
      modifiers: { pressure: 5, attack: 2, disengage: 3, guard: -3 },
    },
    engagementTags: [],
    hpMultiplier: 0.8,
    staminaMultiplier: 1.3,
    statEmphasis: { primary: 'precision', secondary: 'attack' },
    description: 'Fast and evasive. Pressures backline, disengages when cornered.',
  },
  backliner: {
    role: 'backliner',
    bias: {
      tag: 'role:backliner',
      name: 'backliner-cautious',
      modifiers: { guard: 3, disengage: 5, attack: -2, protect: 2 },
    },
    engagementTags: ['ranged'],
    hpMultiplier: 0.7,
    staminaMultiplier: 1.0,
    statEmphasis: { primary: 'precision' },
    description: 'Fragile ranged attacker. Stays behind allies, flees if engaged.',
  },
  bodyguard: {
    role: 'bodyguard',
    bias: {
      tag: 'role:bodyguard',
      name: 'bodyguard-shield',
      modifiers: { protect: 5, guard: 4, attack: -2, disengage: -3 },
    },
    engagementTags: ['bodyguard'],
    hpMultiplier: 1.3,
    staminaMultiplier: 1.0,
    statEmphasis: { primary: 'resolve', secondary: 'attack' },
    description: 'Defensive anchor. Protects allies, rarely attacks first.',
  },
  coward: {
    role: 'coward',
    bias: {
      tag: 'role:coward',
      name: 'coward-flee',
      modifiers: { disengage: 8, attack: -3, guard: 2, finish: -3 },
      moraleFleeThreshold: 50,
    },
    engagementTags: [],
    hpMultiplier: 0.6,
    staminaMultiplier: 1.0,
    statEmphasis: { primary: 'precision' },
    description: 'Runs at the first sign of trouble. Low HP, high flee threshold.',
  },
  boss: {
    role: 'boss',
    bias: {
      tag: 'role:boss',
      name: 'boss-commanding',
      modifiers: { attack: 3, guard: 3, pressure: 3, finish: 2 },
      moraleFleeThreshold: 5,
    },
    engagementTags: [],
    hpMultiplier: 3.0,
    staminaMultiplier: 2.0,
    statEmphasis: { primary: 'attack', secondary: 'resolve' },
    description: 'Phase-shifting leader. High HP, multiple behavior states.',
  },
  minion: {
    role: 'minion',
    bias: {
      tag: 'role:minion',
      name: 'minion-swarm',
      modifiers: { attack: 3, pressure: 3, guard: -5, disengage: -3, protect: -3 },
      moraleFleeThreshold: 40,
    },
    engagementTags: [],
    hpMultiplier: 0.4,
    staminaMultiplier: 0.8,
    statEmphasis: { primary: 'attack' },
    description: 'Expendable fodder. Low HP, attacks in numbers, flees when alone.',
  },
  elite: {
    role: 'elite',
    bias: {
      tag: 'role:elite',
      name: 'elite-tactical',
      modifiers: { attack: 2, guard: 2, pressure: 2, finish: 2 },
      moraleFleeThreshold: 15,
    },
    engagementTags: [],
    hpMultiplier: 1.8,
    staminaMultiplier: 1.5,
    statEmphasis: { primary: 'attack', secondary: 'precision' },
    description: 'Tougher, smarter version of a standard enemy. Well-rounded.',
  },
};

/** All valid CombatRole values. */
export const COMBAT_ROLES: CombatRole[] = Object.keys(BUILTIN_COMBAT_ROLES) as CombatRole[];

/** PackBias per CompanionRole for combat-intent scoring. */
export const COMPANION_ROLE_BIAS: Record<CompanionRole, PackBias> = {
  fighter: {
    tag: 'companion:fighter',
    name: 'companion-fighter-frontline',
    modifiers: { attack: 4, protect: 4, guard: 2, disengage: -4, finish: 2 },
  },
  scout: {
    tag: 'companion:scout',
    name: 'companion-scout-mobile',
    modifiers: { reposition: 6, pressure: 4, disengage: 4, guard: -3 },
  },
  healer: {
    tag: 'companion:healer',
    name: 'companion-healer-support',
    modifiers: { protect: 8, guard: 4, attack: -5, finish: -4 },
    moraleGuardThreshold: 70,
  },
  diplomat: {
    tag: 'companion:diplomat',
    name: 'companion-diplomat-deescalate',
    modifiers: { disengage: 6, guard: 3, attack: -5, pressure: -3 },
    moraleFleeThreshold: 40,
  },
  smuggler: {
    tag: 'companion:smuggler',
    name: 'companion-smuggler-opportunist',
    modifiers: { reposition: 5, finish: 5, disengage: 4, guard: -3 },
  },
  scholar: {
    tag: 'companion:scholar',
    name: 'companion-scholar-cautious',
    modifiers: { guard: 5, brace: 5, attack: -8, finish: -5 },
    moraleFleeThreshold: 45,
  },
};
