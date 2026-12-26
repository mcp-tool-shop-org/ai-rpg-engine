// Item recognition — NPCs react to equipped items with provenance
// Pure functions for evaluating whether NPCs notice and react to player equipment.
// F-29f4a5ff: applyZoneItemRecognition is the production caller — traversal-core
// fires it on world.zone.entered so a stolen seal in a faction hall actually
// shifts stance, seeds a rumor, and moves companion morale.

import type { ActionIntent, EngineModule, EntityState, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import type { ItemDefinition, ItemProvenanceFlag, ItemChronicleEntry } from '@ai-rpg-engine/equipment';
import { makeEvent } from './make-event.js';
import { getDistrictForZone, getDistrictDefinition } from './district-core.js';
import { resolveEntityFaction } from './faction-cognition.js';
import {
  spawnNpcOriginatedRumor,
  getPlayerRumorState,
  setPlayerRumorState,
} from './player-rumor.js';
import { relationshipBaseKey, RELATIONSHIP_AXIS_RANGE } from './npc-agency.js';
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
import { evaluateCompanionReactions, type ReactionTrigger } from './companion-reactions.js';

// --- Types ---

export type ItemRecognitionType =
  | 'faction-item'
  | 'stolen-item'
  | 'cursed-item'
  | 'trophy-item'
  | 'notorious-item';

export type ItemRecognitionResult = {
  itemId: string;
  itemName: string;
  recognitionType: ItemRecognitionType;
  /** NPC stance shift from recognition. */
  stanceDelta: number;
  /** For narration: "eyes widen at the Iron Wardens sigil" */
  narratorHint: string;
  /** For rumor spawning: "carries the Iron Wardens' seal" */
  rumorClaim?: string;
};

// --- Recognition Hints ---

const FACTION_HINTS_POSITIVE = [
  'nods at the familiar insignia',
  'recognizes the faction markings',
  'eyes the emblem with approval',
];

const FACTION_HINTS_NEGATIVE = [
  'stiffens at the faction insignia',
  'eyes narrow at the stolen emblem',
  'jaw tightens seeing the faction seal',
];

const STOLEN_HINTS = [
  'eyes the item suspiciously',
  'recognizes something about that gear',
  'glances at the item with distrust',
];

const CURSED_HINTS = [
  'recoils slightly',
  'instinctively steps back',
  'senses something wrong about the item',
];

const TROPHY_HINTS = [
  'stares at the trophy with wide eyes',
  'notices the mark of conquest',
  'recognizes a trophy of battle',
];

const NOTORIOUS_HINTS = [
  'whispers about the legendary item',
  'cannot look away from the weapon',
  'has heard stories about that blade',
];

function pickHint(hints: string[], seed: number): string {
  // Math.abs: a hand-authored negative world seed must index, not crash.
  // Identical to the legacy behavior for the non-negative seeds the engine mints.
  return hints[Math.abs(seed) % hints.length];
}

// --- Notoriety ---

const RARITY_NOTORIETY: Record<string, number> = {
  common: 0.0,
  uncommon: 0.1,
  rare: 0.3,
  legendary: 0.6,
};

const FLAG_NOTORIETY: Record<string, number> = {
  stolen: 0.1,
  cursed: 0.2,
  blessed: 0.1,
  heirloom: 0.1,
  contraband: 0.15,
  trophy: 0.15,
};

function computeNotoriety(item: ItemDefinition, chronicle: ItemChronicleEntry[]): number {
  let score = RARITY_NOTORIETY[item.rarity] ?? 0;

  const prov = item.provenance;
  if (prov?.flags) {
    for (const flag of prov.flags) {
      score += FLAG_NOTORIETY[flag] ?? 0;
    }
  }
  if (prov?.factionId) score += 0.1;

  const killCount = chronicle.filter((e) => e.event === 'used-in-kill').length;
  score += Math.min(killCount * 0.05, 0.25);

  const recognitions = chronicle.filter((e) => e.event === 'recognized').length;
  score += Math.min(recognitions * 0.05, 0.15);

  return Math.min(1, score);
}

// --- Core Evaluation ---

/**
 * Check whether an NPC should recognize an item based on perception clarity and item notoriety.
 * Higher clarity + higher notoriety = more likely to be noticed.
 *
 * DETERMINISTIC: the caller supplies a seeded `roll` in [0, 1) (e.g. from the
 * world's seeded RNG). Recognition fires iff `roll < probability`. World truth is
 * sacred — this must never call Math.random, so its output is reproducible across
 * same-seed runs.
 */
export function shouldRecognize(
  npcPerceptionClarity: number,
  itemNotoriety: number,
  roll: number,
): boolean {
  return roll < recognitionProbability(npcPerceptionClarity, itemNotoriety);
}

/**
 * Deterministic recognition probability in [0, 1]. Shared by `shouldRecognize`
 * and available directly when a caller wants the raw probability.
 */
export function recognitionProbability(
  npcPerceptionClarity: number,
  itemNotoriety: number,
): number {
  return Math.min(1, 0.3 + (npcPerceptionClarity * 0.3) + (itemNotoriety * 0.4));
}

/**
 * Evaluate item recognition for all equipped items against an NPC's faction context.
 * Returns recognition results for items that would trigger a reaction.
 *
 * `worldSeed` (world.meta.seed) varies the narrator hint selection per run as a
 * PURE hash input — never a stateful RNG draw, so same world state → same
 * hints (replay-safe). The default 0 preserves the legacy tick-only stream.
 * WHICH items are recognized is rule-driven and unaffected by the seed.
 */
export function evaluateItemRecognition(
  equippedItems: ItemDefinition[],
  npcFactionId: string | undefined,
  itemChronicle: Record<string, ItemChronicleEntry[]>,
  tick: number,
  worldSeed = 0,
): ItemRecognitionResult[] {
  const results: ItemRecognitionResult[] = [];
  // 7919 is odd (bijective mod 2^32) and not divisible by 3 (the hint-array
  // length), so distinct world seeds actually shift the picked hint.
  const seed = tick + worldSeed * 7919;

  for (const item of equippedItems) {
    const prov = item.provenance;
    if (!prov) continue;

    const chronicle = itemChronicle[item.id] ?? [];
    const notoriety = computeNotoriety(item, chronicle);

    // Faction recognition
    if (prov.factionId && npcFactionId && prov.factionId === npcFactionId) {
      // NPC recognizes their own faction's item
      const isSuspicious = prov.flags?.includes('stolen') || prov.flags?.includes('contraband');
      if (isSuspicious) {
        results.push({
          itemId: item.id,
          itemName: item.name,
          recognitionType: 'faction-item',
          stanceDelta: -10,
          narratorHint: pickHint(FACTION_HINTS_NEGATIVE, seed + item.id.length),
          rumorClaim: `carries ${npcFactionId} property under suspicious circumstances`,
        });
      } else {
        results.push({
          itemId: item.id,
          itemName: item.name,
          recognitionType: 'faction-item',
          stanceDelta: 5,
          narratorHint: pickHint(FACTION_HINTS_POSITIVE, seed + item.id.length),
          // Positive faction recognition doesn't spawn rumors
        });
      }
      continue; // Don't double-count faction items
    }

    // Flag-based recognition
    if (prov.flags) {
      for (const flag of prov.flags) {
        const recognition = evaluateFlagRecognition(item, flag, seed);
        if (recognition) {
          results.push(recognition);
          break; // One recognition per item
        }
      }
      if (results.some((r) => r.itemId === item.id)) continue;
    }

    // Notoriety-based recognition (for items without specific flags)
    if (notoriety > 0.7) {
      results.push({
        itemId: item.id,
        itemName: item.name,
        recognitionType: 'notorious-item',
        stanceDelta: 0, // Varies — neutral until context determines reaction
        narratorHint: pickHint(NOTORIOUS_HINTS, seed + item.id.length),
        rumorClaim: `carries the legendary ${item.name}`,
      });
    }
  }

  return results;
}

function evaluateFlagRecognition(
  item: ItemDefinition,
  flag: ItemProvenanceFlag,
  seed: number,
): ItemRecognitionResult | undefined {
  switch (flag) {
    case 'stolen':
      return {
        itemId: item.id,
        itemName: item.name,
        recognitionType: 'stolen-item',
        stanceDelta: -5,
        narratorHint: pickHint(STOLEN_HINTS, seed + item.id.length),
        rumorClaim: `carries stolen goods`,
      };
    case 'cursed':
      return {
        itemId: item.id,
        itemName: item.name,
        recognitionType: 'cursed-item',
        stanceDelta: -3,
        narratorHint: pickHint(CURSED_HINTS, seed + item.id.length),
        rumorClaim: `wields something dark and cursed`,
      };
    case 'trophy':
      return {
        itemId: item.id,
        itemName: item.name,
        recognitionType: 'trophy-item',
        stanceDelta: 3,
        narratorHint: pickHint(TROPHY_HINTS, seed + item.id.length),
        rumorClaim: `carries a trophy of conquest`,
      };
    case 'contraband':
      return {
        itemId: item.id,
        itemName: item.name,
        recognitionType: 'stolen-item',
        stanceDelta: -5,
        narratorHint: pickHint(STOLEN_HINTS, seed + item.id.length),
        rumorClaim: `carries contraband goods`,
      };
    // blessed, heirloom — not negative, no rumor
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Production wire (F-29f4a5ff)
// ---------------------------------------------------------------------------

type ItemRecognitionNamespace = {
  catalog?: ItemDefinition[];
  chronicle?: Record<string, ItemChronicleEntry[]>;
};

export type ItemRecognitionConfig = {
  catalog?: readonly ItemDefinition[];
  chronicle?: Record<string, ItemChronicleEntry[]>;
};

const EQUIPMENT_CATALOG_FORMULA = 'equipment-core:catalog';

/** Per-world catalog lookup bound dynamically from equipment-core's formula registry or createItemRecognition. */
const catalogLookupByWorld = new WeakMap<WorldState, () => readonly ItemDefinition[]>();

/** Internal/traversal hook: bind a per-world equipment-core catalog lookup. */
export function bindEquipmentCatalogLookup(
  world: WorldState,
  lookup: () => readonly ItemDefinition[],
): void {
  catalogLookupByWorld.set(world, lookup);
}

/**
 * Seed item-recognition catalog (and optional chronicle) directly onto a world.
 * Works standalone without requiring a separate module registration.
 */
export function registerItemRecognitionCatalog(
  world: WorldState,
  catalog: readonly ItemDefinition[],
  chronicle?: Record<string, ItemChronicleEntry[]>,
): void {
  const existing = world.modules['item-recognition'] as ItemRecognitionNamespace | undefined;
  world.modules['item-recognition'] = {
    ...(existing ?? {}),
    catalog: [...catalog],
    ...(chronicle !== undefined ? { chronicle } : {}),
  } satisfies ItemRecognitionNamespace;
}

/**
 * Optional EngineModule that seeds `world.modules['item-recognition']` at boot
 * (and bridges `equipment-core:catalog` when no explicit catalog is passed).
 */
export function createItemRecognition(config?: ItemRecognitionConfig): EngineModule {
  return {
    id: 'item-recognition',
    version: '1.0.0',

    register(ctx) {
      ctx.persistence.registerNamespace('item-recognition', (world: WorldState) => {
        let catalog: ItemDefinition[] = config?.catalog ? [...config.catalog] : [];
        if (catalog.length === 0 && ctx.formulas.has(EQUIPMENT_CATALOG_FORMULA)) {
          const published = ctx.formulas.get(EQUIPMENT_CATALOG_FORMULA)() as
            | { items?: ItemDefinition[] }
            | ItemDefinition[]
            | undefined;
          if (Array.isArray(published)) catalog = [...published];
          else if (published && Array.isArray(published.items)) catalog = [...published.items];
        }
        if (ctx.formulas.has(EQUIPMENT_CATALOG_FORMULA)) {
          const catalogFn = ctx.formulas.get(EQUIPMENT_CATALOG_FORMULA);
          bindEquipmentCatalogLookup(world, () => {
            const published = catalogFn() as { items?: ItemDefinition[] } | ItemDefinition[] | undefined;
            if (Array.isArray(published)) return published;
            if (published && Array.isArray(published.items)) return published.items;
            return [];
          });
        }
        return {
          catalog,
          chronicle: config?.chronicle ? { ...config.chronicle } : {},
        } satisfies ItemRecognitionNamespace;
      });
    },
  };
}

type EquipmentLoadout = {
  equipped?: Record<string, string | null>;
  inventory?: string[];
};

function recognitionTrigger(type: ItemRecognitionType): ReactionTrigger | undefined {
  switch (type) {
    case 'faction-item': return 'item-faction-recognized';
    case 'stolen-item': return 'item-stolen-recognized';
    case 'cursed-item': return 'item-cursed-recognized';
    case 'trophy-item': return 'item-trophy-recognized';
    default: return undefined;
  }
}

function recognitionCatalog(world: WorldState): ItemDefinition[] {
  const ns = world.modules['item-recognition'] as ItemRecognitionNamespace | undefined;
  if (Array.isArray(ns?.catalog) && ns.catalog.length > 0) return ns.catalog;

  const lookup = catalogLookupByWorld.get(world);
  if (lookup) {
    const dynamic = lookup();
    if (dynamic.length > 0) return [...dynamic];
  }

  const eqNs = world.modules['equipment-core'] as { catalog?: ItemDefinition[] | { items?: ItemDefinition[] } } | undefined;
  if (Array.isArray(eqNs?.catalog) && eqNs.catalog.length > 0) return eqNs.catalog;
  if (eqNs?.catalog && !Array.isArray(eqNs.catalog) && Array.isArray(eqNs.catalog.items) && eqNs.catalog.items.length > 0) {
    return eqNs.catalog.items;
  }

  return [];
}

function recognitionChronicle(world: WorldState): Record<string, ItemChronicleEntry[]> {
  const ns = world.modules['item-recognition'] as ItemRecognitionNamespace | undefined;
  if (ns?.chronicle && typeof ns.chronicle === 'object' && Object.keys(ns.chronicle).length > 0) {
    return ns.chronicle;
  }

  const chronicleNs = world.modules['item-chronicle'] as
    | { entries?: Record<string, ItemChronicleEntry[]> }
    | undefined;
  if (chronicleNs?.entries && typeof chronicleNs.entries === 'object') {
    return chronicleNs.entries;
  }

  return ns?.chronicle && typeof ns.chronicle === 'object' ? ns.chronicle : {};
}

/** Equipped item definitions for one actor. Loadout ids win over inventory. */
export function equippedItemsFor(world: WorldState, actor: EntityState): ItemDefinition[] {
  const catalog = recognitionCatalog(world);
  if (catalog.length === 0) return [];
  const byId = new Map(catalog.map((item) => [item.id, item]));
  const loadout = (world.modules['equipment-core'] as { loadouts?: Record<string, EquipmentLoadout> } | undefined)
    ?.loadouts?.[actor.id];
  const equippedIds = loadout?.equipped
    ? Object.values(loadout.equipped).filter((id): id is string => typeof id === 'string')
    : (actor.inventory ?? []);
  const seen = new Set<string>();
  const items: ItemDefinition[] = [];
  for (const id of equippedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const item = byId.get(id);
    if (item) items.push(item);
  }
  return items;
}

function npcsInZone(world: WorldState, zoneId: string, actorId: string): EntityState[] {
  return Object.values(world.entities).filter((entity) => {
    if (entity.id === actorId) return false;
    if (entity.zoneId !== zoneId) return false;
    return entity.type === 'npc' || entity.tags.includes('npc');
  });
}

function applyStanceDelta(npc: EntityState, delta: number): void {
  const key = relationshipBaseKey('trust');
  const range = RELATIONSHIP_AXIS_RANGE.trust;
  const current = Number(npc.relations?.[key] ?? 0);
  npc.relations = {
    ...(npc.relations ?? {}),
    [key]: Math.min(range.max, Math.max(range.min, current + delta)),
  };
}

function dispatchItemRecognitionReactions(
  world: WorldState,
  trigger: ReactionTrigger,
  currentTick: number,
  action: ActionIntent,
): ResolvedEvent[] {
  let party = getPartyState(world);
  if (party.companions.length === 0) return [];

  const events: ResolvedEvent[] = [];
  let changed = false;
  const reactions = evaluateCompanionReactions(party.companions, trigger, { tick: currentTick });
  for (const reaction of reactions) {
    const companion = getCompanion(party, reaction.npcId);
    if (!companion) continue;

    party = adjustCompanionMorale(party, reaction.npcId, reaction.moraleDelta);
    changed = true;
    const newMorale = getCompanion(party, reaction.npcId)?.morale ?? 0;
    const entityForSync = world.entities[reaction.npcId];
    if (entityForSync) syncCompanionCustomFields(entityForSync, companion.role, newMorale);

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

    if (reaction.departure) {
      const removal = removeCompanion(party, reaction.npcId);
      party = removal.party;
      const entity = world.entities[reaction.npcId];
      if (entity) removeCompanionTags(entity, companion.role);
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

  if (!changed) return events;
  setPartyState(world, party);

  const player = world.entities[world.playerId];
  if (player) {
    const statusEvent = refreshCompanionAbilityStatus(world, party, player, currentTick);
    if (statusEvent) events.push(statusEvent);
  }
  return events;
}

/**
 * Production caller for evaluateItemRecognition (F-29f4a5ff).
 *
 * On zone entry, resolve the actor's equipped items against the zone's
 * controlling-faction NPCs, emit `item.recognized`, apply stanceDelta onto
 * `player-trust`, seed rumorClaim through spawnNpcOriginatedRumor, and
 * dispatch the matching item-*-recognized companion trigger. No new
 * chronicle store — evaluateItemRecognition already accepts itemChronicle.
 */
export function applyZoneItemRecognition(
  action: ActionIntent,
  world: WorldState,
  zoneId: string,
): ResolvedEvent[] {
  const actorId = action.actorId || world.playerId;
  const actor = world.entities[actorId];
  if (!actor) return [];

  const equipped = equippedItemsFor(world, actor);
  if (equipped.length === 0) return [];

  const districtId = getDistrictForZone(world, zoneId);
  const controllingFaction = districtId
    ? getDistrictDefinition(world, districtId)?.controllingFaction
    : undefined;
  const witnesses = npcsInZone(world, zoneId, actorId);
  const factionWitnesses = controllingFaction
    ? witnesses.filter((npc) => (resolveEntityFaction(world, npc.id) ?? controllingFaction) === controllingFaction)
    : witnesses.filter((npc) => Boolean(resolveEntityFaction(world, npc.id)));
  const observers = factionWitnesses.length > 0 ? factionWitnesses : witnesses;
  if (observers.length === 0) return [];

  const npcFactionId = controllingFaction
    ?? resolveEntityFaction(world, observers[0].id);
  if (!npcFactionId) return [];

  const tick = action.issuedAtTick;
  const worldSeed = typeof world.meta?.seed === 'number' ? world.meta.seed : 0;
  const results = evaluateItemRecognition(
    equipped,
    npcFactionId,
    recognitionChronicle(world),
    tick,
    worldSeed,
  );
  if (results.length === 0) return [];

  const events: ResolvedEvent[] = [];
  let rumors = getPlayerRumorState(world).rumors;
  let rumorsChanged = false;
  const dispatched = new Set<ReactionTrigger>();

  for (const result of results) {
    events.push(makeEvent(action, 'item.recognized', {
      itemId: result.itemId,
      itemName: result.itemName,
      recognitionType: result.recognitionType,
      stanceDelta: result.stanceDelta,
      narratorHint: result.narratorHint,
      ...(result.rumorClaim ? { rumorClaim: result.rumorClaim } : {}),
      factionId: npcFactionId,
      zoneId,
    }, {
      presentation: { channels: ['narrator'], priority: 'normal' },
    }));

    for (const npc of observers) {
      applyStanceDelta(npc, result.stanceDelta);
    }

    if (result.rumorClaim) {
      const origin = observers[0];
      rumors = [...rumors, spawnNpcOriginatedRumor(
        result.rumorClaim,
        result.stanceDelta < 0 ? 'fearsome' : 'mysterious',
        'npc-gossip',
        origin.id,
        npcFactionId,
        districtId,
        tick,
        0.75,
        world,
      )];
      rumorsChanged = true;
    }

    const trigger = recognitionTrigger(result.recognitionType);
    if (trigger && !dispatched.has(trigger)) {
      dispatched.add(trigger);
      events.push(...dispatchItemRecognitionReactions(world, trigger, tick, action));
    }
  }

  if (rumorsChanged) setPlayerRumorState(world, { rumors });
  return events;
}
