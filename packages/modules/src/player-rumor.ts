// player-rumor — structured player legend propagation
// Pure functions + types for rumor lifecycle. No module registration.
// Rumors are structured claims, not prose. Claude renders them into dialogue.

import type { WorldState } from '@ai-rpg-engine/core';
import { genId } from '@ai-rpg-engine/core';
import { buildPlayerDescriptor } from './social-consequence.js';
import type { CharacterProfile } from '@ai-rpg-engine/character-profile';
import { getDisplayTitle } from './player-titles.js';

// --- Types ---

export type RumorValence = 'heroic' | 'fearsome' | 'tragic' | 'mysterious';

export type PlayerRumor = {
  id: string;
  /** Structured claim: "defeated the Bone Collector" */
  claim: string;
  /** From buildPlayerDescriptor — how NPCs describe the player */
  subjectDescriptor: string;
  /** Event type that spawned it */
  sourceEvent: string;
  /** Milestone label if applicable */
  sourceMilestone?: string;
  /** Faction that witnessed/originated */
  originFactionId?: string;
  /** District where it happened */
  originDistrictId?: string;
  /** 0-1, decays with hops */
  confidence: number;
  /** 0-1, increases with mutations */
  distortion: number;
  /** How many times the claim has been mutated */
  mutationCount: number;
  /** Emotional charge */
  valence: RumorValence;
  /** FactionIds that have received this rumor */
  spreadTo: string[];
  /** Engine tick when spawned */
  originTick: number;
};

export type RumorMutation = {
  type: 'exaggerate' | 'invert' | 'conflate';
  field: 'claim' | 'valence';
  before: string;
  after: string;
};

export type MilestoneHint = {
  label: string;
  description: string;
  tags: string[];
};

// --- Constants ---

const CONFIDENCE_DECAY = 0.85;
const BASE_DISTORTION_RATE = 0.08;
const MUTATION_THRESHOLD = 0.10;

const CLAIM_EXAGGERATIONS: Record<string, string> = {
  'defeated': 'slaughtered',
  'entered': 'conquered',
  'discovered': 'claimed',
  'slew': 'annihilated',
  'killed': 'massacred',
};

const VALENCE_INVERSIONS: Record<RumorValence, RumorValence> = {
  heroic: 'fearsome',
  fearsome: 'heroic',
  tragic: 'mysterious',
  mysterious: 'tragic',
};

// Deterministic id minting. Previously a module-global `rumorCounter` minted
// `pr-N` ids — the same determinism footgun fixed across the engine: a
// process-global counter is shared between engine instances (two engines with
// the same seed mint different ids) and is never serialized (a reloaded game
// restarts at 0 and collides with rumor ids already in state). When a WorldState
// is available we draw from the per-instance serialized counter via `genId`;
// otherwise we derive a stable id from the rumor's identifying content. No
// shared mutable global is used.
function rumorId(state: WorldState | undefined, parts: Array<string | number | undefined>): string {
  if (state) return genId(state, 'pr');
  const slug = parts
    .map((p) => (p === undefined ? '' : String(p)))
    .join('-')
    .replace(/\s+/g, '_');
  return `pr-${slug}`;
}

// --- Valence Derivation ---

/** Derive emotional charge from milestone tags. */
export function deriveRumorValence(tags: string[]): RumorValence {
  const has = (t: string) => tags.includes(t);
  if (has('combat') && has('boss-kill')) return 'fearsome';
  if (has('exploration') && has('landmark')) return 'mysterious';
  if (has('combat')) return 'heroic';
  if (has('exploration') && has('boss-lair')) return 'fearsome';
  return 'mysterious';
}

// --- Spawning ---

/** Build a subject descriptor from a profile. */
function descriptorFromProfile(profile: CharacterProfile): string {
  const injuryNames = profile.injuries.map((i) => i.name);
  const custom = profile.custom ?? {};
  const display = getDisplayTitle(custom);
  const buildTime = typeof custom.title === 'string' ? custom.title : undefined;
  return buildPlayerDescriptor(
    profile.build.name,
    profile.build.archetypeId,
    profile.progression.level,
    injuryNames,
    display ?? buildTime,
  );
}

