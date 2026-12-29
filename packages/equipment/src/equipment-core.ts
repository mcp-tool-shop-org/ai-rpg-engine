// equipment-core — the runtime consumer loop for this package (F-ENG008).
//
// The wave-4 audits found packages/equipment shipping a complete API (Loadout,
// equipItem/unequipItem, computeLoadoutEffects, the provenance suite) with ZERO
// runtime consumers: all 10 starters author 7-item catalogs whose items are
// exported and then dropped at the CLI's PackInfo boundary. This module closes
// the loop with the audit-recommended smallest-real slice: `equip` / `unequip`
// verbs that move an item between an entity's inventory and a persisted
// per-entity Loadout, mirror the item's statModifiers into a STATUS so the
// existing status machinery (effectiveStat's GAS band) carries the numbers into
// combat formulas, and apply resourceModifiers onto entity.resources (hp/maxHp
// at least) so survival and HUD bars move.
//
// WHY THIS FILE LIVES IN packages/equipment (and not packages/modules):
//  - @ai-rpg-engine/modules' dependency surface is deliberately pinned to
//    core + content-schema + character-profile (minimal-install-proof.test.ts,
//    the "New User Truth" gate). A runtime EngineModule that VALUE-imports this
//    package could never be exported from modules without breaking that pin —
//    modules' existing equipment imports (crafting-core, item-recognition) are
//    all `import type` for exactly this reason.
//  - modules/src/index.ts is the only re-export door and is owned by a sibling
//    domain this wave, so a modules-homed factory would be unreachable from any
//    starter in this change.
//  - Starters already depend on @ai-rpg-engine/equipment for their catalogs, so
//    homing the module here makes the package's own API (equipItem,
//    unequipItem, computeLoadoutEffects) load-bearing at runtime — the
//    strongest possible close of the zero-consumers finding.
//
// STATUS MACHINERY IS INJECTED, NOT IMPORTED: this package cannot depend on
// @ai-rpg-engine/modules (inverted layering; starters compose both). The pack
// passes the status operations it already imports — registerStatusDefinitions,
// applyStatus, removeStatus — via `EquipmentStatusOps`. All modifier
// AGGREGATION stays in modules' effectiveStat: one `equipped-<itemId>` status
// per equipped item, each mirroring that item's statModifiers, sums additively
// in the same GAS band as every other status. This module never re-implements
// computeLoadoutEffects — where an aggregate is wanted, call the real one.
//
// Determinism: no RNG, no clock. Ticks come from world.meta.tick; status ids
// are minted by the injected applyStatus (which draws genId from the world);
// all iteration over slots/candidates uses stable sorted orders.

import type {
  ActionIntent,
  EngineModule,
  EntityState,
  ResolvedEvent,
  ScalarValue,
  WorldState,
} from '@ai-rpg-engine/core';
import {
  EQUIPMENT_SLOTS,
  ITEM_PROVENANCE_FLAGS,
  ITEM_RARITIES,
  type EquipmentSlot,
  type ItemCatalog,
  type ItemDefinition,
  type ItemProvenance,
  type ItemProvenanceFlag,
  type ItemRarity,
  type Loadout,
} from './types.js';
import { createEmptyLoadout, equipItem, unequipItem } from './loadout.js';

// ---------------------------------------------------------------------------
// Contract constants
// ---------------------------------------------------------------------------

/**
 * Formula-registry id under which createEquipmentCore publishes the pack's
 * construction-frozen item catalog — the same per-engine transport ability-core
 * uses for ABILITY_CATALOG_FORMULA ('ability-core:catalog'). The registry lives
 * on the ModuleManager, so same-engine consumers (CLI layers, observability
 * modules) resolve the full ItemDefinition[] without every starter re-threading
 * it, while parallel engines with different packs never cross-contaminate.
 * Formulas are code, never serialized, and re-register on Engine.deserialize.
 */
export const EQUIPMENT_CATALOG_FORMULA = 'equipment-core:catalog';

/** Persisted module-state namespace key (world.modules[EQUIPMENT_STATE_KEY]). */
export const EQUIPMENT_STATE_KEY = 'equipment-core';

/**
 * Status id carried by an entity while an item is equipped. Deliberately
 * colon-free: terminal-ui's humanizeStateId strips a `namespace:` prefix, and
 * "Equipped" is player-meaningful, not a namespace — `equipped-trident-and-net`
 * renders as "Equipped Trident And Net" on the HUD Status line.
 */
export function equipStatusId(itemId: string): string {
  return `equipped-${itemId}`;
}

// ---------------------------------------------------------------------------
// Injected status machinery (the pack supplies its engine build's status ops)
// ---------------------------------------------------------------------------

/**
 * Structural subset of @ai-rpg-engine/content-schema's StatusDefinition —
 * declared locally so this package adds no dependency edge. Every field is
 * assignable to the real StatusDefinition, so modules'
 * registerStatusDefinitions accepts these arrays directly.
 */
export type EquipmentStatusDefinition = {
  id: string;
  name: string;
  tags: string[];
  stacking: 'replace';
  duration: { type: 'permanent' };
  modifiers?: { stat: string; operation: 'add'; value: number }[];
  ui?: { icon?: string; color?: string; description?: string };
};

/**
 * The status operations this module needs, shaped to match what
 * @ai-rpg-engine/modules already exports — a pack wires them verbatim:
 *
 * ```ts
 * import { registerStatusDefinitions, applyStatus, removeStatus } from '@ai-rpg-engine/modules';
 * createEquipmentCore({
 *   catalog: itemCatalog,
 *   statuses: { registerDefinitions: registerStatusDefinitions, apply: applyStatus, remove: removeStatus },
 * });
 * ```
 */
