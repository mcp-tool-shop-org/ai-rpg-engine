// world-spawns.ts — Pillar 2B (F-a07b72f4) dynamic conditional entity & item spawns.
//
// Evaluates deferred `placements[].spawnCondition` and hidden/conditional
// `itemPlacements[]` stored under `world.modules['world-spawns']` on both
// `world.zone.entered` and `runWorldTick`. Emits exact canonical events:
//   - 'world.entity.spawned'
//   - 'world.item.revealed'
//
// Preserves SEED-0 identity: packs with no conditional spawns leave
// `world.modules['world-spawns']` completely absent and emit zero events.

import { SeededRNG, type Engine, type EngineModule, type WorldState, type ResolvedEvent } from '@ai-rpg-engine/core';
import {
  pendingEntitySpawnKey,
  pendingItemSpawnKey,
  type ContentPack,
  type IntakeChannel,
  type ChannelReport,
} from '@ai-rpg-engine/content-schema/browser';
import { WORLD_SPAWNS_NAMESPACE } from './state-keys.js';
import {
  evaluateCondition,
  UNEVALUABLE_OPERANDS,
  type ConditionSpecLike,
  type ConditionVerdict,
} from './condition-eval.js';

// ---------------------------------------------------------------------------
// Persisted state shape (Frozen Contract §2.2)
// ---------------------------------------------------------------------------

export type PendingEntitySpawnRecord = {
  id: string;
  entityId: string;
  zoneId: string;
  spawnCondition: { type: string; params?: Record<string, string | number | boolean> };
  spawned: boolean;
};

export type PendingItemSpawnRecord = {
  id: string;
  itemId: string;
  zoneId?: string;
  containerId?: string;
  entityId?: string;
  quantity: number;
  slot?: string;
  hidden?: boolean;
  spawnCondition?: { type: string; params?: Record<string, string | number | boolean> };
  revealed: boolean;
};

export type WorldSpawnsModuleState = {
  pendingEntities: PendingEntitySpawnRecord[];
  pendingItems: PendingItemSpawnRecord[];
};

export type WorldSpawnStepResult = {
  spawnedEntities: PendingEntitySpawnRecord[];
  revealedItems: PendingItemSpawnRecord[];
  events: ResolvedEvent[];
};

export type RegisterConditionalSpawnsReport = {
  pendingEntities: number;
  pendingItems: number;
  dropped: NonNullable<ChannelReport['dropped']>;
};

// Structural types for pre-merge / post-merge compatibility with content-schema
type PlacementLike = {
  entityId?: unknown;
  zoneId?: unknown;
  spawnCondition?: unknown;
};

type ItemPlacementLike = {
  itemId?: unknown;
  zoneId?: unknown;
  containerId?: unknown;
  entityId?: unknown;
  quantity?: unknown;
  slot?: unknown;
  hidden?: unknown;
  spawnCondition?: unknown;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeCondition(raw: unknown): ConditionSpecLike | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string' || raw.type.length === 0) return undefined;
  const params: Record<string, string | number | boolean> = {};
  if (isRecord(raw.params)) {
    for (const [k, v] of Object.entries(raw.params)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        params[k] = v;
      }
    }
  }
  return Object.keys(params).length > 0 ? { type: raw.type, params } : { type: raw.type };
}

/**
 * Extract a finite probability in [0, 1] for `random-probability` spawn conditions.
 * World Forge compiles `random:<p>` into `{ type: 'random-probability', params: { p } }`;
 * also accepts `probability`, `chance`, or `value` as aliases.
 */
function extractSpawnProbability(params: ConditionSpecLike['params']): number | undefined {
  if (!params) return undefined;
  const raw = params.p ?? params.probability ?? params.chance ?? params.value;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) return undefined;
  return raw;
}

/**
 * Validate whether a spawn condition operand can be evaluated by `world-spawns`.
 * Unlike door/entry gates (where `random-probability` is refused via `GATE_REFUSED_OPERANDS`),
 * spawns ARE the intended home for `random-probability`.
 */
function validateSpawnCondition(cond: ConditionSpecLike): string | undefined {
  if (cond.type === 'random-probability') {
    if (extractSpawnProbability(cond.params) === undefined) {
      return 'random-probability requires a finite numeric parameter "p" (or "probability") in [0, 1].';
    }
    return undefined;
  }
  return UNEVALUABLE_OPERANDS[cond.type];
}

