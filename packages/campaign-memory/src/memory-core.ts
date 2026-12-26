// memory-core — the live write side of campaign-memory (F-6594b19b).
//
// NpcMemoryBank, applyRelationshipEffect, and CampaignJournal shipped as a
// complete, tested library with ZERO production callers: the CLI rebuilds a
// throwaway journal from the event log at endgame (witnesses always []), and
// remember() / applyRelationshipEffect appear only in this package's tests.
// This module is the missing EngineModule — same inject-and-persist pattern
// as createItemChronicleCore.
//
// OPT-IN. Subscribe to combat/kill/gift/rescue/betrayal plus the live engine
// events that already exist (item.acquired/item.lost, companion join/leave,
// opportunity.*, death on combat.entity.defeated), journal.record with zone
// occupants as witnesses, bank.remember + applyRelationshipEffect per
// witness/target, copy attitude onto EntityState.relations, persist via
// registerNamespace so Engine.serialize round-trips it.
//
// Distinct from still-open F-c1949ae0 (consolidate overwrites MemoryFragment.tick)
// — this file never calls consolidate.

import type { EngineModule, EntityState, ResolvedEvent, ScalarValue, WorldState } from '@ai-rpg-engine/core';
import type { CampaignMemoryConfig, NpcMemoryState, RecordCategory, SerializedJournal } from './types.js';
import { CAMPAIGN_MEMORY_VERSION } from './types.js';
import { CampaignJournal } from './journal.js';
import { NpcMemoryBank } from './memory-bank.js';
import { applyRelationshipEffect } from './relationship-effects.js';

/** Persisted module-state namespace key (world.modules[CAMPAIGN_MEMORY_STATE_KEY]). */
export const CAMPAIGN_MEMORY_STATE_KEY = 'campaign-memory';

export type CampaignMemoryCorruptionEntry = {
  module: typeof CAMPAIGN_MEMORY_STATE_KEY;
  slice: 'journal' | 'bank';
  entityId?: string;
  error: string;
  tick: number;
  quarantined: unknown;
};

export type CampaignMemoryCorruptionHook = (entry: CampaignMemoryCorruptionEntry) => void;

export type CampaignMemoryModuleState = {
  journal: SerializedJournal;
  banks: Record<string, NpcMemoryState>;
  /**
   * Unparseable persisted slices preserved instead of silently overwritten on
   * write (F-33ae9122). Omitted on healthy worlds.
   */
  quarantined?: CampaignMemoryCorruptionEntry[];
};

export type CampaignMemoryCoreConfig = {
  /** Optional decay/cap config forwarded to each NpcMemoryBank. */
  memory?: CampaignMemoryConfig;
  /**
   * Optional diagnostic hook invoked when persisted journal or NPC memory bank
   * state fails deserialization and is quarantined rather than silently wiped
   * (F-33ae9122).
   */
  onCorruption?: CampaignMemoryCorruptionHook;
};

