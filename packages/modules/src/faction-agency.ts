// faction-agency — factions as active strategic actors
// Pure functions. Goals derived from state (not stored). Deterministic evaluation.
// Actions produce effects through existing systems: pressures, rumors, districts, reputation.

import type { EngineModule, WorldState } from '@ai-rpg-engine/core';
import type { DistrictMetrics, DistrictDefinition } from './district-core.js';
import type { RumorValence } from './player-rumor.js';
import type { PressureKind, WorldPressure } from './pressure-system.js';
import type { DistrictEconomy } from './economy-core.js';
import { getSupplyLevel } from './economy-core.js';
import { getFactionCognition, getFactionMembers } from './faction-cognition.js';
import {
  getAllDistrictIds,
  getDistrictDefinition,
  getDistrictState,
  isDistrictOnAlert,
} from './district-core.js';
import { getPressuresForFaction } from './pressure-system.js';

// --- Types ---

export type FactionActionVerb =
  | 'recruit'
  | 'investigate'
  | 'retaliate'
  | 'fortify'
  | 'bribe'
  | 'spread-rumor'
  | 'sanction'
  | 'patrol'
  | 'smuggle'
  | 'hoard'
  | 'declare-claim'
  | 'blockade'
  | 'raid-supply'
  | 'open-trade';

export type FactionGoal = {
  id: string;
  label: string;
  priority: number;
  verb: FactionActionVerb;
  targetFactionId?: string;
  targetDistrictId?: string;
};

export type FactionProfile = {
  factionId: string;
  goals: FactionGoal[];
  riskTolerance: number;
  memberCount: number;
  controlledDistricts: string[];
  enemyFactions: string[];
  alliedFactions: string[];
};

export type FactionAction = {
  factionId: string;
  verb: FactionActionVerb;
  targetFactionId?: string;
  targetDistrictId?: string;
  description: string;
};

export type FactionEffect =
  | { type: 'district-metric'; districtId: string; metric: keyof DistrictMetrics; delta: number }
  | { type: 'reputation'; factionId: string; delta: number }
  | { type: 'rumor'; claim: string; valence: RumorValence; targetFactionIds: string[] }
  | { type: 'pressure'; kind: PressureKind; sourceFactionId: string; description: string; urgency: number }
  | { type: 'cohesion'; factionId: string; delta: number }
  | { type: 'alert'; factionId: string; delta: number }
  | { type: 'member-count'; factionId: string; delta: number }
  | { type: 'economy-shift'; districtId: string; category: string; delta: number; cause: string };

export type FactionActionResult = {
  action: FactionAction;
  effects: FactionEffect[];
  narratorHint: string;
  /**
   * Structured author signal, present only when resolution hit a defect —
   * e.g. an unknown verb reached `resolveFactionAction` (extended enum without
   * a matching effects-table arm). Effects are empty in that case; surfacing
   * the warning keeps the no-op observable instead of silent.
   */
  warning?: string;
};

// --- Constants ---

const MAX_GOALS = 3;
const MAX_GLOBAL_ACTIONS = 2;
const STAGGER_MODULUS = 3;

// --- Profile Building ---

/**
 * Derive a faction's current goals and profile from world state.
 * Goals are not stored — they shift as state changes.
 */