/** Spawn a player rumor from a milestone event. */
export function spawnPlayerRumor(
  milestone: MilestoneHint,
  profile: CharacterProfile,
  originFactionId?: string,
  originDistrictId?: string,
  tick: number = 0,
  state?: WorldState,
): PlayerRumor {
  return {
    id: rumorId(state, ['milestone', milestone.label, originFactionId, tick]),
    claim: milestone.label,
    subjectDescriptor: descriptorFromProfile(profile),
    sourceEvent: 'milestone',
    sourceMilestone: milestone.label,
    originFactionId,
    originDistrictId,
    confidence: 1.0,
    distortion: 0,
    mutationCount: 0,
    valence: deriveRumorValence(milestone.tags),
    spreadTo: originFactionId ? [originFactionId] : [],
    originTick: tick,
  };
}

/** Spawn a player rumor from a reputation change event. */
export function spawnReputationRumor(
  factionId: string,
  delta: number,
  factionName: string,
  profile: CharacterProfile,
  districtId?: string,
  tick: number = 0,
  state?: WorldState,
): PlayerRumor {
  const claim = delta < 0
    ? `angered the ${factionName}`
    : `honored by the ${factionName}`;
  const valence: RumorValence = delta < 0 ? 'fearsome' : 'heroic';

  return {
    id: rumorId(state, ['reputation', factionId, delta, tick]),
    claim,
    subjectDescriptor: descriptorFromProfile(profile),
    sourceEvent: 'reputation',
    originFactionId: factionId,
    originDistrictId: districtId,
    confidence: 0.9,
    distortion: 0,
    mutationCount: 0,
    valence,
    spreadTo: [factionId],
    originTick: tick,
  };
}

// --- Propagation ---

/**
 * Propagate a rumor to a new faction.
 * Returns a new rumor with the target added to spreadTo, confidence decayed,
 * and possible mutation applied.
 */
export function propagateRumor(
  rumor: PlayerRumor,
  targetFactionId: string,
  distortionRate: number = BASE_DISTORTION_RATE,
): PlayerRumor {
  const newConfidence = rumor.confidence * CONFIDENCE_DECAY;
  const newDistortion = Math.min(1, rumor.distortion + distortionRate);

  let propagated: PlayerRumor = {
    ...rumor,
    confidence: newConfidence,
    distortion: newDistortion,
    spreadTo: [...rumor.spreadTo, targetFactionId],
  };

  // Mutation chance based on distortion level
  if (shouldMutate(propagated)) {
    const result = mutateRumorClaim(propagated);
    propagated = result.rumor;
  }

  return propagated;
}

/** Determine if a rumor should mutate during propagation. */
export function shouldMutate(rumor: PlayerRumor): boolean {
  // Higher distortion = higher mutation chance
  // Base 10% + distortion bonus
  const chance = MUTATION_THRESHOLD + rumor.distortion * 0.15;
  // Deterministic based on mutation count + confidence for reproducibility
  const seed = (rumor.mutationCount * 7 + Math.round(rumor.confidence * 100)) % 100;
  return seed < chance * 100;
}

// --- Mutation ---

/**
 * Apply a structured mutation to a rumor's claim.
 * Returns the mutated rumor and a record of what changed.
 */
export function mutateRumorClaim(rumor: PlayerRumor): { rumor: PlayerRumor; mutation: RumorMutation } {
  // Alternate between mutation types based on mutation count
  const mutationType = rumor.mutationCount % 3;

  if (mutationType === 0) {
    // Exaggerate: replace a verb in the claim
    const exaggerated = exaggerateClaim(rumor.claim);
    if (exaggerated !== rumor.claim) {
      return {
        rumor: { ...rumor, claim: exaggerated, mutationCount: rumor.mutationCount + 1 },
        mutation: { type: 'exaggerate', field: 'claim', before: rumor.claim, after: exaggerated },
      };
    }
  }

  if (mutationType === 1) {
    // Invert valence
    const newValence = VALENCE_INVERSIONS[rumor.valence];
    return {
      rumor: { ...rumor, valence: newValence, mutationCount: rumor.mutationCount + 1 },
      mutation: { type: 'invert', field: 'valence', before: rumor.valence, after: newValence },
    };
  }

  // Conflate: modify the descriptor
  const newDescriptor = `${rumor.subjectDescriptor}, whose deeds grow stranger in the telling`;
  return {
    rumor: { ...rumor, subjectDescriptor: newDescriptor, mutationCount: rumor.mutationCount + 1 },
    mutation: { type: 'conflate', field: 'claim', before: rumor.subjectDescriptor, after: newDescriptor },
  };
}