export type EquipmentStatusOps = {
  /** modules' registerStatusDefinitions — idempotent content-metadata registry. */
  registerDefinitions: (defs: EquipmentStatusDefinition[]) => void;
  /** modules' applyStatus — applies an AppliedStatus instance to the entity. */
  apply: (
    entity: EntityState,
    statusId: string,
    tick: number,
    options?: {
      stacking?: 'replace' | 'stack' | 'refresh';
      sourceId?: string;
      data?: Record<string, ScalarValue>;
    },
    world?: WorldState,
  ) => ResolvedEvent;
  /** modules' removeStatus — removes the instance; null when absent. */
  remove: (entity: EntityState, statusId: string, tick: number) => ResolvedEvent | null;
};

// ---------------------------------------------------------------------------
// Module state (persisted namespace — ability-core/world-tick conventions)
// ---------------------------------------------------------------------------

/** Persistence shape: per-entity loadouts, keyed by entity id. */
export type EquipmentModuleState = {
  loadouts: Record<string, Loadout>;
  /** Entity ids that have already completed starting-kit auto-wear (F-a5528497). */
  autoWornIds?: string[];
};

/**
 * Synthesize-and-attach state access (world-tick's pattern): a world whose
 * namespace was never initialized (pure-WorldState harness, no engine) gets a
 * fresh default written back, so reads and writes always land on the world.
 */
function isPlainLoadoutsMap(value: unknown): value is Record<string, Loadout> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getEquipmentState(world: WorldState): EquipmentModuleState {
  const existing = world.modules[EQUIPMENT_STATE_KEY];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    const loadouts = (existing as EquipmentModuleState).loadouts;
    // F-ad8bb401: arrays are truthy, so loadouts: [] used to be treated as
    // healthy. commitLoadout then wrote named properties onto the array, and
    // JSON.stringify omitted them (`[]`). Only a non-null non-array object is
    // a valid loadouts map.
    if (isPlainLoadoutsMap(loadouts)) {
      return existing as EquipmentModuleState;
    }
    console.warn(
      `getEquipmentState: world.modules['${EQUIPMENT_STATE_KEY}'].loadouts is ${
        Array.isArray(loadouts) ? 'an array' : loadouts === null ? 'null' : typeof loadouts
      } — dropped; replacing with {} so Engine.serialize cannot omit named loadout keys`,
    );
  }
  const fresh: EquipmentModuleState = { loadouts: {} };
  world.modules[EQUIPMENT_STATE_KEY] = fresh;
  return fresh;
}

/**
 * Runtime for starting-kit auto-wear (F-5164895e). Bound to the WorldState
 * identity at namespace init / verb handle so getEntityLoadout — the first
 * snapshot after createNewSession — can run the equip path without a catalog
 * argument. WeakMap so it never serializes.
 */
type AutoWearRuntime = {
  catalog: ItemCatalog;
  statuses: EquipmentStatusOps;
  onHookError?: EquipmentErrorHook;
  worn: Set<string>;
};

const AUTO_WEAR = new WeakMap<object, AutoWearRuntime>();

function bindAutoWear(
  world: WorldState,
  catalog: ItemCatalog,
  statuses: EquipmentStatusOps,
  onHookError?: EquipmentErrorHook,
): AutoWearRuntime {
  const existing = AUTO_WEAR.get(world);
  if (existing) {
    existing.catalog = catalog;
    existing.statuses = statuses;
    existing.onHookError = onHookError;
    return existing;
  }
  const runtime: AutoWearRuntime = { catalog, statuses, onHookError, worn: new Set() };
  AUTO_WEAR.set(world, runtime);
  return runtime;
}

function hasAutoWorn(state: EquipmentModuleState, runtime: AutoWearRuntime, entityId: string): boolean {
  return (
    runtime.worn.has(entityId) ||
    (Array.isArray(state.autoWornIds) && state.autoWornIds.includes(entityId))
  );
}

function markAutoWorn(state: EquipmentModuleState, runtime: AutoWearRuntime, entityId: string): void {
  runtime.worn.add(entityId);
  if (!Array.isArray(state.autoWornIds)) {
    state.autoWornIds = [entityId];
  } else if (!state.autoWornIds.includes(entityId)) {
    state.autoWornIds.push(entityId);
  }
}