export function buildFactionProfile(
  factionId: string,
  world: WorldState,
  playerReputation: number,
  activePressures: WorldPressure[],
  districtEconomies?: Map<string, DistrictEconomy>,
): FactionProfile {
  const cognition = getFactionCognition(world, factionId);
  const members = getFactionMembers(world, factionId);
  const livingMembers = members.filter((id) => {
    const entity = world.entities[id];
    return entity && (entity.resources.hp ?? entity.resources.health ?? 1) > 0;
  });

  // Find controlled districts
  const controlledDistricts: string[] = [];
  for (const districtId of getAllDistrictIds(world)) {
    const def = getDistrictDefinition(world, districtId);
    if (def?.controllingFaction === factionId) {
      controlledDistricts.push(districtId);
    }
  }

  // Risk tolerance: high cohesion + low alert = more willing to act aggressively
  const riskTolerance = Math.max(0, Math.min(1,
    cognition.cohesion * 0.6 + (1 - cognition.alertLevel / 100) * 0.4,
  ));

  // Enemy / allied factions: player has ≤ -30 rep AND this faction has high
  // alert — only THEN do we have a confident posture to reason about other
  // factions from. alliedFactions used to be unconditionally `[]` (dead
  // field, F-9871d1eb); it now walks the SAME loop as enemyFactions instead
  // of a separate pass. A faction lands in at most one list.
  const enemyFactions: string[] = [];
  const alliedFactions: string[] = [];
  if (playerReputation <= -30 && cognition.alertLevel >= 30) {
    // This faction considers the player an enemy — track rival factions too
    for (const otherId of Object.keys(world.factions)) {
      if (otherId === factionId) continue;
      const otherCog = getFactionCognition(world, otherId);
      // Rival: high alert toward same threat, or competing for districts
      if (otherCog.alertLevel >= 40) {
        enemyFactions.push(otherId);
      } else if (otherCog.alertLevel < 10 && otherCog.cohesion >= 0.6) {
        // Calm and cohesive: not competing for the same volatile crisis —
        // provisionally read as aligned rather than rival.
        alliedFactions.push(otherId);
      }
    }
  }

  // Derive goals from state
  const goals = deriveGoals(
    factionId,
    cognition,
    livingMembers.length,
    members.length,
    playerReputation,
    controlledDistricts,
    activePressures,
    world,
    districtEconomies,
  );

  return {
    factionId,
    goals,
    riskTolerance,
    memberCount: livingMembers.length,
    controlledDistricts,
    enemyFactions,
    alliedFactions,
  };
}