/**
 * Live engine events → RecordCategory. combat.entity.defeated journals both
 * kill (killer's deed) and death (victim's fate for buildFinaleOutline).
 * item.acquired with a fromEntityId is a give (inventory-core), which must
 * move gift-trust; a bare pickup is item-acquired.
 * world.zone.entered → discovery and progression.node.unlocked → action so
 * first-visits and tree unlocks reach the live journal (F-0df0c914).
 * item.recognized → item-recognized (F-4b375c5d) — wearer is the actor,
 * zone occupants stay witnesses. Chronicle-core's equip-only recognition
 * ceiling (F-611c93c9) is untouched.
 * leverage.resolved maps only temporary-alliance / broker-truce /
 * recruit-ally → alliance (F-385c6d86); other verbs do not invent theft
 * or insult producers.
 * item.crafted/item.modified/item.repaired/item.salvaged → item-transformed
 * (F-908f2341) — the crafter is the actor, witnesses only, no NPC target
 * (matches item-recognized's shape).
 * combat.companion.intercepted → companion-saved-player (F-3c4931ec) — the
 * INTERCEPTOR is the actor, not the attacker who dealt the blow (event.actorId
 * is the attacker, per make-event.ts); resolveActorTarget reads payload's
 * interceptorId explicitly.
 * combat.encounter.cleared → combat (F-32948b79/F-6a2e9f14, modules' new
 * victory event, wave-2 addendum) — RecordCategory has no exact
 * 'victory'/'encounter-cleared' value today; folded into the existing
 * (previously orphan — no prior producer) 'combat' bucket rather than adding
 * one, because a new RecordCategory value is a required key in
 * relationship-effects.ts's DEFAULT_RELATIONSHIP_EFFECTS (a TOTAL
 * Record<RecordCategory, ...> map — a missing key fails to compile) and
 * would also need a types.ts VALID_CATEGORIES entry, while 'combat' already
 * satisfies both with zero changes — smallest type blast radius. No
 * targetId (the finalOpponent is already the 'kill'/'death' target from its
 * own combat.entity.defeated; this event is additive, not a second target
 * relationship). data.participants carries the event's own
 * payload.participants (survivors + finalOpponent) verbatim, truthy-gated —
 * this module reads it, it never re-derives clearance itself.
 * F-860c77bb: categoriesFor returns [] when payload.outcome === 'retreat'
 * (same event name, not a second RecordCategory). Missing/unknown outcome
 * still maps to 'combat' for legacy hosts. data.outcome is stamped when
 * present, truthy-gated.
 * F-21739f16: companion-joined / alliance rows stamp CompanionState.originFaction
 * (home guild id captured at recruit). Prefer payload.originFaction, else
 * duck-type world.modules['companion-core'].companions; NEVER read
 * entity.faction (post-recruit that is the party id). Alliance rows whose
 * targetFactionId matches an active companion's originFaction also stamp
 * data.factionRouteNpcId. No new RecordCategory.
 *
 * F-c1949ae0 (consolidate) is still not called from this file.
 */
const EVENT_CATEGORY: Record<string, RecordCategory | readonly RecordCategory[]> = {
  'combat.entity.defeated': ['kill', 'death'],
  'combat.encounter.cleared': 'combat',
  'campaign.kill': 'kill',
  'campaign.gift': 'gift',
  'item.gifted': 'gift',
  'social.gift': 'gift',
  'item.acquired': 'item-acquired',
  'item.lost': 'item-lost',
  'item.recognized': 'item-recognized',
  'item.crafted': 'item-transformed',
  'item.modified': 'item-transformed',
  'item.repaired': 'item-transformed',
  'item.salvaged': 'item-transformed',
  'campaign.rescue': 'rescue',
  'social.rescue': 'rescue',
  'campaign.betrayal': 'betrayal',
  'social.betrayal': 'betrayal',
  'companion.recruited': 'companion-joined',
  'companion.joined': 'companion-joined',
  'companion.departed': 'companion-departed',
  'combat.companion.intercepted': 'companion-saved-player',
  'opportunity.accepted': 'opportunity-accepted',
  'opportunity.completed': 'opportunity-completed',
  'opportunity.abandoned': 'opportunity-abandoned',
  'opportunity.expired': 'opportunity-failed',
  'opportunity.failed': 'opportunity-failed',
  'world.zone.entered': 'discovery',
  'progression.node.unlocked': 'action',
  'leverage.resolved': 'alliance',
};

/** Diplomacy / social verbs that are a live alliance, not a generic resolve. */
const ALLIANCE_SUBACTIONS = new Set(['temporary-alliance', 'broker-truce', 'recruit-ally']);

function categoriesFor(event: ResolvedEvent): RecordCategory[] {
  if (event.type === 'item.acquired') {
    const fromId = event.payload?.fromEntityId;
    return [typeof fromId === 'string' && fromId.length > 0 ? 'gift' : 'item-acquired'];
  }
  if (event.type === 'leverage.resolved') {
    const sub = event.payload?.subAction;
    return typeof sub === 'string' && ALLIANCE_SUBACTIONS.has(sub) ? ['alliance'] : [];
  }
  // F-860c77bb: a flee-clear uses the same event name. Skip the victory
  // journal (and witness fear) rather than inventing a 'retreat' category.
  if (event.type === 'combat.encounter.cleared') {
    if (stringPayload(event.payload ?? {}, 'outcome') === 'retreat') return [];
    return ['combat'];
  }
  const mapped = Object.hasOwn(EVENT_CATEGORY, event.type) ? EVENT_CATEGORY[event.type] : undefined;
  if (!mapped) return [];
  return typeof mapped === 'string' ? [mapped] : [...mapped];
}

