// state-keys.ts — zero-dependency shared constants & pure non-attaching WorldState peekers.
//
// Pillar 4 (F-aa1ec3d6): sits at the bottom of @ai-rpg-engine/modules with ZERO
// sibling value imports so traversal, dialogue, trade, crafting, cognition,
// combat, and condition-eval never drag in world-tick, player-leverage,
// npc-agency, or opportunity-resolution.

import type { EntityState, ScalarValue, WorldState } from '@ai-rpg-engine/core';

// ---------------------------------------------------------------------------
// Module namespace keys
// ---------------------------------------------------------------------------

export const WORLD_TICK_NAMESPACE = 'world-tick';
export const MOVE_ADVISOR_NAMESPACE = 'move-advisor';
export const NPC_AGENCY_NAMESPACE = 'npc-agency';
export const OPPORTUNITY_CORE_NAMESPACE = 'opportunity-core';
export const DISTRICT_CORE_NAMESPACE = 'district-core';
export const ECONOMY_CORE_NAMESPACE = 'economy-core';
export const COGNITION_CORE_NAMESPACE = 'cognition-core';
export const FACTION_COGNITION_NAMESPACE = 'faction-cognition';
export const WORLD_SPAWNS_NAMESPACE = 'world-spawns';
export const COMBAT_C2_NAMESPACE = 'combat-c2';

// ---------------------------------------------------------------------------
// Shared global & combat constants
// ---------------------------------------------------------------------------

/** Global key tracking accumulated player notoriety / heat (0..100+). */
export const HEAT_KEY = 'player_heat';

/** Default turns remaining for chained pressures spawned by fallout. */
export const CHAIN_TURNS_REMAINING = 10;

/** Maximum resolved pressure fallout records retained in world-tick state. */
export const RESOLVED_PRESSURES_KEPT = 20;

/** Confidence stamped on NPC-originated rumors spawned by fallout. */
export const NPC_RUMOR_CONFIDENCE = 0.75;

/** Default urgency for chained opportunities spawned by pressure fallout. */
export const CHAINED_OPPORTUNITY_URGENCY = 0.5;

/** Canonical combat state status IDs. */
export const COMBAT_STATES = {
  GUARDED: 'combat:guarded',
  OFF_BALANCE: 'combat:off_balance',
  EXPOSED: 'combat:exposed',
  FLEEING: 'combat:fleeing',
} as const;

/** C2 opt-in Break stun status ID (kept separate from COMBAT_STATES to preserve legacy 4-key contract). */
export const COMBAT_BROKEN_STATUS = 'combat:broken';

/** Maps generic combat roles to starter-specific stat names. */
export type CombatStatMapping = {
  /** Stat governing attack power / damage (default: 'vigor') */
  attack: string;
  /** Stat governing accuracy / evasion (default: 'instinct') */
  precision: string;
  /** Stat governing defense / mental resilience (default: 'will') */
  resolve: string;
};

export const DEFAULT_STAT_MAPPING: CombatStatMapping = {
  attack: 'vigor',
  precision: 'instinct',
  resolve: 'will',
};

// ---------------------------------------------------------------------------
// Shared structural types for pure peekers
// ---------------------------------------------------------------------------

export type LeverageCurrencyKey = 'favor' | 'debt' | 'blackmail' | 'influence' | 'heat' | 'legitimacy';
export type LeverageStateMap = Record<LeverageCurrencyKey, number>;
export type StoredFactionAccessLevel = 'denied' | 'restricted' | 'normal' | 'privileged';

export type PeekedNpcRelationship = {
  trust: number;
  fear: number;
  greed: number;
  loyalty: number;
};

export type PeekedNpcObligation = {
  id: string;
  kind: string;
  direction: string;
  npcId: string;
  counterpartyId: string;
  magnitude: number;
  sourceTag: string;
  createdAtTick: number;
  decayTurns: number | null;
};

export type PeekedNpcObligationLedger = {
  obligations: PeekedNpcObligation[];
};

export type PeekedNpcGoal = {
  verb: string;
  priority?: number;
  reason?: string;
};

export type PeekedNpcProfile = {
  npcId: string;
  relationship: PeekedNpcRelationship;
  goals: PeekedNpcGoal[];
  underPressure?: boolean;
};

export type PeekedNpcActionResult = {
  action: { npcId: string; verb?: string };
  dialogueHint?: string;
  narratorHint?: string;
};

// ---------------------------------------------------------------------------
// Pure non-attaching WorldState peekers & minimal direct helpers
// ---------------------------------------------------------------------------

const LEVERAGE_CURRENCIES: readonly LeverageCurrencyKey[] = [
  'favor',
  'debt',
  'blackmail',
  'influence',
  'heat',
  'legitimacy',
];