function deriveGoals(
  factionId: string,
  cognition: { alertLevel: number; cohesion: number },
  livingCount: number,
  totalCount: number,
  playerReputation: number,
  controlledDistricts: string[],
  activePressures: WorldPressure[],
  world: WorldState,
  districtEconomies?: Map<string, DistrictEconomy>,
): FactionGoal[] {
  const goals: FactionGoal[] = [];
  const factionPressures = getPressuresForFaction(activePressures, factionId);

  // 1. Members depleted → recruit (priority scales with loss ratio)
  if (totalCount > 0 && livingCount < totalCount) {
    const lossRatio = 1 - livingCount / totalCount;
    if (lossRatio >= 0.2) {
      goals.push({
        id: `${factionId}-recruit`,
        label: 'Replenish ranks',
        priority: Math.min(1, lossRatio * 1.2),
        verb: 'recruit',
        targetDistrictId: controlledDistricts[0],
      });
    }
  }

  // 2. High alert + hostile reputation → retaliate
  if (cognition.alertLevel >= 50 && playerReputation <= -30) {
    const hasRetaliation = factionPressures.some(
      (p) => p.kind === 'revenge-attempt' || p.kind === 'bounty-issued',
    );
    if (!hasRetaliation) {
      goals.push({
        id: `${factionId}-retaliate`,
        label: 'Strike back',
        priority: Math.min(1, cognition.alertLevel / 100 + 0.2),
        verb: 'retaliate',
      });
    }
  }

  // 3. Moderate hostility → investigate
  if (playerReputation <= -20 && cognition.alertLevel >= 20) {
    const hasInvestigation = factionPressures.some(
      (p) => p.kind === 'investigation-opened',
    );
    if (!hasInvestigation) {
      goals.push({
        id: `${factionId}-investigate`,
        label: 'Probe the outsider',
        priority: 0.5,
        verb: 'investigate',
        targetDistrictId: controlledDistricts[0],
      });
    }
  }

  // F-35aa8ed0: close a live pressure of this faction's own. Separate ids so
  // existing spawn-oriented ranking stays byte-identical when none is live.
  if (factionPressures.some((p) => p.kind === 'investigation-opened')) {
    goals.push({
      id: `${factionId}-close-investigation`,
      label: 'Close the investigation',
      priority: 0.72,
      verb: 'investigate',
      targetDistrictId: controlledDistricts[0],
    });
  }
  if (factionPressures.some((p) => p.kind === 'bounty-issued')) {
    goals.push({
      id: `${factionId}-hunt-bounty`,
      label: 'Hunt the bounty',
      priority: 0.74,
      verb: 'patrol',
      targetDistrictId: controlledDistricts[0],
    });
  }
  if (factionPressures.some((p) => p.kind === 'trade-war')) {
    goals.push({
      id: `${factionId}-end-trade-war`,
      label: 'End the trade war',
      priority: 0.68,
      verb: 'bribe',
    });
  }

  // 4. Controlled district on alert → patrol or fortify
  for (const districtId of controlledDistricts) {
    if (isDistrictOnAlert(world, districtId)) {
      const state = getDistrictState(world, districtId);
      if (state && state.surveillance < 30) {
        goals.push({
          id: `${factionId}-fortify-${districtId}`,
          label: `Fortify ${districtId}`,
          priority: 0.6,
          verb: 'fortify',
          targetDistrictId: districtId,
        });
      } else {
        goals.push({
          id: `${factionId}-patrol-${districtId}`,
          label: `Patrol ${districtId}`,
          priority: 0.5,
          verb: 'patrol',
          targetDistrictId: districtId,
        });
      }
      break; // One district goal at a time
    }
  }

  // 5. Low cohesion → hoard (internal consolidation)
  if (cognition.cohesion < 0.5) {
    goals.push({
      id: `${factionId}-hoard`,
      label: 'Consolidate power',
      priority: Math.min(1, (1 - cognition.cohesion) * 0.8),
      verb: 'hoard',
    });
  }

  // 6. Hostile + no active pressure → spread rumor
  if (playerReputation <= -20 && factionPressures.length === 0) {
    goals.push({
      id: `${factionId}-spread-rumor`,
      label: 'Undermine the outsider',
      priority: 0.4,
      verb: 'spread-rumor',
    });
  }

  // 7. Hostile + controls district → sanction
  if (playerReputation <= -40 && controlledDistricts.length > 0) {
    goals.push({
      id: `${factionId}-sanction`,
      label: 'Restrict access',
      priority: 0.55,
      verb: 'sanction',
      targetDistrictId: controlledDistricts[0],
    });
  }

  // 8. Economy-driven goals: supply crisis → smuggle/open-trade, enemy prosperous → blockade/raid
  if (districtEconomies) {
    for (const districtId of controlledDistricts) {
      const economy = districtEconomies.get(districtId);
      if (!economy) continue;

      // Any supply below 25 in controlled district → smuggle or open-trade
      const scarcestLevel = Math.min(
        ...(['food', 'medicine', 'ammunition', 'fuel'] as const).map(
          (cat) => getSupplyLevel(economy, cat),
        ),
      );
      if (scarcestLevel < 25) {
        const verb: FactionActionVerb = cognition.cohesion > 0.6 ? 'open-trade' : 'smuggle';
        goals.push({
          id: `${factionId}-supply-${districtId}`,
          label: `Resupply ${districtId}`,
          priority: Math.min(1, (25 - scarcestLevel) / 25 * 0.8),
          verb,
          targetDistrictId: districtId,
        });
        break; // One economy goal — stop at the FIRST district with a crisis
      }
    }

    // Enemy prosperous districts → blockade or raid-supply
    for (const districtId of getAllDistrictIds(world)) {
      if (controlledDistricts.includes(districtId)) continue;
      const def = getDistrictDefinition(world, districtId);
      if (!def?.controllingFaction) continue;
      // Skip if controlling faction is not an enemy
      const isEnemy = cognition.alertLevel >= 40 && playerReputation <= -20;
      if (!isEnemy) continue;

      const economy = districtEconomies.get(districtId);
      if (!economy) continue;
      const state = getDistrictState(world, districtId);
      if (state && state.commerce > 60) {
        const verb: FactionActionVerb = cognition.cohesion > 0.5 ? 'blockade' : 'raid-supply';
        goals.push({
          id: `${factionId}-disrupt-${districtId}`,
          label: `Disrupt ${districtId}`,
          priority: 0.55,
          verb,
          targetDistrictId: districtId,
        });
        break; // One disruption target
      }
    }
  }

  // Sort by priority descending with a total, stable tie-break by goal id so
  // equal-priority goals rank identically regardless of derivation order.
  goals.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return goals.slice(0, MAX_GOALS);
}