const EMPTY_JOURNAL: SerializedJournal = { version: CAMPAIGN_MEMORY_VERSION, records: [] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getEntity(world: WorldState, entityId: string | undefined): EntityState | undefined {
  if (!entityId) return undefined;
  return Object.hasOwn(world.entities, entityId) ? world.entities[entityId] : undefined;
}

function cloneForQuarantine(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return String(value);
    }
  }
}

function reportCorruption(
  config: CampaignMemoryCoreConfig,
  quarantined: CampaignMemoryCorruptionEntry[],
  entry: CampaignMemoryCorruptionEntry,
): void {
  quarantined.push(entry);
  if (config.onCorruption) {
    try {
      config.onCorruption(cloneForQuarantine(entry) as CampaignMemoryCorruptionEntry);
    } catch {
      // A faulty diagnostic hook must not abort event recording.
    }
    return;
  }
  const target = entry.entityId ? `bank[${entry.entityId}]` : entry.slice;
  console.warn(
    `[${entry.module}] quarantined corrupt persisted ${target} at tick ${entry.tick}: ${entry.error}`,
  );
}

function peekState(world: WorldState): CampaignMemoryModuleState | undefined {
  const ns = Object.hasOwn(world.modules, CAMPAIGN_MEMORY_STATE_KEY)
    ? world.modules[CAMPAIGN_MEMORY_STATE_KEY]
    : undefined;
  if (!isPlainObject(ns)) return undefined;
  return ns as CampaignMemoryModuleState;
}

type LoadedModuleState = {
  rawJournal: unknown;
  hasRawJournal: boolean;
  banks: Record<string, NpcMemoryState>;
  quarantined: CampaignMemoryCorruptionEntry[];
};

function readStateForWrite(
  world: WorldState,
  tick: number,
  config: CampaignMemoryCoreConfig,
): LoadedModuleState {
  const hasNs = Object.hasOwn(world.modules, CAMPAIGN_MEMORY_STATE_KEY);
  const rawNs = hasNs ? world.modules[CAMPAIGN_MEMORY_STATE_KEY] : undefined;
  if (rawNs === undefined) {
    return {
      rawJournal: { ...EMPTY_JOURNAL, records: [] },
      hasRawJournal: false,
      banks: {},
      quarantined: [],
    };
  }
  if (!isPlainObject(rawNs)) {
    const quarantined: CampaignMemoryCorruptionEntry[] = [];
    reportCorruption(config, quarantined, {
      module: CAMPAIGN_MEMORY_STATE_KEY,
      slice: 'journal',
      error: `namespace '${CAMPAIGN_MEMORY_STATE_KEY}' must be a plain object (got ${Array.isArray(rawNs) ? 'array' : rawNs === null ? 'null' : typeof rawNs})`,
      tick,
      quarantined: cloneForQuarantine(rawNs),
    });
    return {
      rawJournal: { ...EMPTY_JOURNAL, records: [] },
      hasRawJournal: false,
      banks: {},
      quarantined,
    };
  }

  const existing = rawNs as Record<string, unknown>;
  const quarantined: CampaignMemoryCorruptionEntry[] = Array.isArray(existing.quarantined)
    ? [...(existing.quarantined as CampaignMemoryCorruptionEntry[])]
    : [];

  const hasRawJournal = Object.hasOwn(existing, 'journal') && existing.journal !== undefined;
  const rawJournal = hasRawJournal ? existing.journal : { ...EMPTY_JOURNAL, records: [] };

  let banks: Record<string, NpcMemoryState>;
  if (!Object.hasOwn(existing, 'banks') || existing.banks === undefined) {
    banks = {};
  } else if (isPlainObject(existing.banks)) {
    banks = existing.banks as Record<string, NpcMemoryState>;
  } else {
    reportCorruption(config, quarantined, {
      module: CAMPAIGN_MEMORY_STATE_KEY,
      slice: 'bank',
      error: `persisted banks map must be a plain object (got ${Array.isArray(existing.banks) ? 'array' : existing.banks === null ? 'null' : typeof existing.banks})`,
      tick,
      quarantined: cloneForQuarantine(existing.banks),
    });
    banks = {};
  }

  return { rawJournal, hasRawJournal, banks, quarantined };
}

function writeState(world: WorldState, state: CampaignMemoryModuleState): void {
  world.modules[CAMPAIGN_MEMORY_STATE_KEY] = state;
}

