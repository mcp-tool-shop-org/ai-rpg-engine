// opportunity-core — emergent opportunity generation from world state
// v1.9: The world offers work because it needs things. Contracts, bounties,
// favors, supply runs — generated deterministically from pressures, scarcity,
// NPC goals, faction needs, and companion asks. Pure functions, no module registration.

import type { WorldState } from '@ai-rpg-engine/core';
import type { LeverageCurrency, LeverageState } from './player-leverage.js';
import type { SupplyCategory, DistrictEconomy } from './economy-core.js';
import type { ObligationKind, ObligationDirection, NpcProfile, NpcObligationLedger, LoyaltyBreakpoint } from './npc-agency.js';
import type { WorldPressure, PressureKind } from './pressure-system.js';
import type { RumorValence } from './player-rumor.js';
import type { CompanionState } from './companion-core.js';
import { getSupplyLevel } from './economy-core.js';
import { getObligationsToward, getNetObligationWeight } from './npc-agency.js';

// --- Types ---

export type OpportunityKind =
  | 'contract'
  | 'favor-request'
  | 'bounty'
  | 'supply-run'
  | 'recovery'
  | 'escort'
  | 'investigation'
  | 'faction-job';

export type OpportunityStatus =
  | 'available'
  | 'accepted'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'declined'
  | 'abandoned'
  | 'betrayed';

export type OpportunityVisibility = 'hidden' | 'rumored' | 'known' | 'offered';

export type OpportunityReward =
  | { type: 'reputation'; factionId: string; delta: number }
  | { type: 'leverage'; currency: LeverageCurrency; delta: number }
  | { type: 'materials'; category: SupplyCategory; quantity: number }
  | { type: 'economy-shift'; districtId: string; category: SupplyCategory; delta: number }
  | { type: 'obligation'; kind: ObligationKind; direction: ObligationDirection; npcId: string; magnitude: number }
  | { type: 'item'; itemTag: string; rarity: string }
  | { type: 'rumor'; claim: string; valence: RumorValence; spreadTo: string[] };

export type OpportunityRisk =
  | { type: 'heat'; delta: number }
  | { type: 'reputation'; factionId: string; delta: number }
  | { type: 'alert'; factionId: string; delta: number }
  | { type: 'combat'; threatLevel: number }
  | { type: 'obligation'; kind: ObligationKind; direction: 'player-owes-npc'; npcId: string; magnitude: number };

export type OpportunityState = {
  id: string;
  kind: OpportunityKind;
  status: OpportunityStatus;
  // Source
  sourceNpcId?: string;
  sourceFactionId?: string;
  // Description (structured, not prose — Claude narrates from these)
  title: string;
  description: string;
  objectiveDescription: string;
  // Linking
  linkedPressureId?: string;
  linkedDistrictId?: string;
  linkedRumorIds: string[];
  linkedNpcIds: string[];
  tags: string[];
  // Rewards + risks
  rewards: OpportunityReward[];
  risks: OpportunityRisk[];
  // Lifecycle
  visibility: OpportunityVisibility;
  urgency: number; // 0-1
  turnsRemaining: number | null; // null = no deadline
  createdAtTick: number;
  acceptedAtTick?: number;
  resolvedAtTick?: number;
  // Genre context
  genre: string;
};

export type OpportunityInputs = {
  activeOpportunities: OpportunityState[];
  activePressures: WorldPressure[];
  npcProfiles: NpcProfile[];
  npcObligations: Map<string, NpcObligationLedger>;
  factionStates: Record<string, { alertLevel: number; cohesion: number }>;
  playerReputations: Array<{ factionId: string; value: number }>;
  playerLeverage: LeverageState;
  districtEconomies: Map<string, DistrictEconomy>;
  companions: CompanionState[];
  playerDistrictId: string;
  playerLevel: number;
  currentTick: number;
  genre: string;
  totalTurns: number;
  /**
   * Kinds resolved recently, newest-irrelevant — only `resolvedAtTick` is
   * read, against KIND_RECURRENCE_COOLDOWN. Optional: a caller that does not
   * supply it gets exactly the pre-v3.7 behaviour, so every existing unit
   * fixture keeps its meaning.
   */
  recentResolutions?: Array<{ kind: OpportunityKind; resolvedAtTick: number }>;
  /**
   * Tick the last offer SPAWNED, whether or not it is still live.
   *
   * The interval guard used to read `activeOpportunities` alone, and
   * `tickOpportunities` drops anything resolved from that list — so a player
   * who cleared their queue had an EMPTY active list, skipped the guard
   * entirely, and got a fresh offer every single round. Measured at 17-20
   * spawns across a 40-round session against a floor that should have capped
   * it near 13. The players who engage most got the most noise, which is
   * precisely backwards.
   *
   * Optional: absent means "fall back to the active list", i.e. exactly the
   * old behaviour, so existing fixtures keep their meaning.
   */
  lastSpawnTick?: number;
};

export type OpportunitySpawnResult = {
  opportunity: OpportunityState;
  /** One-line reason for director mode */
  reason: string;
};

export type OpportunityTickResult = {
  /** Opportunities still active after this tick */
  active: OpportunityState[];
  /** Opportunities that expired this tick */
  expired: OpportunityState[];
};

// --- Constants ---

/**
 * Cap on live offers.
 *
 * KEPT at 5, deliberately, against a measured session that wanted to push it
 * up: a player who pursues offers can clear 25 in forty rounds. Iyengar &
 * Lepper 2000 (When Choice is Demotivating, JPSP 79(6)) measured ~10x the
 * follow-through on six-option sets versus large ones, which puts 5 on the
 * right side of the overload boundary. The answer to "the player wants more
 * work" is not a longer list.
 */
export const MAX_ACTIVE_OPPORTUNITIES = 5;

/**
 * Floor on the gap between spawns — a FLOOR, never a metronome. Värtinen,
 * Hämäläinen & Guckelsberger 2024 (Generating RPG Quests With GPT Language
 * Models, IEEE ToG) found in a 349-player study that VARIANCE, not average
 * quality, produced the "this is noise" read. Spawning nothing beats spawning
 * weak, so nothing below promotes this floor into a schedule.
 *
 * Raised from 3 to 5 on measurement. This is counted in TICKS, and a played
 * round advances the tick about 1.2 times — so the old floor was roughly two
 * and a half rounds, and a pursuing player was measured taking 17-20 offers
 * across a 40-round session. Hazzikostas 2016 (WoW Legion world-quest
 * interview, MMORPG.com) is the counterweight: bounded "done enough" beats
 * clear-everything pressure, and full strategic credit should come from about
 * two active pursuits. Five ticks is roughly four rounds, which lands the same
 * session near nine or ten — a layer that is unmistakably alive without being
 * a conveyor.
 */
export const MIN_TURNS_BETWEEN_SPAWNS = 5;