// --- Action Evaluation ---

/**
 * Deterministic action selection. Each faction evaluates every 3rd turn (staggered).
 * Returns at most maxGlobal actions per turn.
 */
export function evaluateFactionActions(
  profiles: FactionProfile[],
  currentTick: number,
  maxGlobal = MAX_GLOBAL_ACTIONS,
): FactionAction[] {
  const actions: FactionAction[] = [];

  // Total, stable evaluation order by factionId: which factions win the
  // maxGlobal slots must not depend on the caller's Record iteration order
  // (e.g. a world rebuilt via object spread would silently reprioritize).
  const ordered = [...profiles].sort((a, b) =>
    a.factionId < b.factionId ? -1 : a.factionId > b.factionId ? 1 : 0,
  );

  for (const profile of ordered) {
    if (actions.length >= maxGlobal) break;
    if (profile.goals.length === 0) continue;

    // Stagger: deterministic hash of factionId + tick
    const hash = simpleHash(profile.factionId + currentTick);
    if (hash % STAGGER_MODULUS !== 0) continue;

    // Top-priority goal becomes the action
    const goal = profile.goals[0];
    const factionName = profile.factionId;

    actions.push({
      factionId: profile.factionId,
      verb: goal.verb,
      targetFactionId: goal.targetFactionId,
      targetDistrictId: goal.targetDistrictId,
      description: buildActionDescription(factionName, goal.verb, goal.targetDistrictId),
    });
  }

  return actions;
}

function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function buildActionDescription(
  factionName: string,
  verb: FactionActionVerb,
  districtId?: string,
): string {
  const district = districtId ?? 'their territory';
  switch (verb) {
    case 'recruit': return `${factionName} recruits new members in ${district}`;
    case 'investigate': return `${factionName} opens an investigation`;
    case 'retaliate': return `${factionName} prepares to strike back`;
    case 'fortify': return `${factionName} fortifies ${district}`;
    case 'bribe': return `${factionName} attempts to buy influence`;
    case 'spread-rumor': return `${factionName} spreads rumors about the outsider`;
    case 'sanction': return `${factionName} restricts access to ${district}`;
    case 'patrol': return `${factionName} increases patrols in ${district}`;
    case 'smuggle': return `${factionName} runs a smuggling operation in ${district}`;
    case 'hoard': return `${factionName} consolidates internal power`;
    case 'declare-claim': return `${factionName} declares control over ${district}`;
    case 'blockade': return `${factionName} blockades trade routes to ${district}`;
    case 'raid-supply': return `${factionName} raids supply stores in ${district}`;
    case 'open-trade': return `${factionName} opens trade channels in ${district}`;
    default: {
      // Exhaustiveness gate: adding a FactionActionVerb member without a
      // description arm fails the build here. At runtime (untyped caller) the
      // fallback keeps the description non-empty instead of `undefined`.
      const unknownVerb: never = verb;
      return `${factionName} acts (unrecognized verb '${String(unknownVerb)}')`;
    }
  }
}

// --- Action Resolution ---

/**
 * Resolve a faction action into concrete effects.
 * Lookup table — each verb produces a fixed set of effects.
 */