const ACCESS_PREFIX = 'access.';
const ACCESS_LEVELS = new Set<string>(['denied', 'restricted', 'normal', 'privileged']);

/** Read numeric player heat directly without attaching world-tick. */
export function peekPlayerHeat(world: WorldState): number {
  const raw = world.globals[HEAT_KEY];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

/** Read active pressures without attaching world.modules['world-tick']. */
export function peekActivePressures<T = { id: string; kind: string; visibility?: string; sourceFactionId?: string; urgency?: number; description?: string }>(
  world: WorldState,
): T[] {
  const mod = world.modules[WORLD_TICK_NAMESPACE] as { pressures?: T[] } | undefined;
  return Array.isArray(mod?.pressures) ? mod.pressures : [];
}

/** Read persisted move recommendation without attaching world.modules['move-advisor']. */
export function peekMoveRecommendation<T = { situationHint?: string }>(
  world: WorldState,
): T | undefined {
  const ns = world.modules[MOVE_ADVISOR_NAMESPACE];
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return undefined;
  const rec = ns as { top3?: unknown; situationTag?: unknown };
  if (!Array.isArray(rec.top3) || typeof rec.situationTag !== 'string') return undefined;
  return ns as T;
}

/** Read stored faction access override directly from actor.custom. */
export function peekStoredFactionAccess(
  custom: Record<string, string | number | boolean> | undefined,
  factionId: string,
): StoredFactionAccessLevel | undefined {
  const value = custom?.[`${ACCESS_PREFIX}${factionId}`];
  return typeof value === 'string' && ACCESS_LEVELS.has(value)
    ? (value as StoredFactionAccessLevel)
    : undefined;
}

/** Read typed leverage balances directly from custom fields. */
export function peekLeverageState(
  custom: Record<string, string | number | boolean> | undefined,
): LeverageStateMap {
  const state: LeverageStateMap = {
    favor: 0,
    debt: 0,
    blackmail: 0,
    influence: 0,
    heat: 0,
    legitimacy: 0,
  };
  if (!custom) return state;
  for (const currency of LEVERAGE_CURRENCIES) {
    const value = custom[`leverage.${currency}`];
    if (typeof value === 'number' && Number.isFinite(value)) {
      state[currency] = value;
    }
  }
  return state;
}

/** Adjust a single leverage currency (clamped 0..100) on a custom record. */
export function adjustLeverageDirect(
  custom: Record<string, string | number | boolean>,
  currency: LeverageCurrencyKey,
  delta: number,
): Record<string, string | number | boolean> {
  const key = `leverage.${currency}`;
  const current = typeof custom[key] === 'number' && Number.isFinite(custom[key] as number)
    ? (custom[key] as number)
    : 0;
  const clamped = Math.max(0, Math.min(100, current + delta));
  return { ...custom, [key]: clamped };
}

/** Apply multiple leverage currency deltas (clamped 0..100) on a custom record. */
export function applyLeverageDeltasDirect(
  custom: Record<string, string | number | boolean>,
  deltas: Partial<Record<LeverageCurrencyKey, number>>,
): Record<string, string | number | boolean> {
  let result = custom;
  for (const [currency, delta] of Object.entries(deltas) as [LeverageCurrencyKey, number | undefined][]) {
    if (typeof delta === 'number' && delta !== 0) {
      result = adjustLeverageDirect(result, currency, delta);
    }
  }
  return result;
}

/** Read persisted NPC obligation ledgers without importing npc-agency. */
export function peekNpcObligations(world: WorldState): Map<string, PeekedNpcObligationLedger> {
  const ns = world.modules[NPC_AGENCY_NAMESPACE];
  const raw =
    ns && typeof ns === 'object' && !Array.isArray(ns)
      ? (ns as { obligationLedgers?: unknown }).obligationLedgers
      : undefined;
  const out = new Map<string, PeekedNpcObligationLedger>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [npcId, ledger] of Object.entries(raw as Record<string, unknown>)) {
    if (
      ledger &&
      typeof ledger === 'object' &&
      Array.isArray((ledger as PeekedNpcObligationLedger).obligations)
    ) {
      out.set(npcId, { obligations: [...(ledger as PeekedNpcObligationLedger).obligations] });
    }
  }
  return out;
}

/** Read persisted NPC profiles without importing npc-agency. */
export function peekNpcProfiles<T = PeekedNpcProfile>(world: WorldState): T[] {
  const raw = world.modules[NPC_AGENCY_NAMESPACE] as { profiles?: T[] } | undefined;
  return Array.isArray(raw?.profiles) ? [...raw.profiles] : [];
}