/**
 * Derive a deterministic seeded RNG from world state + tick + spawn record salt
 * (same pure derivation as `targeting.ts`, never touching `Math.random` or `store.rng`).
 */
function deriveSpawnRng(world: WorldState, salt: string): SeededRNG {
  let h = (world.meta.seed | 0) ^ Math.imul(world.meta.tick | 0, 0x9e3779b1);
  for (let i = 0; i < salt.length; i++) {
    h = (Math.imul(h, 31) + salt.charCodeAt(i)) | 0;
  }
  return new SeededRNG(h);
}

/**
 * Evaluate a spawn condition, handling `random-probability` deterministically
 * from `(world.meta.seed, world.meta.tick, salt)` and delegating all other
 * operands to `evaluateCondition`.
 */
function evaluateSpawnCondition(
  spec: ConditionSpecLike,
  world: WorldState,
  actorId: string,
  salt: string,
): ConditionVerdict {
  if (spec.type === 'random-probability') {
    const p = extractSpawnProbability(spec.params);
    if (p === undefined) {
      return {
        ok: false,
        evaluable: false,
        reason: 'random-probability requires a finite numeric parameter "p" (or "probability") in [0, 1]',
      };
    }
    if (p <= 0) {
      return { ok: false, evaluable: true, reason: 'random-probability is 0' };
    }
    if (p >= 1) {
      return { ok: true, evaluable: true };
    }
    const roll = deriveSpawnRng(world, salt).next();
    return roll < p
      ? { ok: true, evaluable: true }
      : { ok: false, evaluable: true, reason: `random-probability roll missed (p=${p})` };
  }
  return evaluateCondition(spec, world, actorId);
}

/** Read `world.modules['world-spawns']` without attaching it if absent (SEED-0 safe). */
export function getWorldSpawnsState(world: WorldState): WorldSpawnsModuleState | undefined {
  const raw = world.modules[WORLD_SPAWNS_NAMESPACE];
  if (!isRecord(raw)) return undefined;
  const pendingEntities = Array.isArray(raw.pendingEntities)
    ? (raw.pendingEntities as PendingEntitySpawnRecord[])
    : [];
  const pendingItems = Array.isArray(raw.pendingItems)
    ? (raw.pendingItems as PendingItemSpawnRecord[])
    : [];
  return { pendingEntities, pendingItems };
}

function ensureWorldSpawnsState(world: WorldState): WorldSpawnsModuleState {
  const existing = world.modules[WORLD_SPAWNS_NAMESPACE];
  if (isRecord(existing) && Array.isArray(existing.pendingEntities) && Array.isArray(existing.pendingItems)) {
    return existing as WorldSpawnsModuleState;
  }
  const fresh: WorldSpawnsModuleState = { pendingEntities: [], pendingItems: [] };
  world.modules[WORLD_SPAWNS_NAMESPACE] = fresh;
  return fresh;
}

function itemNameFromCatalog(world: WorldState, itemId: string): string | undefined {
  const catalog = world.modules['content-pack-items'];
  if (!Array.isArray(catalog)) return undefined;
  for (const entry of catalog) {
    if (isRecord(entry) && entry.id === itemId && typeof entry.name === 'string') {
      return entry.name;
    }
  }
  return undefined;
}

/**
 * Partition conditional `placements[]` and hidden/conditional `itemPlacements[]`
 * from a ContentPack into `world.modules['world-spawns']`.
 *
 * Safe to run both before and after `content-schema` populates the namespace
 * (deduplicates by record id). Preserves SEED-0: when neither list has deferred
 * records, `world.modules['world-spawns']` is never created.
 */
