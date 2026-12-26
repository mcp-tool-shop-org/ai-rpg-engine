// world-binding.ts — per-Engine / per-WorldState binding registry (F-f6f19bc8).
//
// Modules frequently hold non-serializable config or content tables alongside a
// WorldState (encounter tables, quest defs, presentation rules, decay configs,
// tickEffects, combat intent configs). Binding only inside a `registerNamespace`
// factory misses whenever `store.state` is replaced without re-initializing
// already-present namespaces — specifically `Engine.deserialize()`, CLI
// `restoreSessionFromSave()` (`rebindStore`), and `Engine.preview()`.
//
// WorldBindingRegistry keeps a fast O(1) `WeakMap<WorldState, T>` cache backed
// by `WeakRef<ModuleRegistrationContext>` entries bound at `register(ctx)` /
// `init(ctx)`. On a WeakMap miss, it checks live registered contexts via
// `ctx.getWorld?.() === world` (exact object identity on this Engine's active
// store), re-caches into the WeakMap, and prunes GC'd contexts automatically —
// giving strict per-Engine isolation across deserialize, rebindStore, and
// preview with zero memory leaks and zero cross-engine contamination.

import type { ModuleRegistrationContext, WorldState } from '@ai-rpg-engine/core';

type ActiveBinding<T> = {
  ctxRef: WeakRef<ModuleRegistrationContext>;
  value: T;
};

export class WorldBindingRegistry<T> {
  private readonly byWorld = new WeakMap<WorldState, T>();
  private readonly deletedWorlds = new WeakSet<WorldState>();
  private readonly active = new Set<ActiveBinding<T>>();

  /** Bind `value` to a module's registration context (and its current world, if present). Returns an unbind cleanup for `teardown()`. */
  bind(ctx: ModuleRegistrationContext, value: T): () => void {
    if (this.active.size > 32) {
      this.pruneDead();
    }
    const world = ctx.getWorld?.();
    if (world) {
      this.setWorld(world, value);
    }
    const record: ActiveBinding<T> = { ctxRef: new WeakRef(ctx), value };
    this.active.add(record);
    return () => {
      this.active.delete(record);
    };
  }

  /** Explicitly bind `value` to a specific `WorldState` (clears any prior deletion mark). */
  setWorld(world: WorldState, value: T): void {
    this.deletedWorlds.delete(world);
    this.byWorld.set(world, value);
  }

  /** Explicitly remove a world's binding so lookups return `undefined` without re-resolving from context. */
  deleteWorld(world: WorldState): void {
    this.byWorld.delete(world);
    this.deletedWorlds.add(world);
  }

  /** Whether `world` was explicitly deleted via `deleteWorld`. */
  isDeleted(world: WorldState): boolean {
    return this.deletedWorlds.has(world);
  }

  /** Look up the bound value for `world`, re-binding via `ctx.getWorld()` on store replacement. */
  get(world: WorldState): T | undefined {
    if (this.deletedWorlds.has(world)) return undefined;
    const cached = this.byWorld.get(world);
    if (cached !== undefined) return cached;

    for (const record of this.active) {
      const ctx = record.ctxRef.deref();
      if (!ctx) {
        this.active.delete(record);
        continue;
      }
      if (ctx.getWorld?.() === world) {
        this.byWorld.set(world, record.value);
        return record.value;
      }
    }
    return undefined;
  }

  has(world: WorldState): boolean {
    return this.get(world) !== undefined;
  }

  private pruneDead(): void {
    for (const record of this.active) {
      if (!record.ctxRef.deref()) {
        this.active.delete(record);
      }
    }
  }
}