export function resolveFactionAction(
  action: FactionAction,
): FactionActionResult {
  const effects: FactionEffect[] = [];
  let narratorHint = '';
  let warning: string | undefined;

  switch (action.verb) {
    case 'recruit':
      effects.push({ type: 'member-count', factionId: action.factionId, delta: 1 });
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: 0.05 });
      if (action.targetDistrictId) {
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'morale', delta: 2 });
      }
      narratorHint = `The ${action.factionId} have been seen recruiting in ${action.targetDistrictId ?? 'the district'}`;
      break;

    case 'investigate':
      effects.push({ type: 'alert', factionId: action.factionId, delta: 10 });
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'alertPressure',
          delta: 5,
        });
      }
      narratorHint = `${action.factionId} agents are asking questions about you`;
      break;

    case 'retaliate':
      effects.push({
        type: 'pressure',
        kind: 'revenge-attempt',
        sourceFactionId: action.factionId,
        description: `${action.factionId} has sent agents to settle the score`,
        urgency: 0.6,
      });
      effects.push({ type: 'alert', factionId: action.factionId, delta: 15 });
      narratorHint = `The ${action.factionId} are planning something`;
      break;

    case 'fortify':
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'surveillance',
          delta: 10,
        });
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'stability',
          delta: 2,
        });
      }
      narratorHint = `${action.targetDistrictId ?? 'The district'} feels tighter under ${action.factionId} watch`;
      break;

    case 'bribe':
      effects.push({ type: 'reputation', factionId: action.factionId, delta: 5 });
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: -0.05 });
      narratorHint = `Someone from the ${action.factionId} has been offering coin for cooperation`;
      break;

    case 'spread-rumor':
      effects.push({
        type: 'rumor',
        claim: `The ${action.factionId} warns that the outsider cannot be trusted`,
        valence: 'fearsome',
        targetFactionIds: [],
      });
      narratorHint = `Whispers against you are spreading from ${action.factionId} circles`;
      break;

    case 'sanction':
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'alertPressure',
          delta: 10,
        });
      }
      effects.push({ type: 'reputation', factionId: action.factionId, delta: -5 });
      narratorHint = `The ${action.factionId} have restricted access in ${action.targetDistrictId ?? 'their territory'}`;
      break;

    case 'patrol':
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'surveillance',
          delta: 15,
        });
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'intruderLikelihood',
          delta: -5,
        });
      }
      narratorHint = `${action.factionId} patrols are thicker in ${action.targetDistrictId ?? 'the area'}`;
      break;

    case 'smuggle':
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'stability',
          delta: -3,
        });
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'commerce', delta: 3 });
      }
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: 0.03 });
      narratorHint = `Something is moving through ${action.targetDistrictId ?? 'the district'} at odd hours`;
      break;

    case 'hoard':
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: 0.1 });
      effects.push({ type: 'reputation', factionId: action.factionId, delta: -3 });
      if (action.targetDistrictId) {
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'commerce', delta: -3 });
      }
      narratorHint = `The ${action.factionId} have gone quiet — consolidating`;
      break;

    case 'declare-claim':
      if (action.targetDistrictId) {
        effects.push({
          type: 'district-metric',
          districtId: action.targetDistrictId,
          metric: 'surveillance',
          delta: 20,
        });
      }
      effects.push({ type: 'alert', factionId: action.factionId, delta: 20 });
      effects.push({
        type: 'pressure',
        kind: 'faction-summons',
        sourceFactionId: action.factionId,
        description: `${action.factionId} has declared authority over ${action.targetDistrictId ?? 'a district'}`,
        urgency: 0.5,
      });
      narratorHint = `The ${action.factionId} have made a bold claim over ${action.targetDistrictId ?? 'new territory'}`;
      break;

    case 'blockade':
      if (action.targetDistrictId) {
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'commerce', delta: -8 });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'food', delta: -10, cause: 'blockade' });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'luxuries', delta: -8, cause: 'blockade' });
      }
      effects.push({ type: 'alert', factionId: action.factionId, delta: 10 });
      narratorHint = `Trade to ${action.targetDistrictId ?? 'the district'} has been choked by the ${action.factionId}`;
      break;

    case 'raid-supply':
      if (action.targetDistrictId) {
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'stability', delta: -5 });
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'commerce', delta: -5 });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'food', delta: -8, cause: 'raid' });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'medicine', delta: -5, cause: 'raid' });
      }
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: 0.03 });
      narratorHint = `${action.factionId} raiders hit supply stores in ${action.targetDistrictId ?? 'the district'}`;
      break;

    case 'open-trade':
      if (action.targetDistrictId) {
        effects.push({ type: 'district-metric', districtId: action.targetDistrictId, metric: 'commerce', delta: 5 });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'food', delta: 5, cause: 'trade' });
        effects.push({ type: 'economy-shift', districtId: action.targetDistrictId, category: 'components', delta: 5, cause: 'trade' });
      }
      effects.push({ type: 'cohesion', factionId: action.factionId, delta: 0.05 });
      narratorHint = `The ${action.factionId} have opened trade channels in ${action.targetDistrictId ?? 'the district'}`;
      break;

    default: {
      // Exhaustiveness gate: a new FactionActionVerb without an effects arm
      // fails the build here. At runtime an unknown verb (untyped caller /
      // deserialized action) is surfaced as a structured warning instead of a
      // silent zero-effect resolution.
      const unknownVerb: never = action.verb;
      warning = `unknown FactionActionVerb '${String(unknownVerb)}' — action resolved with no effects. `
        + `Add a case to resolveFactionAction (faction-agency.ts) for this verb.`;
      narratorHint = `The ${action.factionId} attempt something, but nothing comes of it`;
      break;
    }
  }

  return {
    action,
    effects,
    narratorHint,
    ...(warning !== undefined ? { warning } : {}),
  };
}

