// pressure-lifecycle.ts — shared world-tick pressure ledger & resolution helpers.
//
// Pillar 4 (F-aa1ec3d6): extracted from world-tick.ts so player-leverage.ts and
// opportunity-resolution.ts can read/write pressures, milestones, and resolve
// player pressures without importing world-tick.ts (severing the 4-way SCC).

import type { ActionIntent, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import {
  WORLD_TICK_NAMESPACE,
  CHAIN_TURNS_REMAINING,
  RESOLVED_PRESSURES_KEPT,
  NPC_RUMOR_CONFIDENCE,
  CHAINED_OPPORTUNITY_URGENCY,
} from './state-keys.js';
import { makePressure, type WorldPressure } from './pressure-system.js';
import { computeFallout, type PressureFallout } from './pressure-resolution.js';
import { getDistrictForZone, modifyDistrictMetric, type DistrictMetrics } from './district-core.js';
import { getDistrictEconomy, setDistrictEconomy, applyEconomyShift, type SupplyCategory } from './economy-core.js';
import { grantTitleToEntity } from './player-titles.js';
import {
  spawnNpcOriginatedRumor,
  propagateRumor,
  getPlayerRumorState,
  setPlayerRumorState,
} from './player-rumor.js';
import {
  getPersistedOpportunities,
  setPersistedOpportunities,
  makeOpportunity,
  deadlineFor,
  MAX_ACTIVE_OPPORTUNITIES,
} from './opportunity-core.js';
import {
  getPartyState,
  setPartyState,
  getCompanion,
  adjustCompanionMorale,
  removeCompanion,
  removeCompanionTags,
  refreshCompanionAbilityStatus,
  syncCompanionCustomFields,
} from './companion-core.js';
import { evaluateCompanionReactions } from './companion-reactions.js';
import { makeEvent } from './make-event.js';
import { latestCompactedEventId } from './event-cursor.js';
import type { DistrictMood } from './district-mood.js';

export type WorldTickState = {
  pressures: WorldPressure[];
  lastHeat: number;
  quietRounds: number;
  lastEventIndex: number;
  milestones: Array<{ label: string; tags: string[] }>;
  resolvedPressures?: PressureFallout[];
  lastOpportunitySpawnTick?: number;
  districtTones?: Record<string, DistrictMood['tone']>;
  leverageMilestoneCursor?: number;
  lastXp?: number;
  lastReputation?: Record<string, number>;
  leveragePressureResolutionTick?: number;
  lastCompactedEventId?: string;
};

export type PlayerPressureResolution = {
  pressure: WorldPressure;
  fallout: PressureFallout;
  chains: WorldPressure[];
  companionEvents: ResolvedEvent[];
};

export type FactionPressureResolution = {
  pressure: WorldPressure;
  fallout: PressureFallout;
  chains: WorldPressure[];
};

/**
 * In-flight working pressure array lent by `tickWorld` for the duration of a
 * round, per world instance.
 */
export const runningPressures = new WeakMap<WorldState, WorldPressure[]>();

export function freshWorldTickState(world: WorldState): WorldTickState {
  const latestCompaction = latestCompactedEventId(world.eventLog);
  return {
    pressures: [],
    lastHeat: 0,
    quietRounds: 0,
    lastEventIndex: world.eventLog.length,
    milestones: [],
    resolvedPressures: [],
    districtTones: {},
    ...(latestCompaction ? { lastCompactedEventId: latestCompaction } : {}),
  };
}

export function getWorldTickState(world: WorldState): WorldTickState {
  const existing = world.modules[WORLD_TICK_NAMESPACE] as WorldTickState | undefined;
  if (existing) return existing;
  const fresh = freshWorldTickState(world);
  world.modules[WORLD_TICK_NAMESPACE] = fresh;
  return fresh;
}

function objectArray<T>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is T => typeof v === 'object' && v !== null);
}