/**
 * Turns before an offer with a HARD deadline lapses. Only kinds with diegetic
 * urgency use it — see `deadlineFor`.
 */
const DEFAULT_DEADLINE = 12;

/**
 * Urgency at which the world is in a high-pressure phase and stops handing out
 * new work.
 *
 * Booth 2009 (The AI Systems of Left 4 Dead, AIIDE keynote) is the grounding:
 * L4D's pacing worked because intensity peaks were followed by ENFORCED relax
 * valleys, not because the spawn rate was tuned flat. The quiet stretches are
 * what carry the offers. The evaluator already reads `activePressures` to
 * decide WHAT to offer; this reads the same list to decide whether to offer at
 * all.
 */
const PRESSURE_SUPPRESSION_URGENCY = 0.7;

/**
 * Turns before a kind that just resolved may be offered again.
 *
 * Howard 2011 (Skyrim Radiant Story interview, PC Gamer): even carefully
 * conditionalised radiant quests read as filler once the player noticed the
 * cycle repeat. Three offers of the same kind back to back is that cycle. 8 is
 * long enough to break the pattern inside a session without making a kind feel
 * like it has been switched off — the 5-slot cap already limits how much can
 * be live at once, so this only shapes ORDER.
 *
 * Per-KIND rather than per-(kind, source): the resolution ledger records
 * `opportunityKind` and `resolvedAtTick` and no source id, and widening a
 * persisted shape to sharpen a cooldown is not a trade worth making here.
 * `activeKindSourcePairs` already dedupes live offers by source.
 */
const KIND_RECURRENCE_COOLDOWN = 8;
const VISIBILITY_ESCALATION_TICKS = 3;
// Reputation needed before a faction (absent a companion to protect) asks the
// player for a personal escort. Deliberately higher than faction-job's
// ally-tier gate (30, see evaluateFactionOpportunities) — this is "they trust
// YOU with someone's safety," not "generic faction work is available."
const ESCORT_TRUST_THRESHOLD = 50;

// Deterministic id minting. Previously a module-global `opportunityCounter`
// minted `opp-N` ids — the same determinism footgun fixed across the engine
// (pressure-system, player-rumor, campaign-memory/journal, rumor-system/engine):
// a process-global counter is shared between engine instances (two engines with
// the same seed mint different ids) and is never serialized (a reloaded game
// restarts at 0 and collides with opportunity ids already in state). The id is
// now a pure function of the opportunity's defining content. `evaluateOpportunities`
// already forbids duplicate (kind, source) pairs among live opportunities (see
// `activeKindSourcePairs`), so (kind, source, createdAtTick) is unique within a
// run and identical across same-seed runs. No shared mutable global is used.
function contentOpportunityId(
  kind: OpportunityKind,
  sourceId: string | undefined,
  currentTick: number,
): string {
  return `opp-${kind}-${sourceId ?? 'none'}-${currentTick}`;
}

/**
 * @deprecated No module-global counter exists anymore — ids are derived from
 * opportunity content (kind + source + tick), so there is nothing to reset.
 * Retained as a no-op for back-compat with callers/fixtures that still import it.
 */
export function resetOpportunityCounter(): void {
  /* no-op: deterministic content-derived ids, no global state */
}

// --- Lifecycle ---

/**
 * Tick all active opportunities: decrement timers, remove expired,
 * escalate visibility over time. Returns active + expired arrays.
 */
export function tickOpportunities(
  opportunities: OpportunityState[],
  currentTick: number,
): OpportunityTickResult {
  const active: OpportunityState[] = [];
  const expired: OpportunityState[] = [];

  for (const opp of opportunities) {
    // Only tick available or accepted opportunities
    if (opp.status !== 'available' && opp.status !== 'accepted') continue;

    // Expire if turnsRemaining hit 0
    if (opp.turnsRemaining !== null && opp.turnsRemaining <= 0) {
      expired.push({ ...opp, status: 'expired', resolvedAtTick: currentTick });
      continue;
    }

    const updated = { ...opp };

    // Decrement timer
    if (updated.turnsRemaining !== null) {
      updated.turnsRemaining = updated.turnsRemaining - 1;
    }

    // Escalate visibility over time
    const age = currentTick - updated.createdAtTick;
    if (updated.visibility === 'hidden' && age >= VISIBILITY_ESCALATION_TICKS) {
      updated.visibility = 'rumored';
    } else if (updated.visibility === 'rumored' && age >= VISIBILITY_ESCALATION_TICKS * 2) {
      updated.visibility = 'known';
    } else if (updated.visibility === 'known' && age >= VISIBILITY_ESCALATION_TICKS * 3) {
      updated.visibility = 'offered';
    }

    active.push(updated);
  }

  return { active, expired };
}

// --- Queries ---

export function getAvailableOpportunities(opps: OpportunityState[]): OpportunityState[] {
  return opps.filter((o) => o.status === 'available');
}

export function getAcceptedOpportunities(opps: OpportunityState[]): OpportunityState[] {
  return opps.filter((o) => o.status === 'accepted');
}

export function getOpportunityById(opps: OpportunityState[], id: string): OpportunityState | undefined {
  return opps.find((o) => o.id === id);
}

export function getOpportunitiesForNpc(opps: OpportunityState[], npcId: string): OpportunityState[] {
  return opps.filter((o) => o.sourceNpcId === npcId || o.linkedNpcIds.includes(npcId));
}

export function getOpportunitiesForFaction(opps: OpportunityState[], factionId: string): OpportunityState[] {
  return opps.filter((o) => o.sourceFactionId === factionId);
}

// ---------------------------------------------------------------------------
// Persistence (world.modules['opportunity-core']) — F-ceed887f/F-f3f2a84c.
//
// This file otherwise stays pure functions with no module registration (see
// file header) — but SOMETHING must own the read/write contract for the
// world.modules['opportunity-core'] namespace director.test.ts already pins
// (`{ opportunities: [...] }`) and endgame.ts's own comment documents as
// unwritten today ("opportunity-core keeps no world.modules state"). These
// two accessors are that contract, mirroring economy-core.ts's
// getEconomyCoreState/setDistrictEconomy: non-attaching read (safe on a
// structuredClone'd director-mode world; degrades to [] on absence or a
// malformed shape; never throws), tolerant merge-write (spreads whatever
// else already lives in the namespace — e.g. opportunity-resolution.ts's
// own `resolvedOpportunities` ledger — so neither writer clobbers the
// other's field). world-tick.ts's per-round spawn/tick wire (F-ceed887f)
// and opportunity-resolution.ts's 'opportunity' verb (F-f3f2a84c) both read
// and write through these, never touching world.modules directly.
// ---------------------------------------------------------------------------

type OpportunityCoreNamespace = {
  opportunities?: unknown;
  resolvedOpportunities?: unknown;
};