// --- Convenience Wrapper ---

/**
 * Run one full faction agency tick.
 * Builds profiles → evaluates actions → resolves effects.
 * Returns results for the product layer to apply.
 */
export function runFactionAgencyTick(
  world: WorldState,
  playerReputations: { factionId: string; value: number }[],
  activePressures: WorldPressure[],
  currentTick: number,
  districtEconomies?: Map<string, DistrictEconomy>,
): FactionActionResult[] {
  const factionIds = Object.keys(world.factions);
  if (factionIds.length === 0) return [];

  // Build profiles
  const profiles: FactionProfile[] = [];
  for (const factionId of factionIds) {
    const rep = playerReputations.find((r) => r.factionId === factionId)?.value ?? 0;
    const profile = buildFactionProfile(factionId, world, rep, activePressures, districtEconomies);
    profiles.push(profile);
  }

  // Evaluate which factions act this turn
  const actions = evaluateFactionActions(profiles, currentTick);

  // Resolve each action
  return actions.map((action) => resolveFactionAction(action));
}

// --- Formatting ---

const DIVIDER = '─'.repeat(60);

/** Format faction profiles + last actions for director /factions view. */
export function formatFactionProfilesForDirector(
  profiles: FactionProfile[],
  lastActions: FactionActionResult[],
  opts?: { ascii?: boolean },
): string {
  if (profiles.length === 0) return '  No factions found.';

  const divider = opts?.ascii ? '-'.repeat(60) : DIVIDER;
  const dash = opts?.ascii ? '--' : '—';
  const arrow = opts?.ascii ? '->' : '→';

  const lines: string[] = [];
  lines.push('');
  lines.push(divider);
  lines.push(`  FACTION AGENCY ${dash} ${profiles.length} faction${profiles.length > 1 ? 's' : ''}`);
  lines.push(divider);

  for (const profile of profiles) {
    lines.push('');
    lines.push(`  ${profile.factionId}`);
    lines.push(`    Members: ${profile.memberCount} | Risk tolerance: ${(profile.riskTolerance * 100).toFixed(0)}%`);
    if (profile.controlledDistricts.length > 0) {
      lines.push(`    Controls: ${profile.controlledDistricts.join(', ')}`);
    }
    if (profile.enemyFactions.length > 0) {
      lines.push(`    Rivals: ${profile.enemyFactions.join(', ')}`);
    }

    if (profile.goals.length > 0) {
      lines.push('    Goals:');
      for (const goal of profile.goals) {
        const pct = (goal.priority * 100).toFixed(0);
        const target = goal.targetDistrictId ? ` ${arrow} ${goal.targetDistrictId}` : '';
        lines.push(`      [${pct}%] ${goal.label} (${goal.verb}${target})`);
      }
    } else {
      lines.push(`    Goals: (none ${dash} faction is idle)`);
    }

    // Show last action if any
    const lastAction = lastActions.find((a) => a.action.factionId === profile.factionId);
    if (lastAction) {
      lines.push(`    Last action: ${lastAction.action.description}`);
    }
  }

  lines.push('');
  lines.push(divider);
  lines.push('');

  return lines.join('\n');
}