export function registerConditionalSpawns(
  engine: Engine,
  pack: ContentPack,
): RegisterConditionalSpawnsReport {
  const dropped: NonNullable<ChannelReport['dropped']> = [];
  const newEntities: PendingEntitySpawnRecord[] = [];
  const newItems: PendingItemSpawnRecord[] = [];

  const placements = (pack as unknown as { placements?: unknown }).placements;
  if (Array.isArray(placements)) {
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i] as PlacementLike | null;
      if (!isRecord(p) || typeof p.entityId !== 'string' || typeof p.zoneId !== 'string') continue;
      if (p.spawnCondition === undefined) continue;
      const cond = normalizeCondition(p.spawnCondition);
      if (!cond) {
        dropped.push({
          path: `pack.placements[${i}].spawnCondition`,
          reason: 'needs-module-vocabulary',
          detail: `placement for "${p.entityId}" has a malformed spawnCondition and was skipped.`,
        });
        continue;
      }
      const unsupportedReason = validateSpawnCondition(cond);
      if (unsupportedReason) {
        dropped.push({
          path: `pack.placements[${i}].spawnCondition`,
          reason: 'needs-module-vocabulary',
          detail: `placement for "${p.entityId}" uses unsupported spawnCondition "${cond.type}": ${unsupportedReason}`,
        });
        continue;
      }
      newEntities.push({
        id: `entity-spawn:${p.entityId}@${p.zoneId}#${i}`,
        entityId: p.entityId,
        zoneId: p.zoneId,
        spawnCondition: cond,
        spawned: false,
      });
    }
  }

  const itemPlacements = (pack as unknown as { itemPlacements?: unknown }).itemPlacements;
  if (Array.isArray(itemPlacements)) {
    for (let i = 0; i < itemPlacements.length; i++) {
      const ip = itemPlacements[i] as ItemPlacementLike | null;
      if (!isRecord(ip) || typeof ip.itemId !== 'string') continue;
      const hidden = ip.hidden === true;
      const hasCond = ip.spawnCondition !== undefined;
      if (!hidden && !hasCond) continue;

      let cond: ConditionSpecLike | undefined;
      if (hasCond) {
        cond = normalizeCondition(ip.spawnCondition);
        if (!cond) {
          dropped.push({
            path: `pack.itemPlacements[${i}].spawnCondition`,
            reason: 'needs-module-vocabulary',
            detail: `item placement for "${ip.itemId}" has a malformed spawnCondition and was skipped.`,
          });
          continue;
        }
        const unsupportedReason = validateSpawnCondition(cond);
        if (unsupportedReason) {
          dropped.push({
            path: `pack.itemPlacements[${i}].spawnCondition`,
            reason: 'needs-module-vocabulary',
            detail: `item placement for "${ip.itemId}" uses unsupported spawnCondition "${cond.type}": ${unsupportedReason}`,
          });
          continue;
        }
      }

      const quantity = typeof ip.quantity === 'number' && Number.isFinite(ip.quantity) && ip.quantity > 0
        ? Math.floor(ip.quantity)
        : 1;
      const zoneId = typeof ip.zoneId === 'string' && ip.zoneId.length > 0 ? ip.zoneId : undefined;
      const containerId = typeof ip.containerId === 'string' && ip.containerId.length > 0 ? ip.containerId : undefined;
      const entityId = typeof ip.entityId === 'string' && ip.entityId.length > 0 ? ip.entityId : undefined;
      const slot = typeof ip.slot === 'string' && ip.slot.length > 0 ? ip.slot : undefined;

      newItems.push({
        id: `item-spawn:${ip.itemId}@${entityId ?? zoneId ?? containerId ?? 'world'}#${i}`,
        itemId: ip.itemId,
        ...(zoneId ? { zoneId } : {}),
        ...(containerId ? { containerId } : {}),
        ...(entityId ? { entityId } : {}),
        quantity,
        ...(slot ? { slot } : {}),
        ...(hidden ? { hidden: true } : {}),
        ...(cond ? { spawnCondition: cond } : {}),
        revealed: false,
      });
    }
  }

  if (newEntities.length === 0 && newItems.length === 0) {
    return { pendingEntities: 0, pendingItems: 0, dropped };
  }

  const world = engine.store.state;
  const state = ensureWorldSpawnsState(world);
  const existingEntityKeys = new Set(state.pendingEntities.map((r) => pendingEntitySpawnKey(r)));
  const existingItemKeys = new Set(state.pendingItems.map((r) => pendingItemSpawnKey(r)));

  let addedEntities = 0;
  for (const rec of newEntities) {
    const key = pendingEntitySpawnKey(rec);
    if (!existingEntityKeys.has(key)) {
      state.pendingEntities.push(rec);
      existingEntityKeys.add(key);
      addedEntities++;
    }
    // Ensure pre-merge applyContentPack didn't prematurely place the conditional entity
    const entId = rec.entityId;
    if (
      entId !== '__proto__' &&
      entId !== 'constructor' &&
      entId !== 'prototype' &&
      Object.hasOwn(world.entities, entId)
    ) {
      const entity = world.entities[entId];
      if (entity && !rec.spawned && entity.zoneId === rec.zoneId) {
        delete (entity as { zoneId?: string }).zoneId;
      }
    }
  }

  let addedItems = 0;
  for (const rec of newItems) {
    const key = pendingItemSpawnKey(rec);
    if (!existingItemKeys.has(key)) {
      state.pendingItems.push(rec);
      existingItemKeys.add(key);
      addedItems++;
    }
  }

  return {
    pendingEntities: addedEntities,
    pendingItems: addedItems,
    dropped,
  };
}