function peekOpportunityCoreNamespace(world: WorldState): OpportunityCoreNamespace | undefined {
  const ns = world.modules['opportunity-core'];
  return ns && typeof ns === 'object' && !Array.isArray(ns) ? (ns as OpportunityCoreNamespace) : undefined;
}

/**
 * Non-attaching read of the persisted opportunities array. [] when the
 * namespace is absent or malformed — never throws, never attaches (a read
 * taken before this call is byte-identical to one taken after).
 */
export function getPersistedOpportunities(world: WorldState): OpportunityState[] {
  const value = peekOpportunityCoreNamespace(world)?.opportunities;
  return Array.isArray(value)
    ? value.filter((v): v is OpportunityState => typeof v === 'object' && v !== null)
    : [];
}

/**
 * Tolerant merge-write: persists the opportunities array without disturbing
 * any sibling field (e.g. opportunity-resolution.ts's resolvedOpportunities
 * ledger) already in the namespace.
 */
export function setPersistedOpportunities(world: WorldState, opportunities: OpportunityState[]): void {
  const existing = peekOpportunityCoreNamespace(world);
  world.modules['opportunity-core'] = { ...(existing ?? {}), opportunities };
}

// --- Evaluation ---

type ScoredCandidate = {
  opportunity: OpportunityState;
  score: number;
  reason: string;
};

/**
 * Evaluate simulation state for new opportunity. Returns at most ONE new opportunity.
 * Returns null most turns — scarcity by design.
 */
export function evaluateOpportunities(inputs: OpportunityInputs): OpportunitySpawnResult | null {
  // Capacity guard
  const liveCount = inputs.activeOpportunities.filter(
    (o) => o.status === 'available' || o.status === 'accepted',
  ).length;
  if (liveCount >= MAX_ACTIVE_OPPORTUNITIES) return null;

  // Interval guard — measured against the last SPAWN, not the last surviving
  // offer (see OpportunityInputs.lastSpawnTick).
  const spawnTicks = inputs.activeOpportunities.map((o) => o.createdAtTick);
  if (inputs.lastSpawnTick !== undefined) spawnTicks.push(inputs.lastSpawnTick);
  if (spawnTicks.length > 0) {
    const mostRecent = Math.max(...spawnTicks);
    if (inputs.currentTick - mostRecent < MIN_TURNS_BETWEEN_SPAWNS) return null;
  }


  // Existing kinds (no duplicate kinds unless different sources)
  const activeKindSourcePairs = new Set(
    inputs.activeOpportunities
      .filter((o) => o.status === 'available' || o.status === 'accepted')
      .map((o) => `${o.kind}:${o.sourceNpcId ?? o.sourceFactionId ?? 'none'}`),
  );

  // Collect candidates from all evaluation rules
  const candidates: ScoredCandidate[] = [];

  const pressureLinked = evaluatePressureLinkedOpportunities(inputs, activeKindSourcePairs);
  if (pressureLinked) candidates.push(pressureLinked);

  const scarcity = evaluateScarcityOpportunities(inputs, activeKindSourcePairs);
  if (scarcity) candidates.push(scarcity);

  const npcGoal = evaluateNpcGoalOpportunities(inputs, activeKindSourcePairs);
  if (npcGoal) candidates.push(npcGoal);

  const obligation = evaluateObligationOpportunities(inputs, activeKindSourcePairs);
  if (obligation) candidates.push(obligation);

  const faction = evaluateFactionOpportunities(inputs, activeKindSourcePairs);
  if (faction) candidates.push(faction);

  const companion = evaluateCompanionOpportunities(inputs, activeKindSourcePairs);
  if (companion) candidates.push(companion);

  const district = evaluateDistrictOpportunities(inputs, activeKindSourcePairs);
  if (district) candidates.push(district);

  const escort = evaluateEscortOpportunities(inputs, activeKindSourcePairs);
  if (escort) candidates.push(escort);

  if (candidates.length === 0) return null;

  // Relax-valley filter (Booth 2009 — see PRESSURE_SUPPRESSION_URGENCY). While
  // something urgent is bearing down, the world stops handing out UNRELATED
  // side work.
  //
  // A filter and not an early return, which the first draft got wrong: an
  // opportunity carrying `linkedPressureId` IS the response to the pressure —
  // the bounty the crisis creates, the supply run the shortage needs — so
  // suppressing those suppresses exactly the thing the intensity is supposed
  // to produce, and it turned `bounty` and the pressure-linked `supply-run`
  // back off the moment this shipped. Booth's finding is that you do not PILE
  // ON during a peak; it is not that the peak should offer nothing.
  const inHighPressure = inputs.activePressures.some(
    (p) => p.urgency >= PRESSURE_SUPPRESSION_URGENCY,
  );
  const permitted = inHighPressure
    ? candidates.filter((c) => c.opportunity.linkedPressureId !== undefined)
    : candidates;
  if (permitted.length === 0) return null;

  // Recurrence cooldown (Howard 2011 — see KIND_RECURRENCE_COOLDOWN). Applied
  // AFTER the rules have spoken rather than before: a suppressed kind should
  // yield to a different kind, not silence the round. If everything on offer
  // is on cooldown, the round stays quiet — which is the intended reading.
  const onCooldown = new Set(
    (inputs.recentResolutions ?? [])
      .filter((r) => inputs.currentTick - r.resolvedAtTick < KIND_RECURRENCE_COOLDOWN)
      .map((r) => r.kind),
  );
  const fresh = permitted.filter((c) => !onCooldown.has(c.opportunity.kind));
  if (fresh.length === 0) return null;

  // Pick highest score
  fresh.sort((a, b) => b.score - a.score);
  const best = fresh[0];

  return { opportunity: best.opportunity, reason: best.reason };
}

/**
 * How long an offer of `kind` stands before it lapses — `null` means it waits.
 *
 * Zagal, Björk & Lewis 2013 (Dark Patterns in the Design of Games, FDG) name
 * APPOINTMENT DYNAMICS — content that expires on a schedule — as the mechanism
 * that converts play into obligation. Every kind used to carry the same flat
 * 12-turn clock, which made a companion's personal request and a faction's
 * emergency equally punishing to postpone.
 *
 * So the clock is now the fiction's, not the system's. A thing with someone
 * else's urgency behind it runs out; a thing somebody is holding for you
 * waits:
 *
 *  - `bounty`, `supply-run`, `faction-job`, `escort`, `investigation`,
 *    `recovery` — a target gets away, a shipment is needed NOW, a convoy
 *    leaves, a trail goes cold. These keep the deadline. (Pressure-linked
 *    spawns override it with their own pressure's timer, which is shorter and
 *    more specific — that path is untouched.)
 *  - `contract` and `favor-request` — an employer who wants to hire you and a
 *    friend who needs help are not going anywhere. These wait.
 *
 * Hazzikostas 2016 (WoW Legion world-quest interview) is the companion
 * finding: bounded "done enough" beats clear-everything pressure. With the
 * 5-slot cap and two kinds that never lapse, a player can leave things on the
 * table without losing them.
 */