/** Read persisted NPC last actions without importing npc-agency. */
export function peekNpcLastActions<T = PeekedNpcActionResult>(world: WorldState): T[] {
  const raw = world.modules[NPC_AGENCY_NAMESPACE] as { lastActions?: T[] } | undefined;
  return Array.isArray(raw?.lastActions) ? [...raw.lastActions] : [];
}

/**
 * Pure, non-attaching NPC relationship derivation mirroring `deriveNpcRelationship`
 * in `npc-agency.ts` without importing `cognition-core` or `faction-cognition`.
 */
export function deriveNpcRelationshipPure(
  world: WorldState,
  npcId: string,
  playerId: string,
): PeekedNpcRelationship {
  const entity: EntityState | undefined = world.entities[npcId];
  const cogMod = world.modules[COGNITION_CORE_NAMESPACE] as
    | {
        entityCognition?: Record<
          string,
          {
            beliefs?: Array<{ subject: string; key: string; value: ScalarValue; confidence: number }>;
            memories?: Array<{ type: string; tick: number; data: Record<string, ScalarValue> }>;
            morale?: number;
          }
        >;
      }
    | undefined;
  const cog = cogMod?.entityCognition?.[npcId];
  const beliefs = cog?.beliefs ?? [];
  const memories = cog?.memories ?? [];
  const morale = typeof cog?.morale === 'number' ? cog.morale : 70;

  const believesHostile = beliefs.some(
    (b) => b.subject === playerId && b.key === 'hostile' && b.value === true && b.confidence > 0,
  );
  const minTick = world.meta.tick - 10;
  const recentMems = memories.filter((m) => m.tick >= minTick);

  // Resolve faction without attaching faction-cognition
  const facMod = world.modules[FACTION_COGNITION_NAMESPACE] as
    | {
        membership?: Record<string, string>;
        factionCognition?: Record<string, { cohesion?: number }>;
      }
    | undefined;
  const factionId = facMod?.membership?.[npcId] ?? entity?.faction;

  // --- Trust ---
  let trust = 0;
  if (entity?.relations?.['player-trust'] !== undefined) {
    trust = Number(entity.relations['player-trust']);
  }
  if (believesHostile) {
    trust = Math.min(trust, -40);
  }
  if (recentMems.some((m) => m.type === 'was-helped' && m.data?.helperId === playerId)) {
    trust = Math.min(100, trust + 30);
  }
  if (recentMems.some((m) => m.type === 'was-attacked' && m.data?.attackerId === playerId)) {
    trust = Math.max(-100, trust - 50);
  }

  // --- Fear ---
  let fear = 0;
  if (entity?.relations?.['player-fear'] !== undefined) {
    fear = Number(entity.relations['player-fear']);
  }
  if (morale < 40) {
    fear += Math.floor((40 - morale) * 1.5);
  }
  if (believesHostile) {
    const playerEntity = world.entities[playerId];
    if (playerEntity?.zoneId === entity?.zoneId) {
      fear += 30;
    }
  }
  if (recentMems.some((m) => m.type === 'heard-combat' || m.type === 'was-attacked')) {
    fear += 20;
  }
  fear = Math.min(100, Math.max(0, fear));

  // --- Greed ---
  let greed = 30;
  if (entity?.tags.includes('merchant')) greed = 70;
  if (entity?.tags.includes('thief')) greed = 80;
  if (entity?.tags.includes('guard')) greed = 20;
  if (entity?.tags.includes('noble')) greed = 50;
  if (entity?.custom?.greed !== undefined) {
    greed = Number(entity.custom.greed);
  }
  greed = Math.min(100, Math.max(0, greed));

  // --- Loyalty ---
  let loyalty = 0;
  if (factionId) {
    const cohesion = facMod?.factionCognition?.[factionId]?.cohesion ?? 0.5;
    loyalty = Math.floor(cohesion * 80 + 20);
    if (morale < 30) {
      loyalty = Math.max(0, loyalty - 20);
    }
  }
  loyalty = Math.min(100, Math.max(0, loyalty));

  return {
    trust: Math.min(100, Math.max(-100, trust)),
    fear,
    greed,
    loyalty,
  };
}

const MAX_TEXTURE_HINTS = 3;
const MAX_TEXTURE_CHARS = 80;

