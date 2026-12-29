// status-core — apply, remove, expire, stack statuses

import type {
  EngineModule,
  ResolvedEvent,
  WorldState,
  AppliedStatus,
  EntityState,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { genId } from '@ai-rpg-engine/core';
import { PERIODIC_KEYS, processPeriodicStatuses, processStatusTriggers, makeProcContext } from './status-effects.js';

export const statusCore: EngineModule = {
  id: 'status-core',
  version: '0.1.0',

  register(ctx) {
    // One game tick == one resolved action (the engine advances the tick counter
    // after each action), so 'action.resolved' is the per-tick hook. We run the
    // periodic (DoT/HoT) pass FIRST so a lethal tick records its damage + defeat
    // before tick-based expirations clean up the now-finished instances.
    //
    // This is purely additive: only statuses carrying periodic bookkeeping in
    // `data` (the new opt-in fields) do anything here, so no existing content
    // changes behaviour. Periodic events are emitted via the same recordEvent
    // choke point as every other status event (deterministic ids, eventLog).
    ctx.events.on('action.resolved', (_event: ResolvedEvent, world: WorldState) => {
      const tick = world.meta.tick;

      // Reactive status triggers (thorns / reflect). React to THIS action's own
      // damage events, snapshotted BEFORE the periodic pass emits more. Periodic
      // DoT now emits combat.damage.applied and runs processStatusTriggers inside
      // processPeriodicStatuses (F-b000f36d), so this seed stays action-damage
      // only and does not double-fire. processStatusTriggers drains the full
      // reflect chain internally (dedup set + PROC_DEPTH_LIMIT fiat halt).
      // Purely additive: an entity with no matching `triggers` produces zero
      // reactions. Driven off action.resolved (not off damage events themselves),
      // so trigger-produced events cannot re-enter this hook this tick.
      const seedDamage = collectCurrentTickSeedDamage(world.eventLog, tick);
      if (seedDamage.length > 0) {
        const procCtx = makeProcContext();
        for (const dmg of seedDamage) {
          for (const ev of processStatusTriggers(dmg, world, procCtx, tick)) ctx.events.emit(ev);
        }
      }

      const periodicEvents = processPeriodicStatuses(world, tick);
      for (const ev of periodicEvents) ctx.events.emit(ev);
      processExpirations(world, ctx);
    });
  },
};

/**
 * Collect action-damage seed events for `tick` using a bounded backward tail
 * scan of `world.eventLog`. Because `WorldStore.recordEvent()` appends
 * synchronously with monotonic non-decreasing ticks (matching
 * `hasEncounterClearedThisTick` in `engagement-core.ts`), walking backward
 * until `entry.tick < tick` inspects only the current tick's tail segment
 * instead of scanning full campaign history from index 0.
 *
 * Snapshots matches into a fresh array in chronological order up to the
 * pre-emit log length so trigger-emitted damage events cannot re-enter this
 * pass, and stops on `entry.tick < tick` (rather than `!==`) so synthetic
 * future-tick entries cannot prematurely truncate the scan.
 */
function collectCurrentTickSeedDamage(
  eventLog: readonly ResolvedEvent[],
  tick: number,
): ResolvedEvent[] {
  const end = eventLog.length;
  if (end === 0) return [];

  let start = end;
  while (start > 0) {
    const entry = eventLog[start - 1];
    if (entry.tick < tick) break;
    start--;
  }

  const seedDamage: ResolvedEvent[] = [];
  for (let i = start; i < end; i++) {
    const e = eventLog[i];
    if (
      e.tick === tick &&
      (e.type === 'combat.damage.applied' || e.type === 'ability.damage.applied') &&
      // Hazard / periodic pulses already ran processStatusTriggers at
      // writeHp or inside processPeriodicStatuses. World-tick pulses
      // share this tick number with the next action.resolved (F-7793de81).
      e.payload?.cause !== 'hazard' &&
      e.payload?.cause !== 'status-periodic'
    ) {
      seedDamage.push(e);
    }
  }
  return seedDamage;
}

/**
 * Deterministic AppliedStatus id when no WorldState is available to draw from
 * the per-instance counter. The id only needs to be unique within one entity's
 * status list (its sole use is the expiry-filter dedup in processExpirations),
 * and an entity holds at most one entry per statusId — so this is collision-free
 * and reproducible across same-seed runs. Used as the back-compat path for
 * callers that have not yet been threaded a `world` (see applyStatus).
 */
function deriveStatusId(entity: EntityState, statusId: string, tick: number): string {
  return `status_${entity.id}_${statusId}_${tick}`;
}

/**
 * For periodic (DoT/HoT) statuses, freeze the magnitude at apply-tick and record
 * the duration in ticks, both inside `AppliedStatus.data` (a ScalarValue record)
 * so the core AppliedStatus type stays untouched. "Snapshot" semantics (design-lock
 * finding 3): the DoT/HoT magnitude is captured once at application and not
 * recomputed live, so a later change to the source's stats or the definition does
 * not retroactively alter ticks already scheduled.
 *
 *  - If `data.periodicKind` is set and `data.snapshotAmount` is absent, copy
 *    `data.amount` → `data.snapshotAmount` (the captured magnitude).
 *  - If a `duration` is given, record it as `data.durationTicks` so the periodic
 *    engine can compute expiry without depending on `expiresAtTick`.
 *
 * A non-periodic status (no `periodicKind`) is returned unchanged — back-compat:
 * existing callers that pass plain `data` (or none) see identical behaviour.
 */
function withPeriodicSnapshot(
  data: Record<string, ScalarValue> | undefined,
  duration: number | undefined,
): Record<string, ScalarValue> | undefined {
  if (!data || typeof data[PERIODIC_KEYS.KIND] !== 'string') return data;
  const next: Record<string, ScalarValue> = { ...data };
  if (next[PERIODIC_KEYS.SNAPSHOT] === undefined && typeof next[PERIODIC_KEYS.AMOUNT] === 'number') {
    next[PERIODIC_KEYS.SNAPSHOT] = next[PERIODIC_KEYS.AMOUNT];
  }
  if (duration !== undefined && next[PERIODIC_KEYS.DURATION] === undefined) {
    next[PERIODIC_KEYS.DURATION] = duration;
  }
  return next;
}

/**
 * Refresh / at-max-stack fall-through: move expiry AND restart the periodic
 * clock (F-09c95e49). processPeriodicStatuses prefers frozen data.durationTicks
 * over the expiresAtTick window and expires at (tick - appliedAtTick) >= that
 * snapshot, so extending expiresAtTick alone cannot recast a DoT or keep a
 * per-turn hazard pulsing for the authored durationTicks.
 *
 * Non-periodic instances still only need expiresAtTick; appliedAtTick is
 * reset with it so any later periodic bookkeeping sees a coherent window.
 */
function restartPeriodicClock(existing: AppliedStatus, tick: number, duration: number): void {
  existing.expiresAtTick = tick + duration;
  existing.appliedAtTick = tick;
  if (existing.data && typeof existing.data[PERIODIC_KEYS.KIND] === 'string') {
    existing.data = {
      ...existing.data,
      [PERIODIC_KEYS.DURATION]: duration,
      // F-f7a9f8e7: this recast IS the standing pulse. processPeriodicStatuses
      // must not skip elapsed===0 on a turn-end instance restarted onto this tick.
      [PERIODIC_KEYS.CLOCK_RESTARTED]: tick,
    };
  }
}

/**
 * Apply a status to an entity. Returns the event to record.
 *
 * `world` is optional: when provided, the AppliedStatus id is minted from the
 * per-instance deterministic counter (genId) — preferred, and what keeps status
 * ids byte-identical across same-seed runs and save/load. When omitted (legacy
 * call sites not yet threaded), a deterministic id is derived from the entity +
 * statusId + tick instead. The deprecated global nextId() is never used.
 */
export function applyStatus(
  entity: EntityState,
  statusId: string,
  tick: number,
  options?: {
    stacking?: 'replace' | 'stack' | 'refresh';
    maxStacks?: number;
    duration?: number;
    sourceId?: string;
    data?: Record<string, import('@ai-rpg-engine/core').ScalarValue>;
  },
  world?: WorldState,
): ResolvedEvent {
  const stacking = options?.stacking ?? 'replace';
  const existing = entity.statuses.find(s => s.statusId === statusId);

  if (existing) {
    switch (stacking) {
      case 'stack': {
        const max = options?.maxStacks ?? 99;
        if ((existing.stacks ?? 1) < max) {
          existing.stacks = (existing.stacks ?? 1) + 1;
          return makeStatusEvent('status.stacked', entity.id, statusId, tick, {
            stacks: existing.stacks,
          });
        }
        // At max stacks, just refresh. `!== undefined` (not truthiness): a
        // duration of 0 means "expires now", only undefined means "no expiry" (M5).
        if (options?.duration !== undefined) {
          restartPeriodicClock(existing, tick, options.duration);
        }
        return makeStatusEvent('status.stacked', entity.id, statusId, tick, {
          stacks: existing.stacks ?? 1,
          atMax: true,
        });
      }
      case 'refresh': {
        // `!== undefined` (not truthiness): duration 0 refreshes the expiry to
        // the current tick; only undefined leaves the expiry untouched (M5).
        if (options?.duration !== undefined) {
          restartPeriodicClock(existing, tick, options.duration);
        }
        return makeStatusEvent('status.applied', entity.id, statusId, tick, {
          refreshed: true,
        });
      }
      case 'replace':
      default: {
        // Remove old, add new
        entity.statuses = entity.statuses.filter(s => s.statusId !== statusId);
        break;
      }
    }
  }

  const applied: AppliedStatus = {
    id: world ? genId(world, 'status') : deriveStatusId(entity, statusId, tick),
    statusId,
    stacks: 1,
    sourceId: options?.sourceId,
    appliedAtTick: tick,
    // `!== undefined` (not truthiness): duration 0 expires at the CURRENT tick,
    // it is not "permanent". Only an absent duration means no expiry (M5).
    expiresAtTick: options?.duration !== undefined ? tick + options.duration : undefined,
    data: withPeriodicSnapshot(options?.data, options?.duration),
  };

  entity.statuses.push(applied);

  return makeStatusEvent('status.applied', entity.id, statusId, tick, {
    stacks: 1,
    expiresAtTick: applied.expiresAtTick,
  });
}

/** Remove a status from an entity. Returns the event to record. */
export function removeStatus(
  entity: EntityState,
  statusId: string,
  tick: number,
): ResolvedEvent | null {
  const idx = entity.statuses.findIndex(s => s.statusId === statusId);
  if (idx === -1) return null;

  entity.statuses.splice(idx, 1);

  return makeStatusEvent('status.removed', entity.id, statusId, tick, {});
}

/** Check if an entity has a specific status */
export function hasStatus(entity: EntityState, statusId: string): boolean {
  return entity.statuses.some(s => s.statusId === statusId);
}

/** Get status stacks for an entity */
export function getStatusStacks(entity: EntityState, statusId: string): number {
  return entity.statuses.find(s => s.statusId === statusId)?.stacks ?? 0;
}

function processExpirations(
  world: WorldState,
  ctx: import('@ai-rpg-engine/core').ModuleRegistrationContext,
): void {
  const tick = world.meta.tick;
  for (const entity of Object.values(world.entities)) {
    const expired = entity.statuses.filter(s => s.expiresAtTick !== undefined && s.expiresAtTick <= tick);
    for (const status of expired) {
      entity.statuses = entity.statuses.filter(s => s.id !== status.id);
      const event = makeStatusEvent('status.expired', entity.id, status.statusId, tick, {
        stacks: status.stacks,
      });
      ctx.events.emit(event);
    }
  }
}

function makeStatusEvent(
  type: string,
  entityId: string,
  statusId: string,
  tick: number,
  payload: Record<string, unknown>,
): ResolvedEvent {
  // id: '' — every consumer of these events records them via store.recordEvent
  // (verb handlers return them → ActionDispatcher records each; processExpirations
  // emits via ctx.events.emit → recordEvent). recordEvent assigns a deterministic
  // per-instance id when the id is empty, so the global nextId() is not needed.
  return {
    id: '',
    tick,
    type,
    actorId: entityId,
    payload: { statusId, ...payload },
    tags: ['status'],
  };
}