/** Format faction action results for narrator prompt injection (max 2, ~15 tokens each). */
export function formatFactionAgencyForNarrator(
  results: FactionActionResult[],
): string[] {
  return results.slice(0, 2).map((r) => r.narratorHint);
}

// ---------------------------------------------------------------------------
// Module identity + persistence (the write-wire, F-b57cee05).
//
// faction-agency.ts was fully authored and unit-tested with ZERO production
// callers (runFactionAgencyTick had no caller anywhere in the engine — the
// npc-agency sibling that v3.0 never wired). createFactionAgency() registers
// ONLY the module id/version — deliberately NOT a persistence namespace
// default. SEED-0 IDENTITY: a world with no factions must never see
// world.modules['faction-agency'] come into being at all. world-tick.ts's
// per-round step is the only production writer, and it gates the write
// itself on Object.keys(world.factions).length > 0.
// ---------------------------------------------------------------------------

/**
 * faction-agency's EngineModule identity. No verb: faction effects are a
 * direct-to-ledger FactionEffect union applied by world-tick.ts's per-round
 * step, never routed through submitAction. No namespace default either —
 * SEED-0 identity requires the namespace to stay genuinely absent until
 * there is a faction roster to persist.
 */
export function createFactionAgency(): EngineModule {
  return {
    id: 'faction-agency',
    version: '1.0.0',
    register(_ctx) {
      // Intentionally empty — see the file-level comment above.
    },
  };
}

type FactionAgencyNamespace = {
  profiles?: unknown;
  lastActions?: unknown;
  memberCounts?: unknown;
};

function peekFactionAgencyNamespace(world: WorldState): FactionAgencyNamespace | undefined {
  const ns = world.modules['faction-agency'];
  return ns && typeof ns === 'object' && !Array.isArray(ns) ? (ns as FactionAgencyNamespace) : undefined;
}

/** Non-attaching read of this round's persisted faction profiles. [] when absent. */
export function getPersistedFactionProfiles(world: WorldState): FactionProfile[] {
  const value = peekFactionAgencyNamespace(world)?.profiles;
  return Array.isArray(value)
    ? value.filter((v): v is FactionProfile => typeof v === 'object' && v !== null)
    : [];
}

/** Non-attaching read of the last resolved action per faction. [] when absent. */
export function getPersistedFactionLastActions(world: WorldState): FactionActionResult[] {
  const value = peekFactionAgencyNamespace(world)?.lastActions;
  return Array.isArray(value)
    ? value.filter((v): v is FactionActionResult => typeof v === 'object' && v !== null)
    : [];
}

/**
 * Recruited/lost member overlay, keyed by factionId. buildFactionProfile
 * derives memberCount from living entities; this overlay is the store the
 * 'member-count' FactionEffect had nowhere to land. 0 when absent.
 */
export function getPersistedFactionMemberCounts(world: WorldState): Record<string, number> {
  const raw = peekFactionAgencyNamespace(world)?.memberCounts;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[id] = value;
  }
  return out;
}

/**
 * Persist this round's faction agency state. The ONLY writer (world-tick.ts's
 * per-round step) gates this call on "at least one faction exists this
 * round" — SEED-0 identity depends on this function never being invoked for
 * a world with none.
 */
export function setPersistedFactionState(
  world: WorldState,
  profiles: FactionProfile[],
  lastActions: FactionActionResult[],
  memberCounts: Record<string, number>,
): void {
  world.modules['faction-agency'] = {
    profiles,
    lastActions,
    memberCounts,
  };
}