/**
 * Evaluate all pending conditional entity spawns and hidden/conditional item
 * placements against live `world` state.
 *
 * Returns spawned/revealed records and emitted events. No-op when
 * `world.modules['world-spawns']` is absent (SEED-0 identity).
 */
export function runWorldSpawnStep(
  engine: Engine,
  context?: { enteredZoneId?: string; actorId?: string },
): WorldSpawnStepResult {
  const world = engine.store.state;
  const state = getWorldSpawnsState(world);
  if (!state) {
    return { spawnedEntities: [], revealedItems: [], events: [] };
  }
  if (state.pendingEntities.length === 0 && state.pendingItems.length === 0) {
    return { spawnedEntities: [], revealedItems: [], events: [] };
  }

  const actorId = context?.actorId || world.playerId;
  const playerZoneId = context?.enteredZoneId ?? world.entities[actorId]?.zoneId ?? world.locationId;
  const spawnedEntities: PendingEntitySpawnRecord[] = [];
  const revealedItems: PendingItemSpawnRecord[] = [];
  const events: ResolvedEvent[] = [];

  for (const rec of state.pendingEntities) {
    if (rec.spawned) continue;
    const entity = world.entities[rec.entityId];
    if (!entity) continue;
    if (!world.zones[rec.zoneId]) continue;

    const verdict = evaluateSpawnCondition(rec.spawnCondition, world, actorId, rec.id);
    if (!verdict.ok) continue;

    entity.zoneId = rec.zoneId;
    rec.spawned = true;
    spawnedEntities.push(rec);

    const ev = engine.store.emitEvent(
      'world.entity.spawned',
      {
        entityId: entity.id,
        ...(entity.name ? { entityName: entity.name } : {}),
        zoneId: rec.zoneId,
        spawnId: rec.id,
      },
      {
        actorId: entity.id,
        visibility: 'public',
        presentation: { channels: ['objective', 'narrator'], priority: 'high' },
      },
    );
    events.push(ev);
  }

  for (const rec of state.pendingItems) {
    if (rec.revealed) continue;

    // Hidden zone items without a spawnCondition reveal when the actor enters that zone.
    if (rec.spawnCondition) {
      const verdict = evaluateSpawnCondition(rec.spawnCondition, world, actorId, rec.id);
      if (!verdict.ok) continue;
    } else if (rec.hidden) {
      if (rec.zoneId && playerZoneId !== rec.zoneId) continue;
    }

    const quantity = Math.max(1, Math.floor(rec.quantity || 1));
    const targetEntity = rec.entityId
      ? world.entities[rec.entityId]
      : (!rec.zoneId || playerZoneId === rec.zoneId ? world.entities[actorId] : undefined);

    if (targetEntity) {
      targetEntity.inventory ??= [];
      for (let q = 0; q < quantity; q++) {
        targetEntity.inventory.push(rec.itemId);
      }
      if (rec.slot) {
        targetEntity.equipment ??= {};
        targetEntity.equipment[rec.slot] = rec.itemId;
      }
    } else if (rec.zoneId && world.zones[rec.zoneId]) {
      const zone = world.zones[rec.zoneId]!;
      zone.interactables ??= [];
      if (!zone.interactables.includes(rec.itemId)) {
        zone.interactables.push(rec.itemId);
      }
    }

    rec.revealed = true;
    revealedItems.push(rec);

    const itemName = itemNameFromCatalog(world, rec.itemId);
    const ev = engine.store.emitEvent(
      'world.item.revealed',
      {
        itemId: rec.itemId,
        ...(itemName ? { itemName } : {}),
        ...(rec.zoneId ? { zoneId: rec.zoneId } : {}),
        ...(targetEntity ? { entityId: targetEntity.id } : rec.entityId ? { entityId: rec.entityId } : {}),
        ...(rec.containerId ? { containerId: rec.containerId } : {}),
        quantity,
        spawnId: rec.id,
      },
      {
        actorId,
        visibility: 'public',
        presentation: { channels: ['objective', 'narrator'], priority: 'normal' },
      },
    );
    events.push(ev);
  }

  return { spawnedEntities, revealedItems, events };
}