function exaggerateClaim(claim: string): string {
  const lower = claim.toLowerCase();
  for (const [original, exaggerated] of Object.entries(CLAIM_EXAGGERATIONS)) {
    if (lower.includes(original)) {
      return claim.replace(new RegExp(original, 'i'), exaggerated);
    }
  }
  return claim;
}

// --- NPC-Originated Rumors ---

export type NpcRumorSource = 'npc-accusation' | 'npc-betrayal' | 'npc-warning'
  | 'npc-concealment' | 'npc-gossip';

/**
 * Spawn a rumor originating from an NPC action (not player-initiated).
 * Lower initial confidence than player-spawned rumors; slight NPC perspective bias.
 */
export function spawnNpcOriginatedRumor(
  claim: string,
  valence: RumorValence,
  sourceEvent: NpcRumorSource,
  originNpcId: string,
  originFactionId: string | undefined,
  originDistrictId: string | undefined,
  tick: number,
  confidence: number = 0.75,
  state?: WorldState,
): PlayerRumor {
  return {
    id: rumorId(state, [sourceEvent, originNpcId, claim, tick]),
    claim,
    subjectDescriptor: `word from ${originNpcId}`,
    sourceEvent,
    originFactionId,
    originDistrictId,
    confidence,
    distortion: 0.05,
    mutationCount: 0,
    valence,
    spreadTo: originFactionId ? [originFactionId] : [],
    originTick: tick,
  };
}

// --- Player-Initiated Rumor Manipulation ---

/**
 * Spawn a rumor from player intent (not a milestone/event trigger).
 * Used by leverage system seed/frame/leak-truth sub-actions.
 */
export function spawnIntentionalRumor(
  claim: string,
  valence: RumorValence,
  originFactionId: string | undefined,
  originDistrictId: string | undefined,
  tick: number,
  confidence: number = 0.8,
  state?: WorldState,
  subjectDescriptor?: string,
): PlayerRumor {
  return {
    id: rumorId(state, ['player-leverage', claim, originFactionId, tick]),
    claim,
    subjectDescriptor: subjectDescriptor || 'the outsider',
    sourceEvent: 'player-leverage',
    originFactionId,
    originDistrictId,
    confidence,
    distortion: 0,
    mutationCount: 0,
    valence,
    spreadTo: originFactionId ? [originFactionId] : [],
    originTick: tick,
  };
}

/**
 * Deny a rumor: reduce its confidence by 0.3.
 * Returns a new rumor with reduced confidence.
 */
export function denyRumor(rumor: PlayerRumor, suppressionStrength = 0): PlayerRumor {
  return {
    ...rumor,
    confidence: Math.max(0, rumor.confidence - (0.3 + DENY_SUPPRESSION_RANGE * suppressionStrength)),
  };
}

/**
 * How much extra confidence a fully-suppressive party strips on a `deny`, on
 * top of the base 0.3 — so `rumorSuppressionChance: 1` roughly doubles the
 * denial's bite and `0` leaves the base untouched.
 *
 * See ExternalLeverageModifiers.rumorSuppression for why a field named as a
 * CHANCE is spent as a deterministic strength: this engine forbids unseeded
 * randomness in resolution, and these functions are pure and hold no RNG.
 */
const DENY_SUPPRESSION_RANGE = 0.3;

/** As DENY_SUPPRESSION_RANGE, for the heavier-handed bury. */
const BURY_SUPPRESSION_RANGE = 0.15;

/**
 * Bury a rumor: double its distortion, accelerating decay and mutation.
 * Returns a new rumor with increased distortion.
 */
export function buryRumor(rumor: PlayerRumor, suppressionStrength = 0): PlayerRumor {
  return {
    ...rumor,
    distortion: Math.min(1, rumor.distortion * 2 + 0.2),
    confidence: Math.max(0, rumor.confidence - (0.15 + BURY_SUPPRESSION_RANGE * suppressionStrength)),
  };
}

// --- Queries ---

/** Get all rumors known to a specific faction (originated or spread to). */
export function getRumorsKnownToFaction(rumors: PlayerRumor[], factionId: string): PlayerRumor[] {
  return rumors.filter(
    (r) => r.originFactionId === factionId || r.spreadTo.includes(factionId),
  );
}

/** Get all rumors that originated in a specific district. */
export function getRumorsInDistrict(rumors: PlayerRumor[], districtId: string): PlayerRumor[] {
  return rumors.filter((r) => r.originDistrictId === districtId);
}