function deriveTextureHintPure(profile: PeekedNpcProfile, npcName: string): string | null {
  const rel = profile.relationship;
  const topGoal = profile.goals[0];
  if (!topGoal) return null;

  if (rel.fear > 60) {
    switch (topGoal.verb) {
      case 'flee': return `${npcName} edging toward the exit, eyes darting`;
      case 'conceal': return `${npcName} hunched over, guarding something closely`;
      case 'warn': return `${npcName} fidgeting, glancing at you with urgency`;
      default: return `${npcName} tense, shifting weight foot to foot`;
    }
  }
  if (rel.trust < -30) {
    switch (topGoal.verb) {
      case 'accuse': return `${npcName} watching you with narrowed eyes, jaw set`;
      case 'betray': return `${npcName} studying you with an unreadable expression`;
      case 'lie': return `${npcName} leaning against the wall, arms folded`;
      case 'conceal': return `${npcName} turning slightly away, hand near a pocket`;
      default: return `${npcName} deliberately avoiding your gaze`;
    }
  }
  if (rel.greed > 60 && topGoal.verb === 'bargain') {
    return `${npcName} eyeing your gear with a merchant's appraising look`;
  }
  if (rel.trust > 20 && profile.underPressure) {
    return `${npcName} hovering nearby, clearly wanting a private word`;
  }
  if (rel.loyalty > 60 && rel.trust > 0 && topGoal.verb === 'betray') {
    return `${npcName} staring at the floor, jaw clenched`;
  }
  if (topGoal.verb === 'recruit') {
    return `${npcName} watching you with quiet calculation`;
  }
  if (topGoal.verb === 'protect') {
    return `${npcName} positioning between you and danger, hand on weapon`;
  }
  if (topGoal.verb === 'abandon') {
    return `${npcName} staring at the horizon, pack half-gathered`;
  }
  return null;
}

/** Store key for persisted NPC disposition axis on entity.relations. */
export function relationshipBaseKey(axis: 'trust' | 'fear'): string {
  return `player-${axis}`;
}

/** Clamped ranges for persisted NPC disposition axes. */
export const RELATIONSHIP_AXIS_RANGE: Record<'trust' | 'fear', { min: number; max: number }> = {
  trust: { min: -100, max: 100 },
  fear: { min: 0, max: 100 },
};

export type PeekedOpportunity = {
  kind: string;
  status: string;
  visibility: string;
  title: string;
  urgency: number;
  turnsRemaining: number | null;
  sourceNpcId?: string;
};

/** Read persisted opportunities without importing opportunity-core. */
export function peekPersistedOpportunities(world: WorldState): PeekedOpportunity[] {
  const ns = world.modules[OPPORTUNITY_CORE_NAMESPACE] as { opportunities?: unknown } | undefined;
  if (!Array.isArray(ns?.opportunities)) return [];
  return ns.opportunities.filter(
    (o): o is PeekedOpportunity => typeof o === 'object' && o !== null,
  );
}

/** NPC-facing description for dialogue context without importing opportunity-core. */
export function formatOpportunityDialogueHint(
  opp: PeekedOpportunity,
  opts?: { ascii?: boolean },
): string {
  const status = opp.status === 'accepted' ? 'in progress' : opp.status;
  const dash = opts?.ascii ? '--' : '—';
  const title = opts?.ascii ? opp.title.replace(/\u2014/g, '--') : opp.title;
  const deadline = opp.turnsRemaining !== null ? ` ${dash} ${opp.turnsRemaining} turns remaining` : '';
  return `${opp.kind} (${status}): ${title}${deadline}`;
}

export type PeekedPressure = {
  kind: string;
  description: string;
  urgency: number;
  visibility?: string;
};

/** NPC-facing pressure description for dialogue context without importing pressure-system. */
export function formatPressureDialogueHint(
  pressure: PeekedPressure,
  opts?: { ascii?: boolean },
): string {
  const urgency = pressure.urgency >= 0.7 ? 'imminent' : pressure.urgency >= 0.4 ? 'developing' : 'emerging';
  const description = opts?.ascii ? pressure.description.replace(/\u2014/g, '--') : pressure.description;
  return `${pressure.kind} (${urgency}): ${description}`;
}

/** Pure NPC texture hint generator shared by dialogue-core and npc-agency without cyclic imports. */
export function generateNpcTexturesPure(
  profiles: readonly PeekedNpcProfile[],
  world: WorldState,
  playerId: string,
): string[] {
  const playerZone = world.entities[playerId]?.zoneId;
  if (!playerZone) return [];
  const textures: string[] = [];
  for (const profile of profiles) {
    if (textures.length >= MAX_TEXTURE_HINTS) break;
    const entity = world.entities[profile.npcId];
    if (!entity || entity.zoneId !== playerZone) continue;
    const hint = deriveTextureHintPure(profile, entity.name);
    if (hint) {
      textures.push(hint.slice(0, MAX_TEXTURE_CHARS));
    }
  }
  return textures;
}