/**
 * Evaluate conditional spawns on `world.zone.entered` (inline, via world event listener
 * emitting through `ctx.events.emit`) AND register module identity so `runWorldTick`
 * also evaluates them every round.
 */
export function createWorldSpawns(): EngineModule {
  return {
    id: WORLD_SPAWNS_NAMESPACE,
    version: '1.0.0',

    register(ctx) {
      // Do NOT eagerly register an empty namespace default — preserve SEED-0 identity
      // for packs with zero conditional spawns.
      ctx.events.on('world.zone.entered', (event, world) => {
        const state = getWorldSpawnsState(world);
        if (!state) return;
        if (state.pendingEntities.length === 0 && state.pendingItems.length === 0) return;

        const zoneId = typeof event.payload.zoneId === 'string' ? event.payload.zoneId : undefined;
        const actorId = event.actorId || world.playerId;

        for (const rec of state.pendingEntities) {
          if (rec.spawned) continue;
          const entity = world.entities[rec.entityId];
          if (!entity || !world.zones[rec.zoneId]) continue;
          if (!evaluateSpawnCondition(rec.spawnCondition, world, actorId, rec.id).ok) continue;

          entity.zoneId = rec.zoneId;
          rec.spawned = true;
          ctx.events.emit({
            id: '',
            tick: event.tick,
            type: 'world.entity.spawned',
            actorId: entity.id,
            payload: {
              entityId: entity.id,
              ...(entity.name ? { entityName: entity.name } : {}),
              zoneId: rec.zoneId,
              spawnId: rec.id,
            },
            visibility: 'public',
            presentation: { channels: ['objective', 'narrator'], priority: 'high' },
          });
        }

        for (const rec of state.pendingItems) {
          if (rec.revealed) continue;
          if (rec.spawnCondition) {
            if (!evaluateSpawnCondition(rec.spawnCondition, world, actorId, rec.id).ok) continue;
          } else if (rec.hidden) {
            if (rec.zoneId && zoneId !== rec.zoneId) continue;
          }

          const quantity = Math.max(1, Math.floor(rec.quantity || 1));
          const targetEntity = rec.entityId
            ? world.entities[rec.entityId]
            : (!rec.zoneId || zoneId === rec.zoneId ? world.entities[actorId] : undefined);

          if (targetEntity) {
            targetEntity.inventory ??= [];
            for (let q = 0; q < quantity; q++) {
              targetEntity.inventory.push(rec.itemId);
            }
            if (rec.slot) {
              targetEntity.equipment ??= {};
              targetEntity.equipment[rec.slot] = rec.itemId;
            }
          } else if (rec.zoneId && world.zones[rec.zoneId]) {
            const z = world.zones[rec.zoneId]!;
            z.interactables ??= [];
            if (!z.interactables.includes(rec.itemId)) z.interactables.push(rec.itemId);
          }

          rec.revealed = true;
          const itemName = itemNameFromCatalog(world, rec.itemId);
          ctx.events.emit({
            id: '',
            tick: event.tick,
            type: 'world.item.revealed',
            actorId,
            payload: {
              itemId: rec.itemId,
              ...(itemName ? { itemName } : {}),
              ...(rec.zoneId ? { zoneId: rec.zoneId } : {}),
              ...(targetEntity ? { entityId: targetEntity.id } : rec.entityId ? { entityId: rec.entityId } : {}),
              ...(rec.containerId ? { containerId: rec.containerId } : {}),
              quantity,
              spawnId: rec.id,
            },
            visibility: 'public',
            presentation: { channels: ['objective', 'narrator'], priority: 'normal' },
          });
        }
      });
    },
  };
}