// --- Namespace (F-19a23718) ---
//
// world.modules['player-rumor'] = { rumors: PlayerRumor[] } — the exact shape
// director.test.ts:287 pins and director.ts's RUMORS ABOUT YOU section reads
// via `namespace<{ rumors: unknown }>(world, 'player-rumor')?.rumors`. The
// persistence DEFAULT is registered by player-leverage.ts's
// createPlayerLeverageCore (its 'seed' verb is the production writer); these
// accessors live here because the namespace's data shape (PlayerRumor[]) is
// this file's own domain, mirroring how world-tick.ts and companion-core.ts
// each keep their namespace's typed accessors beside the type they own.

export type PlayerRumorState = {
  rumors: PlayerRumor[];
};

const PLAYER_RUMOR_MODULE_ID = 'player-rumor';

/**
 * Read the player-rumor namespace, defaulting to an empty ledger when absent
 * or malformed — the SAME lazy-init-if-absent contract world-tick.ts's
 * getWorldTickState and companion-core.ts's getPartyState already use, so
 * calling this before createPlayerLeverageCore has registered the real
 * namespace default (or on a pre-v2.9 save) degrades quietly instead of
 * throwing.
 */
export function getPlayerRumorState(world: WorldState): PlayerRumorState {
  const ns = world.modules[PLAYER_RUMOR_MODULE_ID];
  if (
    ns && typeof ns === 'object' && !Array.isArray(ns) &&
    Array.isArray((ns as PlayerRumorState).rumors)
  ) {
    return ns as PlayerRumorState;
  }
  return { rumors: [] };
}

/** Persist the player-rumor namespace. */
export function setPlayerRumorState(world: WorldState, state: PlayerRumorState): void {
  world.modules[PLAYER_RUMOR_MODULE_ID] = state;
}

/**
 * Deny or bury a specific rumor by id (F-19a23718). This is the REAL call
 * site player-leverage.ts's resolveRumorAction 'deny'/'bury-scandal' cases
 * point to — looked up by rumor id from action.parameters at the verb-wrapper
 * layer (resolveRumorAction itself is a pure function with no world/namespace
 * access, so it cannot perform the lookup itself). A stale comment in that
 * switch previously claimed a non-existent "game.ts" module handled this; no
 * such file exists anywhere in this codebase.
 *
 * Quietly no-ops (returns undefined) when the id isn't found — a stale,
 * already-decayed, or mistyped rumor id degrades rather than throwing.
 */
export function applyRumorManipulation(
  world: WorldState,
  subAction: 'deny' | 'bury-scandal',
  rumorId: string,
  /**
   * 0-1 party suppression strength, composed by the caller from
   * AbilityModifiers.rumorSuppressionChance. Defaults to 0, so every existing
   * caller and every partyless world behaves exactly as before.
   */
  suppressionStrength = 0,
): PlayerRumor | undefined {
  const state = getPlayerRumorState(world);
  const index = state.rumors.findIndex((r) => r.id === rumorId);
  if (index === -1) return undefined;

  const updated = subAction === 'deny'
    ? denyRumor(state.rumors[index], suppressionStrength)
    : buryRumor(state.rumors[index], suppressionStrength);

  const rumors = [...state.rumors];
  rumors[index] = updated;
  setPlayerRumorState(world, { ...state, rumors });
  return updated;
}

// --- Director Display ---

/** Format a single rumor for the director /rumors view. */
export function formatRumorForDirector(
  rumor: PlayerRumor,
  opts?: { ascii?: boolean },
): string {
  const arrow = opts?.ascii ? '->' : '→';
  const conf = Math.round(rumor.confidence * 100);
  const dist = Math.round(rumor.distortion * 100);
  const spread = rumor.spreadTo.length > 0 ? rumor.spreadTo.join(` ${arrow} `) : 'none';
  const parts = [
    `  "${rumor.claim}"`,
    `    Subject: ${rumor.subjectDescriptor}`,
    `    Valence: ${rumor.valence} | Confidence: ${conf}% | Distortion: ${dist}%`,
    `    Origin: ${rumor.originFactionId ?? '?'} / ${rumor.originDistrictId ?? '?'} (tick ${rumor.originTick})`,
    `    Spread: ${spread}`,
    `    Mutations: ${rumor.mutationCount}`,
  ];
  if (rumor.sourceMilestone) {
    parts.splice(2, 0, `    Source: milestone "${rumor.sourceMilestone}"`);
  }
  return parts.join('\n');
}