export function deadlineFor(kind: OpportunityKind, fallback = DEFAULT_DEADLINE): number | null {
  return kind === 'contract' || kind === 'favor-request' ? null : fallback;
}

// --- Scoring ---

/**
 * Score = (urgency * 0.3 + feasibility * 0.25 + reward * 0.25 + relevance * 0.2) * 100
 */
function scoreCandidate(
  opp: OpportunityState,
  inputs: OpportunityInputs,
): number {
  const urgency = opp.urgency;

  // Feasibility: player has reasonable standing (not hostile with source faction)
  let feasibility = 0.5;
  if (opp.sourceFactionId) {
    const rep = inputs.playerReputations.find((r) => r.factionId === opp.sourceFactionId);
    if (rep) {
      feasibility = rep.value >= 0 ? Math.min(1, 0.5 + rep.value / 200) : Math.max(0, 0.5 + rep.value / 200);
    }
  }

  // Reward magnitude: count of rewards weighted by type
  const rewardScore = Math.min(1, opp.rewards.length * 0.25);

  // Relevance: same district, linked to pressures, companion involvement
  let relevance = 0.3;
  if (opp.linkedDistrictId === inputs.playerDistrictId) relevance += 0.3;
  if (opp.linkedPressureId) relevance += 0.2;
  if (opp.tags.includes('personal-ask')) relevance += 0.2;
  relevance = Math.min(1, relevance);

  return (urgency * 0.3 + feasibility * 0.25 + rewardScore * 0.25 + relevance * 0.2) * 100;
}

// --- Evaluation Rules ---

/** Pressure-linked: active pressures seed related opportunities. */
function evaluatePressureLinkedOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  for (const pressure of inputs.activePressures) {
    // bounty-issued → bounty opportunity
    if (
      pressure.kind === 'bounty-issued' &&
      !hasPairConflict(activePairs, 'bounty', pressure.sourceFactionId)
    ) {
      // Only offer bounty if player has reasonable rep with the faction being bounty'd
      // (bounty is offered to the player by a RIVAL faction of the bounty source)
      const rivalFaction = inputs.playerReputations.find(
        (r) => r.factionId !== pressure.sourceFactionId && r.value >= 10,
      );
      if (rivalFaction) {
        const opp = makeOpportunity({
          kind: 'bounty',
          sourceFactionId: rivalFaction.factionId,
          title: `Collect the bounty on ${pressure.sourceFactionId}'s target`,
          description: `${rivalFaction.factionId} wants someone to deal with the bounty target.`,
          objectiveDescription: 'Eliminate or capture the target.',
          linkedPressureId: pressure.id,
          linkedDistrictId: inputs.playerDistrictId,
          urgency: pressure.urgency,
          turnsRemaining: pressure.turnsRemaining ?? DEFAULT_DEADLINE,
          visibility: 'offered',
          rewards: [
            { type: 'reputation', factionId: rivalFaction.factionId, delta: 15 },
            { type: 'leverage', currency: 'blackmail', delta: 5 },
          ],
          risks: [
            { type: 'reputation', factionId: pressure.sourceFactionId, delta: -10 },
            { type: 'combat', threatLevel: 3 },
          ],
          genre: inputs.genre,
          currentTick: inputs.currentTick,
          tags: ['combat', 'hostile'],
        });
        return {
          opportunity: opp,
          score: scoreCandidate(opp, inputs),
          reason: `Bounty pressure ${pressure.id} creates bounty opportunity via ${rivalFaction.factionId}`,
        };
      }
    }

    // supply-crisis → supply-run
    if (
      pressure.kind === 'supply-crisis' &&
      !hasPairConflict(activePairs, 'supply-run', pressure.sourceFactionId)
    ) {
      const opp = makeOpportunity({
        kind: 'supply-run',
        sourceFactionId: pressure.sourceFactionId,
        title: `Deliver supplies for ${pressure.sourceFactionId}`,
        description: `${pressure.sourceFactionId} is critically short on supplies and needs a runner.`,
        objectiveDescription: 'Acquire and deliver the needed supplies.',
        linkedPressureId: pressure.id,
        linkedDistrictId: inputs.playerDistrictId,
        urgency: pressure.urgency,
        turnsRemaining: pressure.turnsRemaining ?? DEFAULT_DEADLINE,
        visibility: 'offered',
        rewards: [
          { type: 'reputation', factionId: pressure.sourceFactionId, delta: 10 },
          { type: 'leverage', currency: 'legitimacy', delta: 5 },
        ],
        risks: [
          { type: 'heat', delta: 5 },
        ],
        genre: inputs.genre,
        currentTick: inputs.currentTick,
        tags: ['logistics'],
      });
      return {
        opportunity: opp,
        score: scoreCandidate(opp, inputs),
        reason: `Supply crisis pressure ${pressure.id} creates supply-run opportunity`,
      };
    }

    // faction-summons → faction-job
    if (
      pressure.kind === 'faction-summons' &&
      !hasPairConflict(activePairs, 'faction-job', pressure.sourceFactionId)
    ) {
      const opp = makeOpportunity({
        kind: 'faction-job',
        sourceFactionId: pressure.sourceFactionId,
        title: `${pressure.sourceFactionId} has a mission for you`,
        description: `The faction summons you to discuss an important assignment.`,
        objectiveDescription: 'Meet with faction leadership and accept or decline their mission.',
        linkedPressureId: pressure.id,
        linkedDistrictId: inputs.playerDistrictId,
        urgency: pressure.urgency,
        turnsRemaining: pressure.turnsRemaining ?? DEFAULT_DEADLINE,
        visibility: 'offered',
        rewards: [
          { type: 'reputation', factionId: pressure.sourceFactionId, delta: 20 },
          { type: 'leverage', currency: 'influence', delta: 8 },
        ],
        risks: [
          { type: 'reputation', factionId: pressure.sourceFactionId, delta: -10 },
        ],
        genre: inputs.genre,
        currentTick: inputs.currentTick,
        tags: ['diplomatic', 'faction'],
      });
      return {
        opportunity: opp,
        score: scoreCandidate(opp, inputs),
        reason: `Faction summons pressure ${pressure.id} creates faction-job`,
      };
    }
  }

  return null;
}