/** Live journal restored from the namespace. Snapshot — mutating it does not write back. */
export function getCampaignJournal(world: WorldState): CampaignJournal {
  const state = peekState(world);
  if (!state?.journal) return new CampaignJournal();
  return CampaignJournal.deserialize(state.journal);
}

/** One NPC's memory bank, or undefined when they have never remembered anything. */
export function getNpcMemory(world: WorldState, entityId: string): NpcMemoryBank | undefined {
  const banks = peekState(world)?.banks;
  if (!isPlainObject(banks) || !Object.hasOwn(banks, entityId)) return undefined;
  const raw = banks[entityId];
  if (!raw) return undefined;
  return NpcMemoryBank.deserialize(raw);
}

/** Quarantined corrupt slices preserved instead of overwritten on write (F-33ae9122). Snapshot. */
export function getQuarantinedMemory(world: WorldState): CampaignMemoryCorruptionEntry[] {
  const quarantined = peekState(world)?.quarantined;
  if (!Array.isArray(quarantined)) return [];
  return cloneForQuarantine(quarantined) as CampaignMemoryCorruptionEntry[];
}

function loadJournal(
  loaded: LoadedModuleState,
  tick: number,
  config: CampaignMemoryCoreConfig,
): CampaignJournal {
  if (!loaded.hasRawJournal) return new CampaignJournal();
  try {
    return CampaignJournal.deserialize(loaded.rawJournal as SerializedJournal);
  } catch (err) {
    reportCorruption(config, loaded.quarantined, {
      module: CAMPAIGN_MEMORY_STATE_KEY,
      slice: 'journal',
      error: err instanceof Error ? err.message : String(err),
      tick,
      quarantined: cloneForQuarantine(loaded.rawJournal),
    });
    return new CampaignJournal();
  }
}

function loadBank(
  loaded: LoadedModuleState,
  entityId: string,
  tick: number,
  config: CampaignMemoryCoreConfig,
): NpcMemoryBank {
  const raw = Object.hasOwn(loaded.banks, entityId) ? loaded.banks[entityId] : undefined;
  if (raw === undefined) return new NpcMemoryBank(entityId, config.memory);
  try {
    return NpcMemoryBank.deserialize(raw, config.memory);
  } catch (err) {
    reportCorruption(config, loaded.quarantined, {
      module: CAMPAIGN_MEMORY_STATE_KEY,
      slice: 'bank',
      entityId,
      error: err instanceof Error ? err.message : String(err),
      tick,
      quarantined: cloneForQuarantine(raw),
    });
    return new NpcMemoryBank(entityId, config.memory);
  }
}