function peekWorldTickState(world: WorldState): WorldTickState | undefined {
  const ns = world.modules[WORLD_TICK_NAMESPACE];
  return typeof ns === 'object' && ns !== null && !Array.isArray(ns)
    ? (ns as WorldTickState)
    : undefined;
}

export function hasWorldTickState(world: WorldState): boolean {
  return peekWorldTickState(world) !== undefined;
}

export function getActivePressures(world: WorldState): WorldPressure[] {
  return objectArray<WorldPressure>(peekWorldTickState(world)?.pressures);
}

export function getResolvedPressures(world: WorldState): PressureFallout[] {
  return objectArray<PressureFallout>(peekWorldTickState(world)?.resolvedPressures);
}

export function getWorldMilestones(world: WorldState): Array<{ label: string; tags: string[] }> {
  return objectArray<{ label: string; tags: string[] }>(peekWorldTickState(world)?.milestones);
}

export function recordMilestone(world: WorldState, label: string, tags: string[]): void {
  getWorldTickState(world).milestones.push({ label, tags });
}

export function pushActivePressure(world: WorldState, pressure: WorldPressure): boolean {
  const persisted = getWorldTickState(world);
  const working = runningPressures.get(world);
  const target = working ?? persisted.pressures;
  if (target.some((p) => p.kind === pressure.kind)) return false;
  target.push(pressure);
  if (working && persisted.pressures !== working) {
    if (!persisted.pressures.some((p) => p.kind === pressure.kind)) persisted.pressures.push(pressure);
  }
  return true;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function addGlobal(world: WorldState, key: string, delta: number): void {
  world.globals[key] = num(world.globals[key]) + delta;
}

const DISTRICT_LIVE_METRICS = new Set<keyof DistrictMetrics>([
  'alertPressure', 'rumorDensity', 'intruderLikelihood', 'surveillance',
  'stability', 'commerce', 'morale',
]);

export function applyDistrictMetricEffect(
  world: WorldState,
  districtId: string,
  metric: string,
  delta: number,
): void {
  if (metric === 'stability' || metric === 'safety') {
    addGlobal(world, `district_${districtId}_safety`, delta);
    return;
  }
  if (DISTRICT_LIVE_METRICS.has(metric as keyof DistrictMetrics)) {
    modifyDistrictMetric(world, districtId, metric as keyof DistrictMetrics, delta);
  }
}

function getPlayerDistrictId(world: WorldState): string | undefined {
  const player = world.entities[world.playerId];
  const zoneId = player?.zoneId ?? world.locationId;
  return zoneId ? getDistrictForZone(world, zoneId) : undefined;
}

function pressureSourceFaction(world: WorldState, pressureId: string): string | undefined {
  return getActivePressures(world).find((p) => p.id === pressureId)?.sourceFactionId;
}

export function applyFallout(
  world: WorldState,
  _state: WorldTickState,
  fallout: PressureFallout,
  currentTick: number,
): WorldPressure[] {
  const chains: WorldPressure[] = [];
  for (const effect of fallout.effects) {
    switch (effect.type) {
      case 'reputation':
        addGlobal(world, `reputation_${effect.factionId}`, effect.delta);
        break;
      case 'alert':
        addGlobal(world, `faction_alert_${effect.factionId}`, effect.delta);
        break;
      case 'district':
        applyDistrictMetricEffect(world, effect.districtId, effect.metric, effect.delta);
        break;
      case 'milestone-tag':
        recordMilestone(world, `pressure:${fallout.resolution.pressureKind}`, [effect.tag]);
        break;
      case 'title-trigger': {
        const player = world.entities[world.playerId];
        if (player) grantTitleToEntity(player, effect.tag, currentTick);
        break;
      }
      case 'spawn-pressure': {
        const chain = makePressure(
          {
            kind: effect.kind,
            sourceFactionId: effect.sourceFactionId,
            description: effect.description,
            triggeredBy: `chain:${fallout.resolution.pressureId}`,
            urgency: effect.urgency,
            visibility: 'rumored',
            turnsRemaining: CHAIN_TURNS_REMAINING,
            potentialOutcomes: [],
            tags: effect.tags,
            currentTick,
          },
          world,
        );
        chain.chainedFrom = fallout.resolution.pressureId;
        chains.push(chain);
        break;
      }
      case 'economy-shift': {
        const economy = getDistrictEconomy(world, effect.districtId);
        if (economy) {
          setDistrictEconomy(world, effect.districtId, applyEconomyShift(economy, {
            districtId: effect.districtId,
            category: effect.category as SupplyCategory,
            delta: effect.delta,
            cause: effect.cause,
          }));
        }
        break;
      }
      case 'rumor': {
        const origin = effect.spreadTo[0] ?? pressureSourceFaction(world, fallout.resolution.pressureId);
        if (!origin) break;
        const rumorState = getPlayerRumorState(world);
        let rumor = spawnNpcOriginatedRumor(
          effect.claim,
          effect.valence,
          effect.valence === 'fearsome' ? 'npc-accusation' : 'npc-gossip',
          origin,
          effect.spreadTo[0] ?? origin,
          undefined,
          currentTick,
          NPC_RUMOR_CONFIDENCE,
          world,
        );
        for (const extra of effect.spreadTo.slice(1)) rumor = propagateRumor(rumor, extra);
        setPlayerRumorState(world, { rumors: [...rumorState.rumors, rumor] });
        break;
      }
      case 'spawn-opportunity': {
        const opportunities = getPersistedOpportunities(world);
        const live = opportunities.filter((o) => o.status === 'available' || o.status === 'accepted');
        if (live.length >= MAX_ACTIVE_OPPORTUNITIES) break;
        const source = effect.sourceNpcId ?? effect.sourceFactionId ?? 'none';
        if (live.some((o) => `${o.kind}:${o.sourceNpcId ?? o.sourceFactionId ?? 'none'}` === `${effect.kind}:${source}`)) break;
        setPersistedOpportunities(world, [
          ...opportunities,
          makeOpportunity({
            kind: effect.kind,
            sourceNpcId: effect.sourceNpcId,
            sourceFactionId: effect.sourceFactionId,
            title: effect.description,
            description: effect.description,
            objectiveDescription: 'Follow the thread this opened.',
            urgency: CHAINED_OPPORTUNITY_URGENCY,
            turnsRemaining: deadlineFor(effect.kind),
            visibility: 'offered',
            rewards: [],
            risks: [],
            genre: '',
            currentTick,
            tags: ['chained', `from:pressure:${fallout.resolution.pressureKind}`],
          }),
        ]);
        break;
      }
      default:
        break;
    }
  }
  return chains;
}

function dispatchPressureResolvedWell(
  world: WorldState,
  currentTick: number,
  action?: ActionIntent,
): ResolvedEvent[] {
  let party = getPartyState(world);
  if (party.companions.length === 0) return [];

  const events: ResolvedEvent[] = [];
  let changed = false;
  const reactions = evaluateCompanionReactions(party.companions, 'pressure-resolved-well', { tick: currentTick });
  for (const reaction of reactions) {
    const companion = getCompanion(party, reaction.npcId);
    if (!companion) continue;

    party = adjustCompanionMorale(party, reaction.npcId, reaction.moraleDelta);
    changed = true;
    const newMorale = getCompanion(party, reaction.npcId)?.morale ?? 0;
    const entityForSync = world.entities[reaction.npcId];
    if (entityForSync) syncCompanionCustomFields(entityForSync, companion.role, newMorale);

    if (action) {
      events.push(makeEvent(action, 'companion.reaction', {
        npcId: reaction.npcId,
        trigger: reaction.trigger,
        moraleDelta: reaction.moraleDelta,
        morale: newMorale,
        narratorHint: reaction.narratorHint,
      }, {
        targetIds: [reaction.npcId],
        presentation: { channels: ['narrator'], priority: 'low' },
      }));
    }

    if (reaction.departure) {
      const removal = removeCompanion(party, reaction.npcId);
      party = removal.party;
      const entity = world.entities[reaction.npcId];
      if (entity) removeCompanionTags(entity, companion.role);
      if (action) {
        events.push(makeEvent(action, 'companion.departed', {
          npcId: reaction.npcId,
          npcName: entity?.name ?? reaction.npcId,
          role: companion.role,
          reason: reaction.departureReason ?? 'left the party',
        }, {
          targetIds: [reaction.npcId],
          presentation: { channels: ['objective', 'narrator'], priority: 'high' },
        }));
      }
    }
  }

  if (!changed) return events;
  setPartyState(world, party);

  const player = world.entities[world.playerId];
  if (player) {
    const statusEvent = refreshCompanionAbilityStatus(world, party, player, currentTick);
    if (statusEvent && action) events.push(statusEvent);
  }

  return events;
}

export function resolvePressureByPlayer(
  world: WorldState,
  pressureId: string,
  currentTick: number,
  genre: string,
  action?: ActionIntent,
): PlayerPressureResolution | undefined {
  const state = getWorldTickState(world);
  const working = runningPressures.get(world);
  const list = working ?? state.pressures;
  const idx = list.findIndex((p) => p.id === pressureId);
  if (idx < 0) return undefined;
  const [pressure] = list.splice(idx, 1);
  if (!pressure) return undefined;
  if (working && state.pressures !== working) {
    const persistedIdx = state.pressures.findIndex((p) => p.id === pressureId);
    if (persistedIdx >= 0) state.pressures.splice(persistedIdx, 1);
  }

  const fallout = computeFallout(pressure, 'resolved-by-player', genre, {
    resolvedBy: 'player',
    currentTick,
    playerDistrictId: getPlayerDistrictId(world),
    resolutionVisibility: pressure.visibility,
  });
  const chains = applyFallout(world, state, fallout, currentTick);
  for (const chain of chains) {
    pushActivePressure(world, chain);
  }
  const ledger = (state.resolvedPressures ??= []);
  ledger.push(fallout);
  if (ledger.length > RESOLVED_PRESSURES_KEPT) {
    ledger.splice(0, ledger.length - RESOLVED_PRESSURES_KEPT);
  }
  const companionEvents = dispatchPressureResolvedWell(world, currentTick, action);
  return { pressure, fallout, chains, companionEvents };
}

export function resolvePressureByFaction(
  world: WorldState,
  pressureId: string,
  factionId: string,
  currentTick: number,
  genre: string,
): FactionPressureResolution | undefined {
  const state = getWorldTickState(world);
  const working = runningPressures.get(world);
  const list = working ?? state.pressures;
  const idx = list.findIndex((p) => p.id === pressureId);
  if (idx < 0) return undefined;
  const [pressure] = list.splice(idx, 1);
  if (!pressure) return undefined;
  if (working && state.pressures !== working) {
    const persistedIdx = state.pressures.findIndex((p) => p.id === pressureId);
    if (persistedIdx >= 0) state.pressures.splice(persistedIdx, 1);
  }

  const fallout = computeFallout(pressure, 'resolved-by-faction', genre, {
    resolvedBy: factionId,
    currentTick,
    playerDistrictId: getPlayerDistrictId(world),
    resolutionVisibility: pressure.visibility,
  });
  const chains = applyFallout(world, state, fallout, currentTick);
  for (const chain of chains) {
    pushActivePressure(world, chain);
  }
  const ledger = (state.resolvedPressures ??= []);
  ledger.push(fallout);
  if (ledger.length > RESOLVED_PRESSURES_KEPT) {
    ledger.splice(0, ledger.length - RESOLVED_PRESSURES_KEPT);
  }
  return { pressure, fallout, chains };
}