/** Scarcity-driven: low supply in player's district → supply-run. */
function evaluateScarcityOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  const economy = inputs.districtEconomies.get(inputs.playerDistrictId);
  if (!economy) return null;

  // Find the scarcest supply below threshold
  const categories: SupplyCategory[] = [
    'medicine', 'weapons', 'ammunition', 'food', 'fuel', 'luxuries', 'components', 'contraband',
  ];

  let worstCategory: SupplyCategory | null = null;
  let worstLevel = 20; // threshold

  for (const cat of categories) {
    if (cat === 'contraband') continue; // Contraband scarcity handled by black market, not supply runs
    const level = getSupplyLevel(economy, cat);
    if (level < worstLevel) {
      // Find a faction in this district that could offer the job
      const factionId = findLocalFaction(inputs);
      if (factionId && !hasPairConflict(activePairs, 'supply-run', factionId)) {
        worstCategory = cat;
        worstLevel = level;
      }
    }
  }

  if (!worstCategory) return null;

  const factionId = findLocalFaction(inputs)!;
  const urgency = Math.min(1, (20 - worstLevel) / 20 * 0.5 + 0.3);

  const opp = makeOpportunity({
    kind: 'supply-run',
    sourceFactionId: factionId,
    title: `Source ${worstCategory} for the district`,
    description: `${worstCategory} supplies are critically low. Someone needs to find more.`,
    objectiveDescription: `Acquire ${worstCategory} and deliver it to the district.`,
    linkedDistrictId: inputs.playerDistrictId,
    urgency,
    turnsRemaining: deadlineFor('supply-run'),
    visibility: 'known',
    rewards: [
      { type: 'reputation', factionId, delta: 8 },
      { type: 'economy-shift', districtId: inputs.playerDistrictId, category: worstCategory, delta: 15 },
      { type: 'leverage', currency: 'legitimacy', delta: 3 },
    ],
    risks: [
      { type: 'heat', delta: 3 },
    ],
    genre: inputs.genre,
    currentTick: inputs.currentTick,
    tags: ['logistics', 'scarcity'],
  });

  return {
    opportunity: opp,
    score: scoreCandidate(opp, inputs),
    reason: `${worstCategory} at level ${worstLevel} in player district — supply-run opportunity`,
  };
}

/** NPC goal-driven: favorable/allied NPCs with bargain or recruit goals → contract. */
function evaluateNpcGoalOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  for (const npc of inputs.npcProfiles) {
    // Skip hostile or compromised NPCs
    if (npc.breakpoint === 'hostile' || npc.breakpoint === 'compromised') continue;
    // Must have favorable+ relationship
    if (npc.breakpoint !== 'allied' && npc.breakpoint !== 'favorable') continue;

    // Check for bargain goal → contract
    const bargainGoal = npc.goals.find((g) => g.verb === 'bargain' && g.priority >= 0.5);
    if (bargainGoal && !hasPairConflict(activePairs, 'contract', npc.npcId)) {
      const factionId = npc.factionId ?? undefined;
      const opp = makeOpportunity({
        kind: 'contract',
        sourceNpcId: npc.npcId,
        sourceFactionId: factionId,
        title: `${npc.name} has a job for you`,
        description: `${npc.name} wants to hire you for a task.`,
        objectiveDescription: bargainGoal.reason || 'Complete the task for your employer.',
        linkedDistrictId: inputs.playerDistrictId,
        linkedNpcIds: [npc.npcId],
        urgency: bargainGoal.priority * 0.7,
        turnsRemaining: deadlineFor('contract'),
        visibility: 'offered',
        rewards: [
          { type: 'leverage', currency: 'favor', delta: 5 },
          ...(factionId ? [{ type: 'reputation' as const, factionId, delta: 5 }] : []),
          { type: 'obligation', kind: 'favor' as const, direction: 'npc-owes-player' as const, npcId: npc.npcId, magnitude: 3 },
        ],
        risks: [],
        genre: inputs.genre,
        currentTick: inputs.currentTick,
        tags: ['npc-sourced'],
      });

      return {
        opportunity: opp,
        score: scoreCandidate(opp, inputs),
        reason: `${npc.name} (${npc.breakpoint}) has bargain goal → contract`,
      };
    }

    // Check for recruit goal → faction-job
    const recruitGoal = npc.goals.find((g) => g.verb === 'recruit' && g.priority >= 0.4);
    if (recruitGoal && npc.factionId && !hasPairConflict(activePairs, 'faction-job', npc.factionId)) {
      const opp = makeOpportunity({
        kind: 'faction-job',
        sourceNpcId: npc.npcId,
        sourceFactionId: npc.factionId,
        title: `${npc.name} offers a mission on behalf of ${npc.factionId}`,
        description: `${npc.name} wants to recruit you for faction work.`,
        objectiveDescription: recruitGoal.reason || 'Prove yourself to the faction.',
        linkedDistrictId: inputs.playerDistrictId,
        linkedNpcIds: [npc.npcId],
        urgency: recruitGoal.priority * 0.6,
        turnsRemaining: deadlineFor('faction-job', DEFAULT_DEADLINE + 4),
        visibility: 'offered',
        rewards: [
          { type: 'reputation', factionId: npc.factionId, delta: 15 },
          { type: 'leverage', currency: 'influence', delta: 5 },
        ],
        risks: [
          { type: 'reputation', factionId: npc.factionId, delta: -5 },
        ],
        genre: inputs.genre,
        currentTick: inputs.currentTick,
        tags: ['npc-sourced', 'faction'],
      });

      return {
        opportunity: opp,
        score: scoreCandidate(opp, inputs),
        reason: `${npc.name} (${npc.breakpoint}) has recruit goal → faction-job`,
      };
    }
  }

  return null;
}