function readFiniteResource(resources: Record<string, number>, key: string): number {
  if (!Object.hasOwn(resources, key)) return 0;
  const val = resources[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/**
 * Wear catalog items sitting in an entity's inventory whose matching slots
 * are empty. Stable item-id order. requiredTags gate + swap semantics come
 * from equipItem; equipped-<itemId> status is applied through the injected
 * ops. Failures (tag miss, throwing apply) skip that item and surface via
 * onHookError / console.warn (F-89112cd9).
 */
function wearIfSlotEmpty(
  world: WorldState,
  actor: EntityState,
  item: ItemDefinition,
  catalog: ItemCatalog,
  statuses: EquipmentStatusOps,
  onHookError?: EquipmentErrorHook,
): boolean {
  if (readFiniteResource(actor.resources, 'hp') <= 0) return false;
  if (!(actor.inventory ?? []).includes(item.id)) return false;
  const state = getEquipmentState(world);
  const staged = stageLoadout(state, actor);
  if (staged.equipped[item.slot] !== null) return false;
  const result = equipItem(staged, item.id, catalog, actor.tags);
  if (result.errors.length > 0) return false;
  const tick = world.meta.tick;
  try {
    const applied = statuses.apply(
      actor,
      equipStatusId(item.id),
      tick,
      { stacking: 'replace', sourceId: actor.id, data: { itemId: item.id, slot: item.slot } },
      world,
    );
    applied.payload.description = `Equipped: ${item.name}.${statSummary(item)}`;
    applied.payload.itemId = item.id;
    applied.payload.slot = item.slot;
  } catch (err) {
    if (onHookError) {
      try {
        onHookError({
          hook: 'statuses.apply',
          entityId: actor.id,
          itemId: item.id,
          slot: item.slot,
          tick,
          error: err,
        });
      } catch {
        // A faulty error hook must not abort auto-wear.
      }
    } else {
      console.warn(
        `equipment-core: statuses.apply failed during auto-wear of '${item.id}' for '${actor.id}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return false;
  }
  applyResourceCarry(actor, item, 1);
  commitLoadout(world, state, actor, result.loadout);
  return true;
}

function autoWearEntity(
  world: WorldState,
  actor: EntityState,
  catalog: ItemCatalog,
  statuses: EquipmentStatusOps,
  onHookError?: EquipmentErrorHook,
): void {
  const ids = [...new Set(actor.inventory ?? [])].filter((id) => findItem(catalog, id)).sort();
  for (const itemId of ids) {
    const item = findItem(catalog, itemId);
    if (!item) continue;
    wearIfSlotEmpty(world, actor, item, catalog, statuses, onHookError);
  }
}

/**
 * First-snapshot auto-wear (F-5164895e): for each entity whose inventory
 * holds catalog items and whose matching slots are empty, run the equip
 * path in stable item-id order. Idempotent per entity.
 */
export function ensureStartingLoadouts(world: WorldState): void {
  const runtime = AUTO_WEAR.get(world);
  if (!runtime) return;
  const state = getEquipmentState(world);
  for (const id of Object.keys(world.entities).sort()) {
    if (hasAutoWorn(state, runtime, id)) continue;
    markAutoWorn(state, runtime, id);
    // An existing loadout means the player (or an earlier snapshot) already
    // owns this entity's slots — don't refill emptied ones from inventory.
    if (Object.hasOwn(state.loadouts, id) && state.loadouts[id]) continue;
    const entity = Object.hasOwn(world.entities, id) ? world.entities[id] : undefined;
    if (!entity) continue;
    autoWearEntity(world, entity, runtime.catalog, runtime.statuses, runtime.onHookError);
  }
}

/** An entity's current loadout, or undefined when it has never equipped. */
export function getEntityLoadout(world: WorldState, entityId: string): Loadout | undefined {
  // Pure read. First-snapshot auto-wear is ensureStartingLoadouts, called
  // from the session/director snapshot — not from chronicle/HUD readers.
  const loadouts = (world.modules[EQUIPMENT_STATE_KEY] as EquipmentModuleState | undefined)?.loadouts;
  if (!isPlainLoadoutsMap(loadouts)) return undefined;
  return Object.hasOwn(loadouts, entityId) ? loadouts[entityId] : undefined;
}

// ---------------------------------------------------------------------------
// Status definitions from the catalog
// ---------------------------------------------------------------------------

/** Stable stat summary: "(+1 agility)" / "(+1 might, -1 showmanship)". */
function statSummary(item: ItemDefinition): string {
  const entries = Object.entries(item.statModifiers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return '';
  const parts = entries.map(([stat, v]) => `${v >= 0 ? '+' : ''}${v} ${stat}`);
  return ` (${parts.join(', ')})`;
}

/**
 * One StatusDefinition per catalog item: `equipped-<itemId>`, permanent,
 * replace-stacking, modifiers mirroring the item's statModifiers as `add`
 * operations. Registered at module construction AND on every re-construction
 * (Engine.deserialize re-runs register), so a restored save's applied statuses
 * always resolve their modifiers.
 *
 * Tags stay inside modules' fixed semantic vocabulary ('buff') — equipment is
 * a passive benefit, and resistance checks only run on ability-applied
 * statuses, never on this module's direct application.
 */
export function buildEquipmentStatusDefinitions(catalog: ItemCatalog): EquipmentStatusDefinition[] {
  return catalog.items.map((item) => ({
    id: equipStatusId(item.id),
    name: `Equipped: ${item.name}`,
    tags: ['buff'],
    stacking: 'replace' as const,
    duration: { type: 'permanent' as const },
    modifiers: Object.entries(item.statModifiers ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([stat, value]) => ({ stat, operation: 'add' as const, value })),
    ui: { description: `${item.name} — ${item.description}` },
  }));
}

// ---------------------------------------------------------------------------
// Shared handler helpers
// ---------------------------------------------------------------------------

/**
 * Apply (sign=+1) or reverse (sign=-1) an item's resourceModifiers on the
 * wearer (F-823b8574). Status modifiers only carry stats through
 * effectiveStat; there is no resource channel, so combat survival and HUD
 * bars read entity.resources directly.
 *
 * When the item authors `hp` but not `maxHp`, the same delta is mirrored
 * onto maxHp so +hp armor expands the pool rather than overflowing a stale
 * cap. On reverse, shrink maxHp and clamp current hp to the new cap — do
 * not subtract the bonus from current hp, or taking the armor off deals
 * the bonus as damage and can mark the wearer defeated (F-bf0de04d).
 * Equip still fills current hp by the bonus (don-at-full: 25/25 → 30/30).
 * hp is then clamped to [0, maxHp] when a cap is present.
 *
 * A wearer with no maxHp at all (ash-ghoul / crypt-stalker / pilgrim:
 * `{ hp }` only) still has a current-hp pool. Seed the cap from current
 * hp so reverse can shrink+clamp; otherwise reverse skips both the hp
 * debit and the maxHp shrink, and the equip-time hp += bonus is permanent
 * — farmable across unequip/re-equip (F-b90e156c).
 */
function applyResourceCarry(actor: EntityState, item: ItemDefinition | undefined, sign: 1 | -1): void {
  const mods = item?.resourceModifiers;
  if (!mods) return;
  const resources = actor.resources;
  const hpBonus = Object.hasOwn(mods, 'hp') ? mods.hp : undefined;
  const hasModMaxHp = Object.hasOwn(mods, 'maxHp') && mods.maxHp !== undefined;
  const hpPoolBonus = hpBonus !== undefined && !hasModMaxHp && Number.isFinite(hpBonus);
  const hasOwnMaxHp = Object.hasOwn(resources, 'maxHp') && resources.maxHp !== undefined;
  if (hpPoolBonus && !hasOwnMaxHp) {
    resources.maxHp = readFiniteResource(resources, 'hp');
  }
  for (const [res, amount] of Object.entries(mods)) {
    if (res === '__proto__' || res === 'constructor' || res === 'prototype') continue;
    if (!Number.isFinite(amount)) continue;
    if (hpPoolBonus && res === 'hp' && sign === -1) continue;
    resources[res] = readFiniteResource(resources, res) + sign * amount;
  }
  if (hpPoolBonus && hpBonus !== undefined) {
    resources.maxHp = readFiniteResource(resources, 'maxHp') + sign * hpBonus;
  }
  const finalMaxHp = Object.hasOwn(resources, 'maxHp') ? resources.maxHp : undefined;
  const finalHp = Object.hasOwn(resources, 'hp') ? resources.hp : undefined;
  if (
    typeof finalMaxHp === 'number' &&
    Number.isFinite(finalMaxHp) &&
    typeof finalHp === 'number' &&
    Number.isFinite(finalHp)
  ) {
    resources.hp = Math.max(0, Math.min(finalMaxHp, finalHp));
  }
}

/** Empty-id event; WorldStore.recordEvent stamps the deterministic id. */
function makeEvent(
  action: ActionIntent,
  type: string,
  payload: Record<string, unknown>,
  extra?: Partial<ResolvedEvent>,
): ResolvedEvent {
  return { id: '', tick: action.issuedAtTick, type, actorId: action.actorId, payload, ...extra };
}

/**
 * Structured rejection idiom: `reason` is the player-facing line (terminal-ui
 * renders it as "> You can't do that: <reason>"), `hint` is the machine-and-
 * player guidance field consumers can surface separately.
 */
function reject(action: ActionIntent, reason: string, hint: string, extra?: Record<string, unknown>): ResolvedEvent[] {
  return [makeEvent(action, 'action.rejected', { verb: action.verb, reason, hint, ...extra })];
}

function findItem(catalog: ItemCatalog, itemId: string): ItemDefinition | undefined {
  return catalog.items.find((i) => i.id === itemId);
}

/** The item reference the player supplied, from any intent field that carries one. */
function itemRefOf(action: ActionIntent): string | undefined {
  const fromParams = action.parameters?.itemId;
  if (typeof fromParams === 'string' && fromParams.length > 0) return fromParams;
  if (typeof action.toolId === 'string' && action.toolId.length > 0) return action.toolId;
  const fromTarget = action.targetIds?.[0];
  if (typeof fromTarget === 'string' && fromTarget.length > 0) return fromTarget;
  return undefined;
}

/** Unique catalog-recognized item ids in the actor's inventory (carry order). */
function carriedEquippables(actor: EntityState, catalog: ItemCatalog): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of actor.inventory ?? []) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (findItem(catalog, id)) out.push(id);
  }
  return out;
}

/** Resolve a player-supplied reference against the catalog: exact id, then exact name (case-insensitive). */
function resolveCatalogItem(catalog: ItemCatalog, ref: string): ItemDefinition | undefined {
  const exact = findItem(catalog, ref);
  if (exact) return exact;
  const lower = ref.toLowerCase();
  return catalog.items.find((i) => i.name.toLowerCase() === lower);
}

/** Equipped [slot, itemId] pairs in stable slot order. */
function equippedEntries(loadout: Loadout): [EquipmentSlot, string][] {
  return (Object.keys(loadout.equipped) as EquipmentSlot[])
    .sort()
    .filter((slot) => loadout.equipped[slot] !== null)
    .map((slot) => [slot, loadout.equipped[slot] as string]);
}

/**
 * Stage the entity's live inventory into its persisted loadout so the
 * equipment package's own transition functions (equipItem/unequipItem — swap
 * semantics, requiredTags gate) operate on current truth. The entity's
 * inventory is THE carried-items source; the loadout's inventory field is a
 * working copy synced back after each transition.
 */
function stageLoadout(state: EquipmentModuleState, actor: EntityState): Loadout {
  const stored = Object.hasOwn(state.loadouts, actor.id) ? state.loadouts[actor.id] : undefined;
  const staged: Loadout = stored
    ? { equipped: { ...stored.equipped }, inventory: [...(actor.inventory ?? [])] }
    : { ...createEmptyLoadout(), inventory: [...(actor.inventory ?? [])] };
  return staged;
}

/** Commit a transitioned loadout: entity inventory, persisted state, and the core-typed equipment mirror. */
function commitLoadout(
  world: WorldState,
  state: EquipmentModuleState,
  actor: EntityState,
  loadout: Loadout,
): void {
  actor.inventory = [...loadout.inventory];
  state.loadouts[actor.id] = loadout;
  world.modules[EQUIPMENT_STATE_KEY] = state;
  // EntityState.equipment is core's own serialized slot map — mirror it so any
  // consumer (save inspectors, future UI) sees the loadout without this
  // module's state. Occupied slots only: content-schema's ref validator
  // iterates equipment entries against the item registry, and a null slot
  // value would read as an unknown-item reference there. The namespace
  // remains the source of truth (it keeps the full slot record).
  const occupied: Record<string, string | null> = {};
  for (const [slot, itemId] of Object.entries(loadout.equipped)) {
    if (itemId !== null) occupied[slot] = itemId;
  }
  actor.equipment = occupied;
}

function presentation(channels: ('objective' | 'narrator')[], priority: 'low' | 'normal'): ResolvedEvent['presentation'] {
  return { channels, priority };
}

// ---------------------------------------------------------------------------
// Verb handlers
// ---------------------------------------------------------------------------

function equipHandler(
  action: ActionIntent,
  world: WorldState,
  readCatalog: () => ItemCatalog,
  statuses: EquipmentStatusOps,
): ResolvedEvent[] {
  const actor = Object.hasOwn(world.entities, action.actorId) ? world.entities[action.actorId] : undefined;
  if (!actor) {
    return reject(action, 'actor not found', 'Only a live entity in the world can equip.');
  }
  if (readFiniteResource(actor.resources, 'hp') <= 0) {
    return reject(action, 'actor is defeated', 'The defeated equip nothing.');
  }

  const catalog = readCatalog();
  const carried = carriedEquippables(actor, catalog);

  // Resolve the item: explicit reference, or the single carried equippable.
  let item: ItemDefinition | undefined;
  const ref = itemRefOf(action);
  if (ref === undefined) {
    if (carried.length === 0) {
      return reject(
        action,
        'nothing to equip — no equipment in inventory',
        'Equipment comes from the pack armory; check your inventory.',
      );
    }
    if (carried.length > 1) {
      return reject(
        action,
        `equip what? carrying: ${carried.join(', ')}`,
        'equip <item-id>',
        { candidates: carried },
      );
    }
    item = findItem(catalog, carried[0]);
  } else {
    item = resolveCatalogItem(catalog, ref);
    if (!item) {
      const carriedNote = carried.length > 0 ? ` — carrying: ${carried.join(', ')}` : '';
      return reject(
        action,
        `no equipment called '${ref}'${carriedNote}`,
        "equip <item-id> (or bare 'equip' when carrying exactly one)",
        { itemRef: ref },
      );
    }
  }
  if (!item) {
    // Unreachable in practice (carried ids come from the catalog); keep the
    // rejection structured rather than throwing.
    return reject(action, 'nothing to equip — no equipment in inventory', 'Check your inventory.');
  }

  // Possession gate: the equipment package's equipItem is a pure state helper
  // and does not model possession; the game rule here is "you equip what you
  // carry". (Slot mechanics below are the package's own.)
  if (!(actor.inventory ?? []).includes(item.id)) {
    const carriedNote = carried.length > 0 ? ` — carrying: ${carried.join(', ')}` : ' — carrying nothing equippable';
    return reject(
      action,
      `not carrying '${item.id}'${carriedNote}`,
      'Pick it up first, then equip it.',
      { itemId: item.id },
    );
  }

  const state = getEquipmentState(world);
  const staged = stageLoadout(state, actor);
  const displacedId = staged.equipped[item.slot];

  // F-b6e5274a: inventory is id-based (giveItem/trade push duplicate strings).
  // When the slot already holds this same id, skip resource carry — unequip
  // only reverses once, so a second +1 would permanently inflate hp/maxHp.
  // F-ff179b5b: do not emit item.equipped for this no-op — chronicle-core
  // collects recognitions on that type, and a leftover copy would farm
  // recognized entries (and relicVersion) without the item leaving the slot.
  if (displacedId === item.id) {
    return [
      makeEvent(
        action,
        'item.already-equipped',
        {
          entityId: actor.id,
          entityName: actor.name,
          itemId: item.id,
          itemName: item.name,
          slot: item.slot,
          alreadyEquipped: true,
          ...(item.statModifiers ? { statModifiers: { ...item.statModifiers } } : {}),
          ...(item.resourceModifiers ? { resourceModifiers: { ...item.resourceModifiers } } : {}),
        },
        {
          targetIds: [actor.id],
          tags: ['equipment'],
          presentation: presentation(['objective'], 'low'),
        },
      ),
    ];
  }

  // The equipment package's OWN transition: occupied slot → swap (displaced
  // item returns to inventory), requiredTags gate → error strings verbatim.
  const result = equipItem(staged, item.id, catalog, actor.tags);
  if (result.errors.length > 0) {
    return reject(action, result.errors[0], `Requires: ${(item.requiredTags ?? []).join(', ') || 'nothing'} — check your tags.`, {
      itemId: item.id,
      errors: result.errors,
    });
  }

  const tick = world.meta.tick;
  const events: ResolvedEvent[] = [];

  // F-8a09a07b: run the fallible status ops BEFORE committing the loadout.
  // statuses.remove/apply are consumer-injected (typed to return a value, not
  // declared non-throwing) — ActionDispatcher.dispatch wraps the whole
  // handler and degrades a throw to a generic 'action.rejected', but it
  // cannot undo a commitLoadout that already ran. Committing only after both
  // calls succeed means a throw here can never leave the actor's
  // loadout/inventory/equipment mutated behind a rejected action.

  // Swap: retire the displaced item's status first so the log reads in order.
  // Snapshot actor.statuses before mutating so a throwing statuses.apply
  // restores the displaced item's status atomically (F-9d9eabe8).
  const statusesSnapshot =
    displacedId && displacedId !== item.id ? structuredClone(actor.statuses) : undefined;
  let displaced: ItemDefinition | undefined;
  let applied: ResolvedEvent;
  try {
    if (displacedId && displacedId !== item.id) {
      displaced = findItem(catalog, displacedId);
      const removed = statuses.remove(actor, equipStatusId(displacedId), tick);
      if (removed) {
        removed.payload.description = `Unequipped: ${displaced?.name ?? displacedId}.`;
        removed.payload.itemId = displacedId;
        removed.payload.slot = item.slot;
        removed.presentation = presentation(['objective'], 'normal');
        events.push(removed);
      }
    }

    // The stat carrier: one status per equipped item; effectiveStat aggregates.
    applied = statuses.apply(
      actor,
      equipStatusId(item.id),
      tick,
      { stacking: 'replace', sourceId: actor.id, data: { itemId: item.id, slot: item.slot } },
      world,
    );
  } catch (err) {
    if (statusesSnapshot !== undefined) {
      actor.statuses = statusesSnapshot;
    }
    throw err;
  }
  applied.payload.description = `Equipped: ${item.name}.${statSummary(item)}`;
  applied.payload.itemId = item.id;
  applied.payload.slot = item.slot;
  applied.presentation = presentation(['objective', 'narrator'], 'normal');
  events.push(applied);

  // Both status ops succeeded — commit the loadout now, last, not first.
  // Resource carry mutates entity.resources in the same commit window so a
  // throw above cannot leave hp/maxHp changed behind action.rejected.
  if (displaced) applyResourceCarry(actor, displaced, -1);
  applyResourceCarry(actor, item, 1);
  commitLoadout(world, state, actor, result.loadout);

  // Objective record for consumers/tests (terminal-ui renders unknown types
  // as nothing; the visible lines above ride the status events).
  events.push(
    makeEvent(action, 'item.equipped', {
      entityId: actor.id,
      entityName: actor.name,
      itemId: item.id,
      itemName: item.name,
      slot: item.slot,
      ...(displacedId && displacedId !== item.id ? { displacedItemId: displacedId } : {}),
      ...(item.statModifiers ? { statModifiers: { ...item.statModifiers } } : {}),
      ...(item.resourceModifiers ? { resourceModifiers: { ...item.resourceModifiers } } : {}),
      ...(item.grantedTags ? { grantedTags: [...item.grantedTags] } : {}),
      ...(item.grantedVerbs ? { grantedVerbs: [...item.grantedVerbs] } : {}),
    }, {
      targetIds: [actor.id],
      tags: ['equipment'],
      presentation: presentation(['objective'], 'low'),
    }),
  );

  return events;
}

function unequipHandler(
  action: ActionIntent,
  world: WorldState,
  readCatalog: () => ItemCatalog,
  statuses: EquipmentStatusOps,
): ResolvedEvent[] {
  const actor = Object.hasOwn(world.entities, action.actorId) ? world.entities[action.actorId] : undefined;
  if (!actor) {
    return reject(action, 'actor not found', 'Only a live entity in the world can unequip.');
  }
  if (readFiniteResource(actor.resources, 'hp') <= 0) {
    return reject(action, 'actor is defeated', 'The defeated carry their gear to the sand.');
  }

  const catalog = readCatalog();
  const state = getEquipmentState(world);
  const staged = stageLoadout(state, actor);
  const equipped = equippedEntries(staged);

  const describeEquipped = () => equipped.map(([slot, id]) => `${slot}: ${id}`).join(', ');

  // Resolve which slot to clear: explicit slot name, explicit item id/name,
  // or the single equipped item.
  let slot: EquipmentSlot | undefined;
  const ref = itemRefOf(action);
  if (ref === undefined) {
    if (equipped.length === 0) {
      return reject(action, 'nothing is equipped', 'equip <item> first.');
    }
    if (equipped.length > 1) {
      return reject(
        action,
        `unequip what? equipped: ${describeEquipped()}`,
        'unequip <item-id-or-slot>',
        { equipped: equipped.map(([s, id]) => ({ slot: s, itemId: id })) },
      );
    }
    slot = equipped[0][0];
  } else {
    const lower = ref.toLowerCase();
    const bySlot = equipped.find(([s]) => s === lower);
    if (bySlot) {
      slot = bySlot[0];
    } else {
      const byItem = equipped.find(([, id]) => {
        if (id === ref || id.toLowerCase() === lower) return true;
        const def = findItem(catalog, id);
        return def !== undefined && def.name.toLowerCase() === lower;
      });
      if (!byItem) {
        const note = equipped.length > 0 ? ` — equipped: ${describeEquipped()}` : ' — nothing is equipped';
        return reject(action, `'${ref}' is not equipped${note}`, 'unequip <item-id-or-slot>', { itemRef: ref });
      }
      slot = byItem[0];
    }
  }

  const itemId = staged.equipped[slot] as string;
  const item = findItem(catalog, itemId);

  // The equipment package's OWN transition: slot → inventory.
  const next = unequipItem(staged, slot);

  const tick = world.meta.tick;
  const events: ResolvedEvent[] = [];

  // F-8a09a07b / F-45a5678e: run the fallible statuses.remove BEFORE committing
  // the loadout, snapshotting actor.statuses so a throw after partial mutation
  // restores actor.statuses atomically — mirroring equipHandler.
  const statusesSnapshot = structuredClone(actor.statuses);
  let removed: ReturnType<EquipmentStatusOps['remove']>;
  try {
    removed = statuses.remove(actor, equipStatusId(itemId), tick);
  } catch (err) {
    actor.statuses = statusesSnapshot;
    throw err;
  }
  if (removed) {
    removed.payload.description = `Unequipped: ${item?.name ?? itemId}.`;
    removed.payload.itemId = itemId;
    removed.payload.slot = slot;
    removed.presentation = presentation(['objective'], 'normal');
    events.push(removed);
  }

  // Status removal succeeded — commit the loadout now, last, not first.
  applyResourceCarry(actor, item, -1);
  commitLoadout(world, state, actor, next);

  events.push(
    makeEvent(action, 'item.unequipped', {
      entityId: actor.id,
      entityName: actor.name,
      itemId,
      itemName: item?.name ?? itemId,
      slot,
    }, {
      targetIds: [actor.id],
      tags: ['equipment'],
      presentation: presentation(['objective'], 'low'),
    }),
  );

  return events;
}

// ---------------------------------------------------------------------------
// Module factory
// ---------------------------------------------------------------------------

export type EquipmentHookError = {
  hook: 'statuses.apply';
  entityId: string;
  itemId: string;
  slot: EquipmentSlot;
  tick: number;
  error: unknown;
};

export type EquipmentErrorHook = (info: EquipmentHookError) => void;

export type EquipmentCoreConfig = {
  /** The pack's item catalog — published under EQUIPMENT_CATALOG_FORMULA at construction. */
  catalog: ItemCatalog;
  /** The engine build's status machinery (modules' registerStatusDefinitions / applyStatus / removeStatus). */
  statuses: EquipmentStatusOps;
  /** Optional hook invoked when injected `statuses.apply` throws during starting-kit auto-wear (F-89112cd9). */
  onHookError?: EquipmentErrorHook;
};

/**
 * Equip/unequip verbs over this package's Loadout model.
 *
 * - Catalog transport: publishes the construction-frozen catalog under
 *   {@link EQUIPMENT_CATALOG_FORMULA}; its own handlers read back through the
 *   formula registry (the per-engine transport), falling back to the frozen
 *   config only if the registry is unavailable.
 * - Loadout state: persisted under the 'equipment-core' namespace
 *   ({@link EquipmentModuleState}), one Loadout per entity.
 * - Stat carry: `equipped-<itemId>` statuses (one per equipped item) whose
 *   modifiers mirror the item's statModifiers; modules' effectiveStat
 *   aggregates them into every combat formula read. Definitions re-register on
 *   every construction, so save/load restores the numbers.
 * - Resource carry: item.resourceModifiers are applied to entity.resources on
 *   equip and reversed on unequip (hp-without-maxHp is a pool bonus: mirrored
 *   onto maxHp on equip, seeding maxHp from current hp when the wearer has
 *   none — F-b90e156c; reverse shrinks maxHp and clamps current, and does
 *   not subtract the bonus from current hp — F-bf0de04d) so combat survival
 *   and HUD bars move.
 *   Equip is idempotent per item id: a second copy of an already-equipped id
 *   is a no-op and does not re-apply resourceModifiers. The no-op emits
 *   `item.already-equipped` (not `item.equipped`) so chronicle recognition
 *   does not re-fire (F-ff179b5b).
 * - Slot semantics: this package's own equipItem/unequipItem — occupied slot
 *   swaps the displaced item back to inventory; requiredTags gate rejects with
 *   the package's own error strings.
 *
 * Non-goals of this slice (reported in item.equipped payloads, not applied):
 * grantedTags, grantedVerbs.
 */
export function createEquipmentCore(config: EquipmentCoreConfig): EngineModule {
  return {
    id: 'equipment-core',
    version: '0.1.0',
    dependsOn: ['status-core'],

    register(ctx) {
      // Publish the construction-frozen catalog (per-engine formula registry).
      ctx.formulas.register(EQUIPMENT_CATALOG_FORMULA, () => config.catalog);

      // Content-metadata: one status definition per catalog item. Idempotent,
      // and re-runs on Engine.deserialize so restored statuses keep modifiers.
      config.statuses.registerDefinitions(buildEquipmentStatusDefinitions(config.catalog));

      // Handlers resolve the catalog THROUGH the registry at handle time —
      // the same transport consumers use — so there is one read path.
      const readCatalog = (): ItemCatalog => {
        if (ctx.formulas.has(EQUIPMENT_CATALOG_FORMULA)) {
          const published = ctx.formulas.get(EQUIPMENT_CATALOG_FORMULA)() as ItemCatalog | undefined;
          if (published && Array.isArray(published.items)) return published;
        }
        return config.catalog;
      };

      ctx.actions.registerVerb('equip', (action, world) => {
        const runtime = bindAutoWear(world, readCatalog(), config.statuses, config.onHookError);
        // Explicit loadout verbs mean the player owns this entity's slots —
        // do not auto-wear inventory back into an emptied slot on the next
        // getEntityLoadout (F-5164895e is first-snapshot only). Persist in
        // state.autoWornIds so ownership survives save/load even when no
        // state.loadouts[id] entry is written (F-2d4c607b).
        if (action.actorId) markAutoWorn(getEquipmentState(world), runtime, action.actorId);
        return equipHandler(action, world, readCatalog, config.statuses);
      });
      ctx.actions.registerVerb('unequip', (action, world) => {
        const runtime = bindAutoWear(world, readCatalog(), config.statuses, config.onHookError);
        if (action.actorId) markAutoWorn(getEquipmentState(world), runtime, action.actorId);
        return unequipHandler(action, world, readCatalog, config.statuses);
      });

      ctx.persistence.registerNamespace(EQUIPMENT_STATE_KEY, (world: Readonly<WorldState>) => {
        bindAutoWear(world as WorldState, config.catalog, config.statuses, config.onHookError);
        return { loadouts: {} } satisfies EquipmentModuleState;
      });
    },

    init(ctx) {
      // Bind runtime catalog/statuses onto the active world (works on BOTH
      // fresh Engine construction AND Engine.deserialize where the namespace
      // already existed in the save and the default factory did not run — F-a5528497).
      const world = ctx.getWorld?.();
      if (!world) return;
      const catalog = ctx.formulas.has(EQUIPMENT_CATALOG_FORMULA)
        ? ((ctx.formulas.get(EQUIPMENT_CATALOG_FORMULA)() as ItemCatalog | undefined) ?? config.catalog)
        : config.catalog;
      bindAutoWear(world, catalog, config.statuses, config.onHookError);
    },
  };
}

// ---------------------------------------------------------------------------
// Host registry helper for bootContentPack({ moduleRegistry })
// ---------------------------------------------------------------------------

/**
 * Minimal structural view of `ModuleBootContext` from `@ai-rpg-engine/modules/host`,
 * declared locally so `@ai-rpg-engine/equipment` keeps zero runtime dependency
 * on `@ai-rpg-engine/modules` or `@ai-rpg-engine/content-schema`.
 */
export type EquipmentBootContext = {
  pack?: { items?: readonly unknown[] };
  session?: { items?: readonly unknown[] };
};

export type EquipmentHostRegistryOptions = {
  /** Status machinery from `@ai-rpg-engine/modules` (`registerStatusDefinitions`, `applyStatus`, `removeStatus`). */
  statuses: EquipmentStatusOps;
  /** Optional fallback item catalog used when `pack.items` and `session.items` are absent or empty. */
  fallbackCatalog?: ItemCatalog;
  /** Optional hook invoked when injected `statuses.apply` throws during starting-kit auto-wear. */
  onHookError?: EquipmentErrorHook;
};

/** `options.moduleRegistry` map entry binding `'equipment-core'` for `bootContentPack`. */
export type EquipmentModuleRegistry = {
  'equipment-core': (ctx: EquipmentBootContext) => EngineModule;
};

const VALID_SLOT_SET = new Set<string>(EQUIPMENT_SLOTS);
const VALID_RARITY_SET = new Set<string>(ITEM_RARITIES);
const VALID_PROVENANCE_FLAG_SET = new Set<string>(ITEM_PROVENANCE_FLAGS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function copyFiniteNumberMap(raw: unknown): Record<string, number> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function copyStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return out.length > 0 ? out : undefined;
}

function normalizeProvenanceRecord(raw: unknown): ItemProvenance | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: ItemProvenance = {};
  let hasField = false;
  if (typeof raw.origin === 'string' && raw.origin.length > 0) {
    out.origin = raw.origin;
    hasField = true;
  }
  if (typeof raw.factionId === 'string' && raw.factionId.length > 0) {
    out.factionId = raw.factionId;
    hasField = true;
  }
  if (typeof raw.lore === 'string' && raw.lore.length > 0) {
    out.lore = raw.lore;
    hasField = true;
  }
  if (Array.isArray(raw.flags)) {
    const flags = raw.flags.filter(
      (f): f is ItemProvenanceFlag => typeof f === 'string' && VALID_PROVENANCE_FLAG_SET.has(f),
    );
    if (flags.length > 0) {
      out.flags = flags;
      hasField = true;
    }
  }
  return hasField ? out : undefined;
}

function normalizePackItems(rawItems: readonly unknown[] | undefined): ItemDefinition[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const items: ItemDefinition[] = [];
  const seenIds = new Set<string>();
  for (const entry of rawItems) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
    if (seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);

    const slot: EquipmentSlot =
      typeof entry.slot === 'string' && VALID_SLOT_SET.has(entry.slot)
        ? (entry.slot as EquipmentSlot)
        : 'trinket';
    const rarity: ItemRarity =
      typeof entry.rarity === 'string' && VALID_RARITY_SET.has(entry.rarity)
        ? (entry.rarity as ItemRarity)
        : 'common';
    const statModifiers = copyFiniteNumberMap(entry.statModifiers);
    const resourceModifiers = copyFiniteNumberMap(entry.resourceModifiers);
    const grantedTags = copyStringArray(entry.grantedTags);
    const grantedVerbs = copyStringArray(entry.grantedVerbs);
    const requiredTags = copyStringArray(entry.requiredTags);
    const provenance = normalizeProvenanceRecord(entry.provenance);

    items.push({
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
      description: typeof entry.description === 'string' ? entry.description : '',
      slot,
      rarity,
      ...(statModifiers ? { statModifiers } : {}),
      ...(resourceModifiers ? { resourceModifiers } : {}),
      ...(grantedTags ? { grantedTags } : {}),
      ...(grantedVerbs ? { grantedVerbs } : {}),
      ...(requiredTags ? { requiredTags } : {}),
      ...(provenance ? { provenance } : {}),
    });
  }
  return items;
}

/**
 * Build a `bootContentPack` `options.moduleRegistry` entry that registers
 * `'equipment-core'` from `ctx.pack.items` (falling back to `ctx.session.items`
 * or `options.fallbackCatalog`).
 *
 * Keeps `@ai-rpg-engine/modules`'s minimal dependency pin intact: hosts that
 * install `@ai-rpg-engine/equipment` pass this helper directly into
 * `bootContentPack(pack, { moduleRegistry: createEquipmentModuleRegistry({ statuses }) })`
 * to activate `equip`/`unequip` verbs and publish `pack.items` under
 * {@link EQUIPMENT_CATALOG_FORMULA}.
 */
export function createEquipmentModuleRegistry(
  options: EquipmentHostRegistryOptions,
): EquipmentModuleRegistry {
  return {
    'equipment-core': (ctx: EquipmentBootContext): EngineModule => {
      const packItems = normalizePackItems(ctx?.pack?.items);
      const sessionItems = packItems.length > 0 ? packItems : normalizePackItems(ctx?.session?.items);
      const items =
        sessionItems.length > 0
          ? sessionItems
          : options.fallbackCatalog
            ? [...options.fallbackCatalog.items]
            : [];
      return createEquipmentCore({
        catalog: { items },
        statuses: options.statuses,
        ...(options.onHookError ? { onHookError: options.onHookError } : {}),
      });
    },
  };
}