function ingestWorldSpawnsState(
  engine: Engine,
  data: Record<string, unknown>,
): ChannelReport {
  const errors: NonNullable<ChannelReport['errors']> = [];
  const dropped: NonNullable<ChannelReport['dropped']> = [];
  const validEntities: PendingEntitySpawnRecord[] = [];
  const validItems: PendingItemSpawnRecord[] = [];

  if (data.pendingEntities !== undefined) {
    if (!Array.isArray(data.pendingEntities)) {
      errors.push({
        path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingEntities`,
        message: 'must be an array of PendingEntitySpawnRecord objects.',
      });
    } else {
      for (let i = 0; i < data.pendingEntities.length; i++) {
        const raw = data.pendingEntities[i];
        if (
          !isRecord(raw) ||
          typeof raw.id !== 'string' || raw.id.length === 0 ||
          typeof raw.entityId !== 'string' || raw.entityId.length === 0 ||
          typeof raw.zoneId !== 'string' || raw.zoneId.length === 0
        ) {
          errors.push({
            path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingEntities[${i}]`,
            message: 'must include non-empty string id, entityId, and zoneId.',
          });
          continue;
        }
        const cond = normalizeCondition(raw.spawnCondition);
        if (!cond) {
          dropped.push({
            path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingEntities[${i}].spawnCondition`,
            reason: 'needs-module-vocabulary',
            detail: `pending entity spawn "${raw.id}" has a malformed spawnCondition and was skipped.`,
          });
          continue;
        }
        const unsupportedReason = validateSpawnCondition(cond);
        if (unsupportedReason) {
          dropped.push({
            path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingEntities[${i}].spawnCondition`,
            reason: 'needs-module-vocabulary',
            detail: `pending entity spawn "${raw.id}" uses unsupported spawnCondition "${cond.type}": ${unsupportedReason}`,
          });
          continue;
        }
        validEntities.push({
          id: raw.id,
          entityId: raw.entityId,
          zoneId: raw.zoneId,
          spawnCondition: cond,
          spawned: raw.spawned === true,
        });
      }
    }
  }

  if (data.pendingItems !== undefined) {
    if (!Array.isArray(data.pendingItems)) {
      errors.push({
        path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingItems`,
        message: 'must be an array of PendingItemSpawnRecord objects.',
      });
    } else {
      for (let i = 0; i < data.pendingItems.length; i++) {
        const raw = data.pendingItems[i];
        if (
          !isRecord(raw) ||
          typeof raw.id !== 'string' || raw.id.length === 0 ||
          typeof raw.itemId !== 'string' || raw.itemId.length === 0
        ) {
          errors.push({
            path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingItems[${i}]`,
            message: 'must include non-empty string id and itemId.',
          });
          continue;
        }
        let cond: ConditionSpecLike | undefined;
        if (raw.spawnCondition !== undefined) {
          cond = normalizeCondition(raw.spawnCondition);
          if (!cond) {
            dropped.push({
              path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingItems[${i}].spawnCondition`,
              reason: 'needs-module-vocabulary',
              detail: `pending item spawn "${raw.id}" has a malformed spawnCondition and was skipped.`,
            });
            continue;
          }
          const unsupportedReason = validateSpawnCondition(cond);
          if (unsupportedReason) {
            dropped.push({
              path: `pack.${WORLD_SPAWNS_NAMESPACE}.pendingItems[${i}].spawnCondition`,
              reason: 'needs-module-vocabulary',
              detail: `pending item spawn "${raw.id}" uses unsupported spawnCondition "${cond.type}": ${unsupportedReason}`,
            });
            continue;
          }
        }
        const quantity = typeof raw.quantity === 'number' && Number.isFinite(raw.quantity) && raw.quantity > 0
          ? Math.floor(raw.quantity)
          : 1;
        const zoneId = typeof raw.zoneId === 'string' && raw.zoneId.length > 0 ? raw.zoneId : undefined;
        const containerId = typeof raw.containerId === 'string' && raw.containerId.length > 0 ? raw.containerId : undefined;
        const entityId = typeof raw.entityId === 'string' && raw.entityId.length > 0 ? raw.entityId : undefined;
        const slot = typeof raw.slot === 'string' && raw.slot.length > 0 ? raw.slot : undefined;
        validItems.push({
          id: raw.id,
          itemId: raw.itemId,
          ...(zoneId ? { zoneId } : {}),
          ...(containerId ? { containerId } : {}),
          ...(entityId ? { entityId } : {}),
          quantity,
          ...(slot ? { slot } : {}),
          ...(raw.hidden === true ? { hidden: true } : {}),
          ...(cond ? { spawnCondition: cond } : {}),
          revealed: raw.revealed === true,
        });
      }
    }
  }

  // SEED-0 preservation: leave world.modules['world-spawns'] untouched when nothing valid is added.
  if (validEntities.length === 0 && validItems.length === 0) {
    return {
      applied: 0,
      ...(dropped.length > 0 ? { dropped } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  const world = engine.store.state;
  const state = ensureWorldSpawnsState(world);
  const existingEntityIds = new Set(state.pendingEntities.map((r) => r.id));
  const existingEntityKeys = new Set(state.pendingEntities.map((r) => pendingEntitySpawnKey(r)));
  const existingItemIds = new Set(state.pendingItems.map((r) => r.id));
  const existingItemKeys = new Set(state.pendingItems.map((r) => pendingItemSpawnKey(r)));

  let applied = 0;
  for (const rec of validEntities) {
    const key = pendingEntitySpawnKey(rec);
    if (!existingEntityIds.has(rec.id) && !existingEntityKeys.has(key)) {
      state.pendingEntities.push(rec);
      existingEntityIds.add(rec.id);
      existingEntityKeys.add(key);
      applied++;
    }
    const entId = rec.entityId;
    if (
      entId !== '__proto__' &&
      entId !== 'constructor' &&
      entId !== 'prototype' &&
      Object.hasOwn(world.entities, entId)
    ) {
      const entity = world.entities[entId];
      if (entity && !rec.spawned && entity.zoneId === rec.zoneId) {
        delete (entity as { zoneId?: string }).zoneId;
      }
    }
  }

  for (const rec of validItems) {
    const key = pendingItemSpawnKey(rec);
    if (!existingItemIds.has(rec.id) && !existingItemKeys.has(key)) {
      state.pendingItems.push(rec);
      existingItemIds.add(rec.id);
      existingItemKeys.add(key);
      applied++;
    }
  }

  return {
    applied,
    ...(dropped.length > 0 ? { dropped } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

/** Optional intake channel for packs routing conditional spawns via `applyContentPack`. */
export function worldSpawnsChannel(): IntakeChannel {
  return {
    key: WORLD_SPAWNS_NAMESPACE,
    apply(engine: Engine, data: unknown): ChannelReport {
      if (!isRecord(data)) {
        return {
          applied: 0,
          errors: [
            {
              path: `pack.${WORLD_SPAWNS_NAMESPACE}`,
              message:
                'must be a WorldSpawnsModuleState ({ pendingEntities, pendingItems }) or ContentPack-like ({ placements, itemPlacements }) object.',
            },
          ],
        };
      }

      const hasStateShape = data.pendingEntities !== undefined || data.pendingItems !== undefined;
      const hasPackShape = data.placements !== undefined || data.itemPlacements !== undefined;

      let applied = 0;
      const dropped: NonNullable<ChannelReport['dropped']> = [];
      const errors: NonNullable<ChannelReport['errors']> = [];

      if (hasStateShape) {
        const stateReport = ingestWorldSpawnsState(engine, data);
        applied += stateReport.applied;
        if (stateReport.dropped) dropped.push(...stateReport.dropped);
        if (stateReport.errors) errors.push(...stateReport.errors);
      }

      if (hasPackShape) {
        const packReport = registerConditionalSpawns(engine, data as unknown as ContentPack);
        applied += packReport.pendingEntities + packReport.pendingItems;
        if (packReport.dropped.length > 0) dropped.push(...packReport.dropped);
      }

      return {
        applied,
        ...(dropped.length > 0 ? { dropped } : {}),
        ...(errors.length > 0 ? { errors } : {}),
      };
    },
  };
}