function stringPayload(payload: Record<string, unknown>, key: string): string | undefined {
  const value = Object.hasOwn(payload, key) ? payload[key] : undefined;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Duck-type world.modules['companion-core'] (flat PartyState). Campaign-memory
 * stays modules-import-free; CompanionState.originFaction is a named field
 * the producer emits, not a type we import.
 */
function companionCoreEntries(world: WorldState): Array<Record<string, unknown>> {
  const ns = world.modules['companion-core'];
  if (!isPlainObject(ns) || !Array.isArray(ns.companions)) return [];
  return ns.companions.filter(isPlainObject);
}

/** Home guild id for one companion. NEVER falls back to entity.faction. */
function originFactionOfCompanion(world: WorldState, npcId: string | undefined): string | undefined {
  if (!npcId) return undefined;
  const match = companionCoreEntries(world).find((c) => c.npcId === npcId);
  return match ? stringPayload(match, 'originFaction') : undefined;
}

/**
 * Active companion whose originFaction equals the alliance target.
 * `active === false` is dismissed/away; a missing `active` still matches
 * (duck-type — the field may be absent on older namespace fixtures).
 */
function factionRouteCompanion(
  world: WorldState,
  factionId: string | undefined,
): { npcId: string; originFaction: string } | undefined {
  if (!factionId) return undefined;
  for (const c of companionCoreEntries(world)) {
    if (c.active === false) continue;
    const originFaction = stringPayload(c, 'originFaction');
    const npcId = stringPayload(c, 'npcId');
    if (originFaction === factionId && npcId) {
      return { npcId, originFaction };
    }
  }
  return undefined;
}

/**
 * combat.encounter.cleared's payload.participants ({ survivors, finalOpponent }),
 * read verbatim off the event and truthy-gated — a malformed or future event
 * missing the field must not crash the write path or leave a
 * `participants: undefined` key on the record's data. This module never
 * recomputes survivors/finalOpponent itself (that is modules' job).
 */
function encounterParticipants(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const participants = payload.participants;
  return isPlainObject(participants) ? participants : undefined;
}

/** payload.participants.finalOpponent.name, for a readable description. */
function finalOpponentName(participants: Record<string, unknown> | undefined): string | undefined {
  const finalOpponent = participants?.finalOpponent;
  if (!isPlainObject(finalOpponent)) return undefined;
  const name = finalOpponent.name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function zoneOccupants(world: WorldState, zoneId: string | undefined): EntityState[] {
  if (!zoneId) return [];
  return Object.values(world.entities)
    .filter((e) => e.zoneId === zoneId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function isAlive(entity: EntityState | undefined): boolean {
  if (!entity) return false;
  return (entity.resources.hp ?? 1) > 0;
}

function describeEvent(category: RecordCategory, actorName: string, targetName: string | undefined): string {
  if (category === 'kill') return `${actorName} killed ${targetName ?? 'someone'}`;
  if (category === 'death') return `${targetName ?? 'someone'} died`;
  if (category === 'combat') return `${actorName} cleared the encounter${targetName ? `, defeating ${targetName} last` : ''}`;
  if (category === 'gift') return `${actorName} gave a gift${targetName ? ` to ${targetName}` : ''}`;
  if (category === 'rescue') return `${actorName} rescued ${targetName ?? 'someone'}`;
  if (category === 'betrayal') return `${actorName} betrayed ${targetName ?? 'someone'}`;
  if (category === 'companion-joined') return `${targetName ?? actorName} joined the party`;
  if (category === 'companion-departed') return `${targetName ?? actorName} left the party`;
  if (category === 'companion-saved-player') return `${actorName} intercepted a blow meant for ${targetName ?? 'someone'}`;
  if (category === 'item-acquired') return `${actorName} acquired an item`;
  if (category === 'item-lost') return `${actorName} lost an item`;
  if (category === 'item-recognized') return `${actorName}'s ${targetName ?? 'item'} was recognized`;
  if (category === 'item-transformed') return `${actorName} transformed an item`;
  if (category === 'alliance') return `${actorName} formed an alliance${targetName ? ` with ${targetName}` : ''}`;
  if (category === 'discovery') return `${actorName} entered ${targetName ?? 'a new place'}`;
  if (category === 'action') return `${actorName} unlocked ${targetName ?? 'an advancement'}`;
  return `${actorName} — ${category}`;
}

function significanceFor(category: RecordCategory): number {
  if (category === 'kill' || category === 'betrayal' || category === 'death') return 0.9;
  if (
    category === 'rescue' ||
    category === 'companion-joined' ||
    category === 'companion-departed' ||
    category === 'companion-saved-player'
  ) {
    return 0.8;
  }
  if (category === 'gift' || category === 'alliance' || category === 'opportunity-completed') return 0.6;
  if (category === 'item-transformed') return 0.5;
  return 0.5;
}

function emotionalCharge(category: RecordCategory, perspective: 'target' | 'witness'): number {
  const base =
    category === 'kill' || category === 'betrayal' || category === 'death' || category === 'companion-departed'
      ? -0.8
      : category === 'rescue' || category === 'gift' || category === 'alliance' || category === 'companion-joined' || category === 'opportunity-completed'
        ? 0.6
        : 0;
  return perspective === 'witness' ? base * 0.5 : base;
}

function resolveActorTarget(
  event: ResolvedEvent,
  category: RecordCategory,
): { actorId: string | undefined; targetId: string | undefined } {
  const payload = event.payload ?? {};
  const npcId = stringPayload(payload, 'npcId');
  const fromId = stringPayload(payload, 'fromEntityId');
  const toId = stringPayload(payload, 'toEntityId');
  const entityId = stringPayload(payload, 'entityId');

  if (category === 'kill' || category === 'death') {
    return {
      actorId: stringPayload(payload, 'defeatedBy') ?? event.actorId ?? stringPayload(payload, 'actorId'),
      targetId: entityId ?? stringPayload(payload, 'targetId'),
    };
  }

  if (category === 'gift' || category === 'item-acquired' || category === 'item-lost') {
    if (fromId) {
      return { actorId: fromId, targetId: entityId ?? toId ?? event.actorId };
    }
    if (category === 'item-lost') {
      return { actorId: entityId ?? event.actorId ?? stringPayload(payload, 'actorId'), targetId: toId };
    }
    return {
      actorId: event.actorId ?? stringPayload(payload, 'actorId') ?? entityId,
      targetId: stringPayload(payload, 'targetId') ?? toId,
    };
  }

  // F-4b375c5d: the wearer is the actor; zone occupants stay witnesses.
  if (category === 'item-recognized') {
    return {
      actorId: event.actorId ?? stringPayload(payload, 'actorId') ?? stringPayload(payload, 'wearerId') ?? entityId,
      targetId: stringPayload(payload, 'targetId') ?? npcId,
    };
  }

  // F-385c6d86: diplomacy/social alliance verbs. Target is the faction when
  // no entity id is present — witnesses still come from the actor's zone.
  if (category === 'alliance') {
    return {
      actorId: event.actorId ?? stringPayload(payload, 'actorId') ?? entityId,
      targetId: stringPayload(payload, 'targetId') ?? stringPayload(payload, 'targetFactionId') ?? npcId,
    };
  }

  if (category === 'companion-joined' || category === 'companion-departed') {
    return {
      actorId: event.actorId ?? stringPayload(payload, 'actorId'),
      targetId: npcId ?? stringPayload(payload, 'targetId'),
    };
  }

  // F-3c4931ec: the INTERCEPTOR is the actor (the one who took the blow to
  // save the target), not the attacker who dealt it. event.actorId here is
  // the ORIGINAL ATTACKER — make-event.ts binds actorId from action.actorId,
  // and combat-core.ts's attack handler runs as the attacker's action — so
  // the untouched default fallback would misattribute the save backwards.
  // targetId already resolves correctly through the untouched default since
  // the payload's key is literally named 'targetId'; only actorId needs the
  // explicit read.
  if (category === 'companion-saved-player') {
    return {
      actorId: stringPayload(payload, 'interceptorId'),
      targetId: stringPayload(payload, 'targetId'),
    };
  }

  // F-908f2341: the crafter is the actor (event.actorId, exactly as
  // make-event.ts sets it from action.actorId) — no NPC target, matching
  // item-recognized's witnesses-only shape. Left to the untouched default,
  // targetId would resolve to entityId (== actorId on all four crafting
  // events), and a non-player crafter would gain a self-directed
  // relationship entry via the target-perspective branch.
  if (category === 'item-transformed') {
    return { actorId: event.actorId, targetId: undefined };
  }

  // Zone-enter / node-unlock: the mover/unlocker is the actor. Live
  // world.zone.entered sometimes stamps entityId as the player — that is
  // not a journal target (F-0df0c914).
  if (category === 'discovery' || category === 'action') {
    return {
      actorId: event.actorId ?? stringPayload(payload, 'actorId') ?? entityId,
      targetId: stringPayload(payload, 'targetId') ?? npcId,
    };
  }

  return {
    actorId: event.actorId ?? stringPayload(payload, 'actorId') ?? stringPayload(payload, 'defeatedBy'),
    targetId: stringPayload(payload, 'targetId') ?? npcId ?? entityId,
  };
}

/**
 * Mirror four-axis NPC attitude onto EntityState so cognition/HUD can read
 * it without importing this package (F-d1973aae). Compact: relations[subject]
 * is trust; the other axes live under custom['rel.<subject>.<axis>'].
 */
function copyAttitude(bank: NpcMemoryBank, world: WorldState): void {
  const entity = getEntity(world, bank.entityId);
  if (!entity) return;
  const relations: Record<string, ScalarValue> = { ...(entity.relations ?? {}) };
  const custom: Record<string, ScalarValue> = { ...(entity.custom ?? {}) };
  for (const subjectId of bank.knownSubjects()) {
    const rel = bank.getRelationship(subjectId);
    relations[subjectId] = rel.trust;
    custom[`rel.${subjectId}.trust`] = rel.trust;
    custom[`rel.${subjectId}.fear`] = rel.fear;
    custom[`rel.${subjectId}.admiration`] = rel.admiration;
    custom[`rel.${subjectId}.familiarity`] = rel.familiarity;
  }
  entity.relations = relations;
  entity.custom = custom;
}

function humanizeEntityId(id: string): string {
  const base = id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
  return base
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function formatAxis(n: number): string {
  const formatted = n.toFixed(2);
  return formatted === '-0.00' ? '0.00' : formatted;
}

export type FormatNpcAttitudesOptions = {
  /** Use ASCII arrow ('->') instead of Unicode ('→') for screen readers and restricted terminals. */
  ascii?: boolean;
};

/** Compact PEOPLE lines: "Guard → Aldric: trust -0.15, fear 0.25". */
export function formatNpcAttitudes(
  world: WorldState,
  options?: FormatNpcAttitudesOptions,
): string[] {
  const state = peekState(world);
  if (!state || !isPlainObject(state.banks)) return [];
  const arrow = options?.ascii ? '->' : '→';
  const lines: string[] = [];
  for (const entityId of Object.keys(state.banks).sort()) {
    const bank = getNpcMemory(world, entityId);
    if (!bank) continue;
    const name = getEntity(world, entityId)?.name ?? humanizeEntityId(entityId);
    for (const subjectId of bank.knownSubjects().sort()) {
      const rel = bank.getRelationship(subjectId);
      const subject = getEntity(world, subjectId)?.name ?? humanizeEntityId(subjectId);
      lines.push(
        `${name} ${arrow} ${subject}: trust ${formatAxis(rel.trust)}, fear ${formatAxis(rel.fear)}, admiration ${formatAxis(rel.admiration)}, familiarity ${formatAxis(rel.familiarity)}`,
      );
    }
  }
  return lines;
}

function recordLiveEvent(
  world: WorldState,
  event: ResolvedEvent,
  category: RecordCategory,
  config: CampaignMemoryCoreConfig,
): void {
  const payload = event.payload ?? {};
  const { actorId, targetId } = resolveActorTarget(event, category);
  if (!actorId) return;

  // F-32948b79/F-6a2e9f14: combat.encounter.cleared's own participants,
  // read verbatim — never re-derived from world state.
  const participants =
    event.type === 'combat.encounter.cleared' ? encounterParticipants(payload) : undefined;
  const outcome =
    event.type === 'combat.encounter.cleared' ? stringPayload(payload, 'outcome') : undefined;

  // F-21739f16: prefer payload.originFaction, else duck-type companion-core.
  // Never entity.faction — recruit overwrites that to the party id.
  const originFaction =
    category === 'companion-joined'
      ? (stringPayload(payload, 'originFaction') ?? originFactionOfCompanion(world, targetId))
      : undefined;
  const partyFaction =
    category === 'companion-joined' ? stringPayload(payload, 'faction') : undefined;
  const factionRoute =
    category === 'alliance'
      ? factionRouteCompanion(world, stringPayload(payload, 'targetFactionId') ?? targetId)
      : undefined;

  const actor = getEntity(world, actorId);
  const target = getEntity(world, targetId);
  const zoneId =
    stringPayload(payload, 'defeatZoneId') ??
    stringPayload(payload, 'zoneId') ??
    actor?.zoneId ??
    target?.zoneId;

  const exclude = new Set<string>([actorId]);
  if (targetId) exclude.add(targetId);

  // F-78337c0e: the attacker (payload.attackerId) is a THIRD combat
  // participant on companion-saved-player events — distinct from the
  // interceptor (actorId, already excluded above) and the saved entity
  // (targetId, already excluded above). combat-core.ts's ally-selection
  // guard (`e.id !== target.id && e.id !== attacker.id`) guarantees this,
  // and the attacker's own hp is untouched by the intercept, so left
  // unexcluded they pass zoneOccupants' isAlive filter and land in
  // `witnesses` every time — gaining the same positive relationship delta
  // toward the interceptor as an uninvolved bystander would.
  if (category === 'companion-saved-player') {
    const attackerId = stringPayload(payload, 'attackerId');
    if (attackerId) exclude.add(attackerId);
  }

  const witnesses = zoneOccupants(world, zoneId)
    .filter((e) => !exclude.has(e.id) && isAlive(e))
    .map((e) => e.id);

  const loaded = readStateForWrite(world, event.tick, config);
  const journal = loadJournal(loaded, event.tick, config);
  const actorName = (stringPayload(payload, 'defeatedByName') ?? actor?.name ?? actorId);
  const targetName =
    category === 'discovery'
      ? (stringPayload(payload, 'zoneName') ?? stringPayload(payload, 'zoneId') ?? target?.name)
      : category === 'action'
        ? (stringPayload(payload, 'nodeId') ?? stringPayload(payload, 'treeId') ?? target?.name)
        : category === 'item-recognized'
          ? (stringPayload(payload, 'itemName') ?? stringPayload(payload, 'itemId'))
          : category === 'alliance'
            ? (stringPayload(payload, 'targetFactionId') ?? stringPayload(payload, 'targetId') ?? target?.name)
            : event.type === 'combat.encounter.cleared'
              ? finalOpponentName(participants)
              : (category === 'kill' || category === 'death' ? stringPayload(payload, 'entityName') : undefined) ??
                stringPayload(payload, 'npcName') ??
                stringPayload(payload, 'toName') ??
                target?.name ??
                targetId;

  const record = journal.record({
    tick: event.tick,
    category,
    actorId,
    ...(targetId ? { targetId } : {}),
    ...(zoneId ? { zoneId } : {}),
    description: describeEvent(category, actorName, targetName),
    significance: significanceFor(category),
    witnesses,
    data: {
      eventType: event.type,
      // F-908f2341: surface itemId for item-transformed consumers. Scoped to
      // this one category so every other category's data shape is untouched.
      ...(category === 'item-transformed' ? { itemId: stringPayload(payload, 'itemId') } : {}),
      // F-32948b79/F-6a2e9f14: survivors + finalOpponent verbatim off the
      // event, so a journal read can say who stood at the end without this
      // module re-deriving clearance. Truthy-gated — omitted entirely
      // (never `participants: undefined`) when the event carries none.
      ...(participants ? { participants } : {}),
      // F-860c77bb: stamp outcome when present so a journal reader does not
      // re-derive victory vs anything else. Truthy-gated, same omit rule.
      ...(outcome ? { outcome } : {}),
      // F-21739f16: home guild vs party id. Omit rather than originFaction: undefined.
      ...(originFaction ? { originFaction } : {}),
      ...(partyFaction ? { partyFaction } : {}),
      ...(factionRoute
        ? { originFaction: factionRoute.originFaction, factionRouteNpcId: factionRoute.npcId }
        : {}),
    },
  });

  const banks: Record<string, NpcMemoryState> = { ...loaded.banks };

  const persistBank = (bank: NpcMemoryBank) => {
    banks[bank.entityId] = bank.serialize();
  };

  if (targetId && target && target.type !== 'player') {
    const bank = loadBank(loaded, targetId, event.tick, config);
    bank.remember(record, record.significance, emotionalCharge(category, 'target'));
    applyRelationshipEffect(bank, record, 'target');
    copyAttitude(bank, world);
    persistBank(bank);
  }

  for (const witnessId of witnesses) {
    const bank = loadBank(loaded, witnessId, event.tick, config);
    bank.remember(record, record.significance * 0.8, emotionalCharge(category, 'witness'));
    applyRelationshipEffect(bank, record, 'witness');
    copyAttitude(bank, world);
    persistBank(bank);
  }

  writeState(world, {
    journal: journal.serialize(),
    banks,
    ...(loaded.quarantined.length > 0 ? { quarantined: loaded.quarantined } : {}),
  });
}

/**
 * Live campaign-memory EngineModule. Opt-in: a pack adds this to its module
 * list to journal kills/gifts/rescues/betrayals plus live item/companion/
 * opportunity/death/discovery/unlock/recognition/alliance events with zone
 * witnesses and to move the four-axis relationship model during play.
 *
 * Does NOT call consolidate (F-c1949ae0 — decay-clock overwrite — left to a
 * later health amend).
 */
export function createCampaignMemoryCore(config: CampaignMemoryCoreConfig = {}): EngineModule {
  return {
    id: 'campaign-memory-core',
    version: '1.0.0',

    register(ctx) {
      ctx.persistence.registerNamespace(CAMPAIGN_MEMORY_STATE_KEY, {
        journal: { version: CAMPAIGN_MEMORY_VERSION, records: [] },
        banks: {},
      } satisfies CampaignMemoryModuleState);

      for (const type of Object.keys(EVENT_CATEGORY)) {
        ctx.events.on(type, (event, world) => {
          for (const category of categoriesFor(event)) {
            recordLiveEvent(world, event, category, config);
          }
        });
      }
    },
  };
}