/** Obligation-driven: player owes NPC with high magnitude → favor-request. */
function evaluateObligationOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  for (const [npcId, ledger] of inputs.npcObligations) {
    const npcProfile = inputs.npcProfiles.find((p) => p.npcId === npcId);
    if (!npcProfile) continue;

    // Find obligations where player owes NPC
    const playerDebts = ledger.obligations.filter(
      (o) => o.direction === 'player-owes-npc' && o.magnitude >= 4,
    );

    if (playerDebts.length === 0) continue;
    if (hasPairConflict(activePairs, 'favor-request', npcId)) continue;

    const highestDebt = playerDebts.reduce((a, b) => a.magnitude > b.magnitude ? a : b);

    const opp = makeOpportunity({
      kind: 'favor-request',
      sourceNpcId: npcId,
      sourceFactionId: npcProfile.factionId ?? undefined,
      title: `${npcProfile.name} calls in a favor`,
      description: `${npcProfile.name} reminds you of the debt you owe. They need help.`,
      objectiveDescription: `Repay your obligation to ${npcProfile.name}.`,
      linkedDistrictId: inputs.playerDistrictId,
      linkedNpcIds: [npcId],
      urgency: Math.min(1, highestDebt.magnitude / 10 + 0.3),
      turnsRemaining: deadlineFor('favor-request'),
      visibility: 'offered',
      rewards: [
        { type: 'obligation', kind: 'favor', direction: 'npc-owes-player', npcId, magnitude: 2 },
        { type: 'leverage', currency: 'favor', delta: 3 },
      ],
      risks: [
        { type: 'obligation', kind: 'betrayed' as ObligationKind, direction: 'player-owes-npc', npcId, magnitude: highestDebt.magnitude + 2 },
      ],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['obligation', 'personal'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Player owes ${npcProfile.name} (magnitude ${highestDebt.magnitude}) → favor-request`,
    };
  }

  return null;
}

/** Faction-driven: allied faction with low alert → faction-job. */
function evaluateFactionOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  for (const rep of inputs.playerReputations) {
    if (rep.value < 30) continue; // Not allied enough
    const state = inputs.factionStates[rep.factionId];
    if (!state || state.alertLevel >= 50) continue; // Too on-edge to offer jobs

    if (hasPairConflict(activePairs, 'faction-job', rep.factionId)) continue;

    // Find an NPC from this faction as the quest-giver
    const factionNpc = inputs.npcProfiles.find(
      (p) => p.factionId === rep.factionId && p.breakpoint !== 'hostile',
    );

    const opp = makeOpportunity({
      kind: 'faction-job',
      sourceNpcId: factionNpc?.npcId,
      sourceFactionId: rep.factionId,
      title: `${rep.factionId} has work available`,
      description: `Your reputation with ${rep.factionId} has opened up opportunities.`,
      objectiveDescription: 'Complete a task for the faction to strengthen your standing.',
      linkedDistrictId: inputs.playerDistrictId,
      linkedNpcIds: factionNpc ? [factionNpc.npcId] : [],
      urgency: 0.4,
      turnsRemaining: deadlineFor('faction-job', DEFAULT_DEADLINE + 4),
      visibility: 'known',
      // The saturation ceiling gates the REWARD, not the offer (v3.8) — the
      // posture findLocalFaction's own note states: "district work still
      // SPAWNS… it simply stops paying reputation to someone who has run out
      // of reputation to give." A faction you are already made with keeps
      // finding you work; what it can no longer do is make you more made.
      // Influence still pays, because your standing OUTSIDE the house keeps
      // growing on the strength of who you work for.
      rewards: [
        ...(isFactionSaturated(rep.value)
          ? []
          : [{ type: 'reputation' as const, factionId: rep.factionId, delta: 10 }]),
        { type: 'leverage', currency: 'influence', delta: 5 },
      ],
      risks: [],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['faction'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Allied faction ${rep.factionId} (rep ${rep.value}, alert ${state.alertLevel}) → faction-job`,
    };
  }

  return null;
}

/** Companion-driven: companion with personalGoal → favor-request (personal-ask). */
function evaluateCompanionOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  for (const comp of inputs.companions) {
    if (!comp.active || !comp.personalGoal) continue;
    if (hasPairConflict(activePairs, 'favor-request', comp.npcId)) continue;

    const npcProfile = inputs.npcProfiles.find((p) => p.npcId === comp.npcId);
    const name = npcProfile?.name ?? comp.npcId;

    const opp = makeOpportunity({
      kind: 'favor-request',
      sourceNpcId: comp.npcId,
      title: `${name} asks for your help`,
      description: `Your companion ${name} has a personal request: "${comp.personalGoal}"`,
      objectiveDescription: comp.personalGoal,
      linkedDistrictId: inputs.playerDistrictId,
      linkedNpcIds: [comp.npcId],
      urgency: comp.morale < 40 ? 0.7 : 0.4,
      turnsRemaining: deadlineFor('favor-request', DEFAULT_DEADLINE + 8),
      visibility: 'offered',
      rewards: [
        { type: 'obligation', kind: 'favor', direction: 'npc-owes-player', npcId: comp.npcId, magnitude: 5 },
        { type: 'leverage', currency: 'favor', delta: 5 },
      ],
      risks: [],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['personal-ask', 'companion'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Companion ${name} has personal goal "${comp.personalGoal}" → favor-request`,
    };
  }

  return null;
}

/** District-driven: high instability → recovery or investigation. */
function evaluateDistrictOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  // Check player's district for instability
  const economy = inputs.districtEconomies.get(inputs.playerDistrictId);
  if (!economy) return null;

  // Use district metrics if available
  const metrics = inputs.factionStates; // district metrics come through faction states
  // We need to check district stability via economy proxy: low trade volume + black market = instability
  const isUnstable = economy.tradeVolume < 30 || economy.blackMarketActive;
  if (!isUnstable) return null;

  const factionId = findLocalFaction(inputs);

  // Black market active → investigation
  if (economy.blackMarketActive && !hasPairConflict(activePairs, 'investigation', factionId ?? 'none')) {
    const opp = makeOpportunity({
      kind: 'investigation',
      sourceFactionId: factionId,
      title: 'Investigate the black market activity',
      description: 'Contraband is flowing freely. Someone wants answers.',
      objectiveDescription: 'Gather information about the black market operation.',
      linkedDistrictId: inputs.playerDistrictId,
      urgency: 0.5,
      turnsRemaining: deadlineFor('investigation'),
      visibility: 'rumored',
      rewards: [
        ...(factionId ? [{ type: 'reputation' as const, factionId, delta: 10 }] : []),
        { type: 'leverage', currency: 'blackmail' as LeverageCurrency, delta: 8 },
      ],
      risks: [
        { type: 'heat', delta: 10 },
        { type: 'combat', threatLevel: 2 },
      ],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['underworld', 'stealth'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Black market active in player district → investigation`,
    };
  }

  // Low trade volume → recovery (district needs something found/restored)
  if (economy.tradeVolume < 30 && !hasPairConflict(activePairs, 'recovery', factionId ?? 'none')) {
    const opp = makeOpportunity({
      kind: 'recovery',
      sourceFactionId: factionId,
      title: 'Recover lost trade goods',
      description: 'Trade has nearly collapsed. Missing shipments need to be found.',
      objectiveDescription: 'Locate and recover the missing goods.',
      linkedDistrictId: inputs.playerDistrictId,
      urgency: 0.4,
      turnsRemaining: deadlineFor('recovery'),
      visibility: 'known',
      rewards: [
        ...(factionId ? [{ type: 'reputation' as const, factionId, delta: 8 }] : []),
        { type: 'leverage', currency: 'legitimacy' as LeverageCurrency, delta: 5 },
      ],
      risks: [
        { type: 'combat', threatLevel: 1 },
      ],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['exploration'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Low trade volume (${economy.tradeVolume}) in player district → recovery`,
    };
  }

  return null;
}

/**
 * Escort-driven: a protective-travel need. Fires only when BOTH hold:
 *  (1) someone worth protecting — an active companion, or (absent that) a
 *      faction that trusts the player enough for a personal ask; AND
 *  (2) the player's district has gone dangerous — same instability proxy
 *      evaluateDistrictOpportunities uses (low trade volume or an active
 *      black market).
 * On a seed-0/fresh world (no companions, no reputations, stable economy)
 * both halves fail, so this never fires — the AND-gate IS the seed-0
 * guarantee, not an extra check bolted on top of it.
 */
function evaluateEscortOpportunities(
  inputs: OpportunityInputs,
  activePairs: Set<string>,
): ScoredCandidate | null {
  const economy = inputs.districtEconomies.get(inputs.playerDistrictId);
  if (!economy) return null;

  const isDangerous = economy.tradeVolume < 30 || economy.blackMarketActive;
  if (!isDangerous) return null;
  const urgency = economy.blackMarketActive ? 0.6 : 0.45;

  // Path 1: an active companion is the highest-priority charge to protect.
  // Sorted by npcId — `companions` order reflects join order, not a stable
  // game-state key, so ties are broken deterministically rather than by
  // array position.
  const companion = inputs.companions
    .filter((c) => c.active)
    .slice()
    .sort((a, b) => a.npcId.localeCompare(b.npcId))[0];

  if (companion && !hasPairConflict(activePairs, 'escort', companion.npcId)) {
    const npcProfile = inputs.npcProfiles.find((p) => p.npcId === companion.npcId);
    const name = npcProfile?.name ?? companion.npcId;

    const opp = makeOpportunity({
      kind: 'escort',
      sourceNpcId: companion.npcId,
      title: `Escort ${name} through dangerous territory`,
      description: `${name} needs safe passage, and the roads through this district have gone dangerous.`,
      objectiveDescription: `Escort ${name} safely across the district.`,
      linkedDistrictId: inputs.playerDistrictId,
      linkedNpcIds: [companion.npcId],
      urgency,
      turnsRemaining: deadlineFor('escort'),
      visibility: 'offered',
      rewards: [
        { type: 'leverage', currency: 'favor', delta: 4 },
        { type: 'obligation', kind: 'favor', direction: 'npc-owes-player', npcId: companion.npcId, magnitude: 3 },
      ],
      risks: [
        { type: 'combat', threatLevel: 2 },
      ],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['protective', 'companion', 'personal-ask'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `${name} needs protective escort through a dangerous district — escort opportunity`,
    };
  }

  // Path 2: no companion to protect, but a faction that trusts the player
  // enough for a personal ask — a materially higher bar than faction-job's
  // ally-tier check (see ESCORT_TRUST_THRESHOLD).
  const trustedFaction = inputs.playerReputations
    .filter((r) => r.value >= ESCORT_TRUST_THRESHOLD)
    .slice()
    .sort((a, b) => (b.value - a.value) || a.factionId.localeCompare(b.factionId))[0];

  if (trustedFaction && !hasPairConflict(activePairs, 'escort', trustedFaction.factionId)) {
    const factionNpc = inputs.npcProfiles
      .filter((p) => p.factionId === trustedFaction.factionId && p.breakpoint !== 'hostile')
      .sort((a, b) => a.npcId.localeCompare(b.npcId))[0];

    const opp = makeOpportunity({
      kind: 'escort',
      sourceNpcId: factionNpc?.npcId,
      sourceFactionId: trustedFaction.factionId,
      title: `${trustedFaction.factionId} needs an escort`,
      description: `${trustedFaction.factionId} trusts you enough to ask for protection through ground gone dangerous.`,
      objectiveDescription: 'Escort the faction contact safely to their destination.',
      linkedDistrictId: inputs.playerDistrictId,
      linkedNpcIds: factionNpc ? [factionNpc.npcId] : [],
      urgency,
      turnsRemaining: deadlineFor('escort'),
      visibility: 'offered',
      // Same reward ceiling as faction-job above (v3.8). The window here is
      // the narrowest in the file — ESCORT_TRUST_THRESHOLD (50) to
      // LOCAL_FACTION_SATURATION (70) is twenty points in which a faction
      // trusts you enough to ask AND still has standing to pay with — which
      // is the right shape: an escort request is a moment in a relationship,
      // not a salary. Past the ceiling they still ask, and the favour you are
      // owed is the whole payment.
      rewards: [
        ...(isFactionSaturated(trustedFaction.value)
          ? []
          : [{ type: 'reputation' as const, factionId: trustedFaction.factionId, delta: 10 }]),
        { type: 'leverage', currency: 'favor', delta: 4 },
      ],
      risks: [
        { type: 'combat', threatLevel: 2 },
      ],
      genre: inputs.genre,
      currentTick: inputs.currentTick,
      tags: ['protective', 'faction'],
    });

    return {
      opportunity: opp,
      score: scoreCandidate(opp, inputs),
      reason: `Trusted faction ${trustedFaction.factionId} (rep ${trustedFaction.value}) requests escort through a dangerous district`,
    };
  }

  return null;
}

// --- Formatting ---

const DIVIDER = '─'.repeat(60);

/** Detailed director view of a single opportunity. */
export function formatOpportunityForDirector(
  opp: OpportunityState,
  opts?: { ascii?: boolean },
): string {
  const norm = (s: string) => (opts?.ascii ? s.replace(/\u2014/g, '--') : s);
  const deadline = opp.turnsRemaining !== null ? `${opp.turnsRemaining} turns` : 'no deadline';
  const urgencyLabel = opp.urgency >= 0.7 ? 'URGENT' : opp.urgency >= 0.4 ? 'moderate' : 'low';
  const parts = [
    `  [${opp.id}] ${opp.kind.toUpperCase()}: ${norm(opp.title)}`,
    `    Status: ${opp.status} | Urgency: ${urgencyLabel} | Deadline: ${deadline}`,
    `    ${norm(opp.description)}`,
    `    Objective: ${norm(opp.objectiveDescription)}`,
  ];

  if (opp.sourceNpcId) parts.push(`    Source: ${opp.sourceNpcId}${opp.sourceFactionId ? ` (${opp.sourceFactionId})` : ''}`);
  else if (opp.sourceFactionId) parts.push(`    Source: ${opp.sourceFactionId}`);

  if (opp.linkedPressureId) parts.push(`    Linked pressure: ${opp.linkedPressureId}`);
  if (opp.linkedDistrictId) parts.push(`    District: ${opp.linkedDistrictId}`);

  if (opp.rewards.length > 0) {
    parts.push(`    Rewards:`);
    for (const r of opp.rewards) {
      parts.push(`      ${norm(formatReward(r))}`);
    }
  }

  if (opp.risks.length > 0) {
    parts.push(`    Risks:`);
    for (const r of opp.risks) {
      parts.push(`      ${norm(formatRisk(r))}`);
    }
  }

  if (opp.tags.length > 0) parts.push(`    Tags: ${opp.tags.join(', ')}`);

  return parts.join('\n');
}

/** List all opportunities with compact format. */
export function formatOpportunityListForDirector(
  opps: OpportunityState[],
  opts?: { ascii?: boolean },
): string {
  const divider = opts?.ascii ? '-'.repeat(60) : DIVIDER;
  const available = opps.filter((o) => o.status === 'available');
  const accepted = opps.filter((o) => o.status === 'accepted');

  const parts: string[] = [divider, '  === OPPORTUNITIES ===', divider];

  if (accepted.length > 0) {
    parts.push('\n  ACCEPTED:');
    for (const opp of accepted) {
      parts.push(formatOpportunityForDirector(opp, opts));
    }
  }

  if (available.length > 0) {
    parts.push('\n  AVAILABLE:');
    for (const opp of available) {
      parts.push(formatOpportunityForDirector(opp, opts));
    }
  }

  if (available.length === 0 && accepted.length === 0) {
    parts.push('  No active opportunities.');
  }

  parts.push(divider);
  return parts.join('\n');
}

/** Compact summary for narrator prompt injection (~15 tokens). */
export function formatOpportunityForNarrator(opp: OpportunityState): string {
  const urgency = opp.urgency >= 0.7 ? 'urgent' : opp.urgency >= 0.4 ? 'active' : 'available';
  const deadline = opp.turnsRemaining !== null ? `, ${opp.turnsRemaining} turns left` : '';
  return `${opp.kind}: ${opp.title} (${urgency}${deadline})`;
}

/** NPC-facing description for dialogue context. */
export function formatOpportunityForDialogue(
  opp: OpportunityState,
  opts?: { ascii?: boolean },
): string {
  const status = opp.status === 'accepted' ? 'in progress' : opp.status;
  const dash = opts?.ascii ? '--' : '—';
  const title = opts?.ascii ? opp.title.replace(/\u2014/g, '--') : opp.title;
  const deadline = opp.turnsRemaining !== null ? ` ${dash} ${opp.turnsRemaining} turns remaining` : '';
  return `${opp.kind} (${status}): ${title}${deadline}`;
}

// --- Helpers ---

function formatReward(r: OpportunityReward): string {
  switch (r.type) {
    case 'reputation': return `+${r.delta} reputation with ${r.factionId}`;
    case 'leverage': return `+${r.delta} ${r.currency}`;
    case 'materials': return `+${r.quantity} ${r.category}`;
    case 'economy-shift': return `+${r.delta} ${r.category} supply in ${r.districtId}`;
    case 'obligation': return `${r.npcId} owes you a ${r.kind} (magnitude ${r.magnitude})`;
    case 'item': return `${r.rarity} ${r.itemTag} item`;
    case 'rumor': return `${r.valence} rumor: "${r.claim}"`;
  }
}

function formatRisk(r: OpportunityRisk): string {
  switch (r.type) {
    case 'heat': return `+${r.delta} heat`;
    case 'reputation': return `${r.delta} reputation with ${r.factionId}`;
    case 'alert': return `+${r.delta} alert (${r.factionId})`;
    case 'combat': return `combat threat level ${r.threatLevel}`;
    case 'obligation': return `owe ${r.npcId} a ${r.kind} (magnitude ${r.magnitude})`;
  }
}

function hasPairConflict(activePairs: Set<string>, kind: OpportunityKind, sourceId: string | undefined): boolean {
  return activePairs.has(`${kind}:${sourceId ?? 'none'}`);
}

/**
 * Standing past which a faction stops offering district work.
 *
 * `findLocalFaction` picks whoever likes the player MOST, and the district
 * rules pay that faction +8 to +10 on every completion — so the richest
 * relationship got richer, unboundedly. Measured at reputation 190-200 across
 * a 40-round session, on a faction the player may have been actively killing
 * members of, because nothing ever took the pick away.
 *
 * A ceiling is the diegetic reading as well as the arithmetic one: a house you
 * are already a made member of has no more standing to sell you. Above this,
 * district work still SPAWNS — the kind is not gated on a faction, only its
 * reward is — it simply stops paying reputation to someone who has run out of
 * reputation to give. Deliberately above ESCORT_TRUST_THRESHOLD (50) so every
 * authored gate in the file stays reachable by the ladder.
 */
export const LOCAL_FACTION_SATURATION = 70;

/**
 * Has this faction run out of standing to sell?
 *
 * v3.7 applied the ceiling above to the DISTRICT path only, and measurement
 * this cycle found the other two faction-sourced paths compounding exactly the
 * same way. A 40-round pursuing session on the shipped catalog ended with
 * EIGHT of eleven packs holding a faction above 115, and four above 200 —
 * ashfall-dead and signal-loss at 270, jade-veil at 240, black-flag at 210.
 * `findLocalFaction` was capped; `evaluateFactionOpportunities` and escort's
 * path 2 both walk `playerReputations` sorted by standing with no upper bound,
 * so the richest relationship kept getting richer off its own rewards.
 *
 * The consequence is not a big number, it is a DEAD LADDER. Every
 * reputation-gated rule in this file — faction-job's ally tier at 30, escort's
 * ESCORT_TRUST_THRESHOLD at 50 — is a rung the player climbs once and then
 * stands on forever with one faction, while the others stay at zero because
 * nothing ever sends work their way.
 */
export function isFactionSaturated(reputation: number): boolean {
  return reputation >= LOCAL_FACTION_SATURATION;
}

export function findLocalFaction(inputs: OpportunityInputs): string | undefined {
  // Neutral-or-better, but not already saturated (see above).
  const friendly = inputs.playerReputations
    .filter((r) => r.value >= -10 && !isFactionSaturated(r.value))
    .sort((a, b) => b.value - a.value);
  return friendly[0]?.factionId;
}

export function makeOpportunity(opts: {
  kind: OpportunityKind;
  sourceNpcId?: string;
  sourceFactionId?: string;
  title: string;
  description: string;
  objectiveDescription: string;
  linkedPressureId?: string;
  linkedDistrictId?: string;
  linkedNpcIds?: string[];
  linkedRumorIds?: string[];
  urgency: number;
  turnsRemaining: number | null;
  visibility: OpportunityVisibility;
  rewards: OpportunityReward[];
  risks: OpportunityRisk[];
  genre: string;
  currentTick: number;
  tags?: string[];
}): OpportunityState {
  return {
    id: contentOpportunityId(opts.kind, opts.sourceNpcId ?? opts.sourceFactionId, opts.currentTick),
    kind: opts.kind,
    status: 'available',
    sourceNpcId: opts.sourceNpcId,
    sourceFactionId: opts.sourceFactionId,
    title: opts.title,
    description: opts.description,
    objectiveDescription: opts.objectiveDescription,
    linkedPressureId: opts.linkedPressureId,
    linkedDistrictId: opts.linkedDistrictId,
    linkedRumorIds: opts.linkedRumorIds ?? [],
    linkedNpcIds: opts.linkedNpcIds ?? [],
    tags: opts.tags ?? [],
    rewards: opts.rewards,
    risks: opts.risks,
    visibility: opts.visibility,
    urgency: opts.urgency,
    turnsRemaining: opts.turnsRemaining,
    createdAtTick: opts.currentTick,
    genre: opts.genre,
  };
}
