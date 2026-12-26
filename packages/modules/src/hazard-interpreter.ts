// hazard-interpreter.ts — typed hazards as DATA (C3/P3).
//
// ⚠ THE SHARPEST MEASUREMENT IN THE WHOLE ARC, and this file is its repair.
//
// C0 §3.2 swept one zone field two ways across all twelve shipped worlds: adding
// `'unstable floor'` — which starter-fantasy's closure matches at setup.ts:137 —
// moved the simulation. Adding `'loose cobbles'` — which no closure anywhere
// references — moved NOTHING, in any world. The conclusion:
//
//   "Hazard strings carry no engine semantics; their meaning is JavaScript the
//    pack ships. A data-only JSON export ships no closures, so the one
//    rule-bearing zone field the lane transports faithfully still arrives inert."
//
// C1 re-confirmed it on CONVERTED content in both directions and refused to paper
// over it. C0 §9 called typed hazards "the highest-value single item, because it
// closes a structural hole rather than a wire hole: today hazard meaning lives in
// pack closures, so NO data format can express it."
//
// This is that format's interpreter. `'loose cobbles'` as a typed HazardSpec moves
// the simulation with no pack code — and `'loose cobbles'` as a bare STRING stays
// exactly as inert as C0 measured it, deliberately, because that contrast IS the
// finding and losing it would cost more than the fix is worth.
//
// ── Two structural facts that shaped the design ──────────────────────────────
//
// 1. NAME COLLISION, resolved. `environment-core` already exports a type called
//    `HazardDefinition` whose `condition`/`effect` are CLOSURES. World Forge
//    exports a type called `HazardDefinition` that is DATA. Two different things
//    under one name across a wire is how a silent divergence starts, so the wire
//    type is `HazardSpec` (in content-schema) and the closure type keeps its name.
//    The interpreter converts spec → closure shape, which means the data path and
//    the code path SHARE ONE EXECUTION SITE (`checkHazard`) rather than running
//    two engines side by side.
//
// 2. NOT ROUTABLE POST-BOOT VIA CONFIG — measured, not assumed.
//    `createEnvironmentCore(config)` closure-captures `config.hazards` and
//    registers one event listener PER HAZARD inside `register()`. So a post-boot
//    write cannot add a listener: the same structural class as
//    `progressionTrees`, which C1 measured and reported rather than pretending.
//    The fix is the pattern `encounter-spawn` already proved — a module-side
//    registry keyed by `world.meta.gameId`, consulted at trigger time by ONE
//    listener registered at construction. A registration after boot is therefore
//    seen by every later trigger, which is what makes the intake channel real.
//
// ── The escape hatch stays ───────────────────────────────────────────────────
//
// OpenRA's mature endpoint (RG-C1 Lane 1) is data-by-default with a DECLARED code
// escape hatch in one manifest. Pack-supplied hazard closures still work, exactly
// as before; typed hazards are the default, and the closure path is the declared
// hatch for meaning the closed vocabulary cannot express.

import type { Engine, EntityState, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';
import { applyStatus, hasStatus } from './status-core.js';
import { makeProcContext, PERIODIC_KEYS, processStatusTriggers } from './status-effects.js';
import {
  applyCompactionToCursor,
  latestCompactedEventId,
  syncCursorWithCompactions,
} from './event-cursor.js';

// --- The closed effect vocabulary (mirrors world-forge's HazardEffect) -------

export type HazardEffectSpec =
  | {
      kind: 'damage';
      amount: number;
      amountIsPercentMaxHp?: boolean;
      tickOn: 'turn-start' | 'turn-end';
      durationTicks?: number;
    }
  | { kind: 'status'; statusId: string; chance: number; stacking: 'refresh' | 'stack' | 'ignore' }
  | { kind: 'instakill' }
  | { kind: 'ignite'; igniteChance: number };

export type HazardSpec = {
  id: string;
  name: string;
  effects: HazardEffectSpec[];
  trigger: 'on-enter' | 'per-turn' | 'on-exit' | 'timed';
  moveCostDelta?: number;
  passable?: 'yes' | 'flying-only' | 'never';
  blocksVision?: boolean;
  weatherConditions?: string[];
  immuneTags?: string[];
  tags: string[];
};

/**
 * ⚠ THE SYSTEM-WIDE COMPOSITION CAP (RG-C1 Lane 2; Churchill et al.,
 * arXiv:1904.09828 — composition of individually-bounded effects is Turing
 * complete, so the bound must be on the SYSTEM, not the operand).
 *
 * `hazard → status → reactive trigger → hazard` is a real cycle: status-core runs
 * reactive triggers on damage, and a triggered effect can re-enter a zone check.
 * `status-effects.ts` already ships a `PROC_DEPTH_LIMIT` with a fiat halt for
 * exactly this shape; this is the same idiom for the same reason, exported so a
 * test pins the threshold rather than a magic number.
 *
 * A cap with no test that REACHES it is a cap nobody has measured, so
 * `c3-typed-hazards.test.ts` drives a cycle fixture into it.
 */
export const HAZARD_DEPTH_LIMIT = 4;

/** How a hazard resolution ended, for the report and the tests. */
export type HazardApplication = {
  hazardId: string;
  zoneId: string;
  entityId: string;
  /** Effect kinds that actually executed. */
  applied: string[];
  /** Effect kinds carried but NOT executed, with why. */
  skipped: Array<{ kind: string; reason: string }>;
};

type RegistryEntry = {
  specsById: Map<string, HazardSpec>;
  /** zoneId → hazard ids active there, from `ZoneState.hazardRefs`. */
  byZone: Record<string, string[]>;
  /** Status ids the pack declares, for live resolution. */
  knownStatusIds: Set<string>;
};

const registry = new Map<string, RegistryEntry>();
const worldRegistry = new WeakMap<WorldState, RegistryEntry>();
const engineRegistry = new WeakMap<Engine, RegistryEntry>();
const activeEngineRefs = new Set<WeakRef<Engine>>();
const engineRefByEngine = new WeakMap<Engine, WeakRef<Engine>>();
const deletedWorlds = new WeakSet<WorldState>();
const deletedEngines = new WeakSet<Engine>();

function isEngineTarget(target: Engine | WorldState | string): target is Engine {
  return typeof target === 'object' && target !== null && 'store' in target && typeof (target as Engine).store === 'object';
}

function isWorldStateTarget(target: Engine | WorldState | string): target is WorldState {
  return typeof target === 'object' && target !== null && !isEngineTarget(target);
}

function getActiveModuleWorld(engine: Engine): WorldState | undefined {
  const mm = engine.moduleManager as unknown as { activeStore?: { state?: WorldState } } | undefined;
  return mm?.activeStore?.state;
}

function matchesLiveEngineWorld(engine: Engine, world: WorldState): boolean {
  return engine.store?.state === world || getActiveModuleWorld(engine) === world;
}

function trackActiveEngine(engine: Engine): void {
  if (activeEngineRefs.size > 32) {
    for (const ref of activeEngineRefs) {
      const live = ref.deref();
      if (!live || deletedEngines.has(live)) activeEngineRefs.delete(ref);
    }
  }
  if (!engineRefByEngine.has(engine)) {
    const ref = new WeakRef(engine);
    engineRefByEngine.set(engine, ref);
    activeEngineRefs.add(ref);
  }
}

function untrackActiveEngine(engine: Engine): void {
  const ref = engineRefByEngine.get(engine);
  if (ref) {
    activeEngineRefs.delete(ref);
    engineRefByEngine.delete(engine);
  }
}

function getRegistryEntry(world: WorldState, engine?: Engine): RegistryEntry | undefined {
  if (engine) {
    if (deletedEngines.has(engine)) return undefined;
    const byEngine = engineRegistry.get(engine);
    if (byEngine) {
      // Keep current WorldState in sync across store swaps / Engine.preview (F-f6f19bc8).
      if (!worldRegistry.has(world) && !deletedWorlds.has(world)) {
        worldRegistry.set(world, byEngine);
      }
      return byEngine;
    }
  }
  if (deletedWorlds.has(world)) return undefined;
  const byWorld = worldRegistry.get(world);
  if (byWorld) return byWorld;

  // Resolve Engine-registered typed hazards for WorldState-only callers (such as
  // hazardBlocksEntry) after Engine.deserialize(), rebindStore(), or Engine.preview()
  // replaces the active WorldState (F-6c48c180).
  for (const ref of activeEngineRefs) {
    const liveEngine = ref.deref();
    if (!liveEngine || deletedEngines.has(liveEngine)) {
      activeEngineRefs.delete(ref);
      continue;
    }
    if (matchesLiveEngineWorld(liveEngine, world)) {
      const byEngine = engineRegistry.get(liveEngine);
      if (byEngine) {
        worldRegistry.set(world, byEngine);
        return byEngine;
      }
    }
  }

  return registry.get(world.meta.gameId);
}

/** Exposed for tests: drop a pack's, engine's, or world's registered typed hazards. */
export function unregisterTypedHazards(target: Engine | WorldState | string): void {
  if (isEngineTarget(target)) {
    engineRegistry.delete(target);
    deletedEngines.add(target);
    untrackActiveEngine(target);
    worldRegistry.delete(target.store.state);
    deletedWorlds.add(target.store.state);
    const activeWorld = getActiveModuleWorld(target);
    if (activeWorld && activeWorld !== target.store.state) {
      worldRegistry.delete(activeWorld);
      deletedWorlds.add(activeWorld);
    }
  } else if (isWorldStateTarget(target)) {
    worldRegistry.delete(target);
    deletedWorlds.add(target);
  } else {
    registry.delete(target);
  }
}

/**
 * Register typed hazards for a booted engine or world.
 *
 * Accepts an `Engine` or `WorldState` (preferred — strictly isolated per engine
 * instance, never cross-contaminating sibling worlds sharing a `gameId`, and
 * surviving `store` replacement / `Engine.preview()` when bound to an `Engine`),
 * or a legacy `gameId` string.
 *
 * Merge semantics match `mergeEncounterSpawnContent`: specs are added, an id
 * already registered WINS (code is the more specific authority), and a zone's
 * ref list is REPLACED rather than concatenated so re-ingesting the same pack
 * twice does not double its hazards.
 */
export function registerTypedHazards(
  target: Engine | WorldState | string,
  specs: readonly HazardSpec[],
  byZone: Record<string, string[]>,
  knownStatusIds: readonly string[] = [],
): { skippedIds: string[] } {
  const existing = isEngineTarget(target)
    ? (engineRegistry.get(target) ?? worldRegistry.get(target.store.state))
    : isWorldStateTarget(target)
      ? worldRegistry.get(target)
      : registry.get(target);
  const entry: RegistryEntry = existing ?? {
    specsById: new Map(),
    byZone: {},
    knownStatusIds: new Set(),
  };
  const skippedIds: string[] = [];
  for (const spec of specs) {
    if (entry.specsById.has(spec.id)) {
      skippedIds.push(spec.id);
      continue;
    }
    entry.specsById.set(spec.id, spec);
  }
  for (const [zoneId, ids] of Object.entries(byZone)) entry.byZone[zoneId] = [...ids];
  for (const id of knownStatusIds) entry.knownStatusIds.add(id);
  if (isEngineTarget(target)) {
    deletedEngines.delete(target);
    deletedWorlds.delete(target.store.state);
    engineRegistry.set(target, entry);
    worldRegistry.set(target.store.state, entry);
    const activeWorld = getActiveModuleWorld(target);
    if (activeWorld && activeWorld !== target.store.state) {
      deletedWorlds.delete(activeWorld);
      worldRegistry.set(activeWorld, entry);
    }
    trackActiveEngine(target);
  } else if (isWorldStateTarget(target)) {
    deletedWorlds.delete(target);
    worldRegistry.set(target, entry);
  } else {
    registry.set(target, entry);
  }
  return { skippedIds };
}

export function getTypedHazardsForZone(world: WorldState, zoneId: string, engine?: Engine): HazardSpec[] {
  const entry = getRegistryEntry(world, engine);
  if (!entry) return [];
  return (entry.byZone[zoneId] ?? [])
    .map((id) => entry.specsById.get(id))
    .filter((s): s is HazardSpec => s !== undefined);
}

// --- Gating -----------------------------------------------------------------

/** Immunity: any matching tag on the entity exempts it entirely. */
function isImmune(spec: HazardSpec, entity: EntityState): boolean {
  if (!spec.immuneTags || spec.immuneTags.length === 0) return false;
  return spec.immuneTags.some((t) => entity.tags.includes(t));
}

/**
 * Weather gating. A hazard with `weatherConditions` is active only under one of
 * them.
 *
 * ⚠ NO WEATHER SOURCE EXISTS in this engine — measured, like the gate operands in
 * C3/P2. `world.globals.weather` is the convention this reads, and when nothing
 * sets it the hazard is treated as ACTIVE and the caller reports the gate
 * UNEVALUABLE. Fail-OPEN here, unlike a gate's fail-closed, and deliberately: a
 * hazard that silently stops existing is a floor the player walks over safely by
 * accident, which is worse than one that fires when it should not — and either way
 * it is REPORTED rather than guessed at silently.
 */
function weatherAllows(spec: HazardSpec, world: WorldState): { active: boolean; evaluable: boolean } {
  if (!spec.weatherConditions || spec.weatherConditions.length === 0) {
    return { active: true, evaluable: true };
  }
  const current = world.globals['weather'];
  if (typeof current !== 'string' || current.length === 0) {
    return { active: true, evaluable: false };
  }
  return { active: spec.weatherConditions.includes(current), evaluable: true };
}

/**
 * Whether a hazard blocks entry, for traversal-core.
 *
 * `never` refuses outright; `flying-only` refuses unless the actor carries a
 * flight tag. This shares the move handler's refusal path with entry gates — one
 * refusal mechanism, two reasons — rather than inventing a second way to say no.
 */
export function hazardBlocksEntry(
  world: WorldState,
  zoneId: string,
  entity: EntityState,
): { blocked: boolean; hazardName?: string; reason?: string } {
  for (const spec of getTypedHazardsForZone(world, zoneId)) {
    if (isImmune(spec, entity)) continue;
    if (!weatherAllows(spec, world).active) continue;
    if (spec.passable === 'never') {
      return { blocked: true, hazardName: spec.name, reason: `${spec.name} makes this impassable.` };
    }
    if (spec.passable === 'flying-only' && !entity.tags.some((t) => t === 'flying' || t === 'flight')) {
      return { blocked: true, hazardName: spec.name, reason: `${spec.name} can only be crossed in flight.` };
    }
  }
  return { blocked: false };
}

// --- The interpreter --------------------------------------------------------

/** Per-world recursion guard, keyed by worldId. The system-wide cap. */
const depthByWorld = new Map<string, number>();

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Apply every typed hazard in `zoneId` to `entity`, executing the closed effect
 * union as DATA.
 *
 * Returns the events to record plus a per-hazard report of what executed and what
 * was carried-but-skipped. The report is not decoration: an effect that silently
 * does nothing is the failure mode this whole file exists to end, so every skip
 * is named.
 */
export function applyTypedHazards(
  engine: Engine,
  zoneId: string,
  entity: EntityState,
  trigger: HazardSpec['trigger'],
): { events: ResolvedEvent[]; applications: HazardApplication[] } {
  const world = engine.store.state;
  const worldId = world.meta.worldId;
  const depth = depthByWorld.get(worldId) ?? 0;

  const events: ResolvedEvent[] = [];
  const applications: HazardApplication[] = [];

  // Corpses do not take per-turn/timed/on-enter hits. writeHp on hp already 0
  // still emitted combat.damage.applied every round, and applyStatus refresh
  // restarted the periodic clock (F-09c95e49) so a body in steam never
  // reached elapsed>=duration (F-fb21bb60). processPeriodicStatuses already
  // skips pulses on hp<=0 and still expires by elapsed.
  if ((entity.resources.hp ?? 0) <= 0) {
    return { events, applications };
  }

  // ⚠ THE FIAT HALT. Past the cap we stop, and we stop LOUDLY — a silent halt
  // would make a runaway cycle look like a hazard that simply did not fire.
  if (depth >= HAZARD_DEPTH_LIMIT) {
    engine.store.emitEvent(
      'hazard.depth.exceeded',
      { zoneId, entityId: entity.id, limit: HAZARD_DEPTH_LIMIT },
      { visibility: 'hidden' },
    );
    return { events, applications };
  }

  const specs = getTypedHazardsForZone(world, zoneId, engine).filter((s) => s.trigger === trigger);
  if (specs.length === 0) return { events, applications };

  depthByWorld.set(worldId, depth + 1);
  try {
    for (const spec of specs) {
      const applied: string[] = [];
      const skipped: HazardApplication['skipped'] = [];

      if (isImmune(spec, entity)) {
        skipped.push({ kind: 'all', reason: `entity carries an immunity tag (${spec.immuneTags!.join(', ')})` });
        applications.push({ hazardId: spec.id, zoneId, entityId: entity.id, applied, skipped });
        continue;
      }
      const weather = weatherAllows(spec, world);
      if (!weather.active) {
        skipped.push({ kind: 'all', reason: `weather is not one of ${spec.weatherConditions!.join(', ')}` });
        applications.push({ hazardId: spec.id, zoneId, entityId: entity.id, applied, skipped });
        continue;
      }
      if (!weather.evaluable) {
        skipped.push({
          kind: 'weather-gate',
          reason: 'no weather source in this engine — the hazard is treated as ACTIVE and the gate is unevaluated',
        });
      }

      // Carried, and honestly inert: there is no move-cost economy to spend into.
      if (spec.moveCostDelta !== undefined) {
        skipped.push({ kind: 'moveCostDelta', reason: 'the engine has no movement-cost economy; carried and not enforced' });
      }
      if (spec.blocksVision) {
        skipped.push({ kind: 'blocksVision', reason: 'no perception reader consumes a per-zone vision block yet; carried and not enforced' });
      }

      // Re-fetch per spec so a prior spec's addEntity clone cannot leak in.
      let live = engine.store.getEntity(entity.id);
      if (!live) break;

      const recordStatus = (ev: ResolvedEvent): void => {
        engine.store.recordEvent(ev);
        events.push(ev);
      };

      // Shared across this spec's HP writes so a walker hit by two effects
      // in one pass still dedups reactive signatures the way status-core's
      // per-tick ProcContext does.
      const procCtx = makeProcContext();
      const hazardActor = { actorId: spec.id, causedBy: spec.id };

      const writeHp = (after: number, amount: number, extra: Record<string, unknown> = {}): boolean => {
        if (!live) return false;
        const current = live;
        const before = num(current.resources.hp);
        // addEntity structuredClones — keep the write on that path so the
        // HAZARD_DEPTH_LIMIT cycle fixture (which hooks addEntity) still
        // reaches the cap, then RE-FETCH so a later status/ignite arm cannot
        // mutate the discarded pre-clone.
        engine.store.addEntity({ ...current, resources: { ...current.resources, hp: after } });
        const next = engine.store.getEntity(entity.id);
        if (!next) return false;
        live = next;
        engine.store.emitEvent(
          'hazard.damage.applied',
          { hazardId: spec.id, hazardName: spec.name, zoneId, entityId: live.id, amount, currentHp: after, ...extra },
          {
            ...hazardActor,
            visibility: 'public',
            presentation: { channels: ['narrator'], priority: extra.instakill ? 'critical' : 'high' },
          },
        );
        // Match attackHandler's sibling events so combat.damage.applied
        // consumers (status-core reactive seed, cognition morale, combat-
        // resources take-damage) and HP-bar resource.changed listeners see
        // swamp/acid/gas hits. actorId is the hazard spec — never the
        // victim, never omitted — so quest-core's non-player gate fires.
        const damageEvent = engine.store.emitEvent(
          'combat.damage.applied',
          {
            attackerId: spec.id,
            targetId: live.id,
            damage: amount,
            amount,
            previousHp: before,
            currentHp: after,
            cause: 'hazard',
            hazardId: spec.id,
          },
          {
            ...hazardActor,
            targetIds: [live.id],
            presentation: {
              channels: ['objective'],
              priority: extra.instakill ? 'critical' : 'high',
              soundCues: extra.instakill ? undefined : ['combat.hit'],
            },
          },
        );
        engine.store.emitEvent(
          'resource.changed',
          {
            entityId: live.id,
            resource: 'hp',
            previous: before,
            current: after,
            delta: after - before,
            cause: 'hazard',
          },
          { ...hazardActor, targetIds: [live.id] },
        );
        // Hazards run after action.resolved, so status-core's tick seed
        // already missed this hit. Process reactive triggers here so a
        // combat.damage.applied status actually fires on this swamp step.
        for (const ev of processStatusTriggers(damageEvent, engine.store.state, procCtx, world.meta.tick)) {
          engine.store.recordEvent(ev);
          events.push(ev);
        }
        // Same choke point attackHandler uses: hp crossing 0 emits
        // combat.entity.defeated so defeat-fallout / companion combat-lost /
        // chronicle consumers all fire. Instakill of a living entity always
        // satisfies after===0 && before>0.
        if (after === 0 && before > 0) {
          engine.store.emitEvent(
            'combat.entity.defeated',
            {
              entityId: live.id,
              entityName: live.name,
              defeatedBy: spec.id,
              defeatedByName: spec.name,
              defeatZoneId: zoneId,
              wasInterceptor: false,
            },
            {
              ...hazardActor,
              targetIds: [live.id],
              presentation: {
                channels: ['objective', 'narrator'],
                priority: 'critical',
                soundCues: ['combat.defeat'],
              },
            },
          );
        }
        return true;
      };

      for (const effect of spec.effects) {
        if (!live) break;
        switch (effect.kind) {
          case 'damage': {
            const maxHp = num(live.resources.maxHp, num(live.resources.hp));
            const raw = effect.amountIsPercentMaxHp
              ? Math.round(maxHp * effect.amount)
              : effect.amount;
            const amount = Math.max(0, Math.round(raw));
            if (amount === 0) {
              skipped.push({ kind: 'damage', reason: 'computed amount was 0' });
              break;
            }
            if (effect.durationTicks !== undefined) {
              // Periodic damage rides status-core's EXISTING DoT machinery rather
              // than a bespoke timer — one implementation of "damage over time".
              // Pulses emit combat.damage.applied + processStatusTriggers from
              // processPeriodicStatuses (F-b000f36d); actorId is spec.id via
              // sourceId, never the walker (F-1f8eb735).
              //
              // Do NOT writeHp the first pulse here. tickWorld runs
              // processPeriodicStatuses after the typed-hazard steps so
              // elapsed=0 fires this round (F-7793de81). writeHp plus that
              // pass (and a refresh that restarts appliedAtTick, F-09c95e49)
              // would double-hit standing walkers. stacking:'refresh' is the
              // per-turn recast; applyStatus restarts the periodic clock.
              recordStatus(
                applyStatus(
                  live,
                  `hazard:${spec.id}`,
                  world.meta.tick,
                  {
                    duration: effect.durationTicks,
                    stacking: 'refresh',
                    sourceId: spec.id,
                    data: {
                      periodicKind: 'damage',
                      amount,
                      tickOn: effect.tickOn,
                      // Per-turn/timed birth is a standing round, not an
                      // on-enter birth: skip elapsed===0 would drop the first
                      // wait forever once refresh resets appliedAtTick
                      // (F-f7a9f8e7). On-enter omits this stamp so
                      // durationTicks:1 tickOn:turn-end still deals on the wait.
                      ...(spec.trigger === 'per-turn' || spec.trigger === 'timed'
                        ? { [PERIODIC_KEYS.CLOCK_RESTARTED]: world.meta.tick }
                        : {}),
                    },
                  },
                  world,
                ),
              );
              applied.push('damage:periodic');
              break;
            }
            const before = num(live.resources.hp);
            if (!writeHp(Math.max(0, before - amount), amount)) break;
            applied.push('damage');
            break;
          }

          case 'status': {
            const entry = getRegistryEntry(world, engine);
            // ⚠ LIVE RESOLUTION, exactly as C1's module-id check resolves against a
            // booted engine rather than a static catalog. A hazard naming a status
            // no pack declares is the hazard equivalent of C0's phantom module ids —
            // plausible, and dead.
            if (entry && entry.knownStatusIds.size > 0 && !entry.knownStatusIds.has(effect.statusId)) {
              skipped.push({
                kind: 'status',
                reason: `statusId "${effect.statusId}" matches no status this pack declares — refused rather than applied as an unknown id`,
              });
              break;
            }
            if (effect.stacking === 'ignore' && hasStatus(live, effect.statusId)) {
              skipped.push({
                kind: 'status',
                reason: `statusId "${effect.statusId}" already active on entity (stacking: ignore)`,
              });
              break;
            }
            // Deterministic, not random: the chance is compared against a pure hash
            // of (tick, entity, hazard), so the same seeded session always makes the
            // same call. `Math.random` here would break byte-identical replay, which
            // is charter §6's first non-negotiable.
            const roll = pureRoll(world.meta.seed, world.meta.tick, `${spec.id}:${live.id}`);
            if (roll >= effect.chance) {
              skipped.push({ kind: 'status', reason: `proc roll ${roll.toFixed(3)} >= chance ${effect.chance}` });
              break;
            }
            recordStatus(
              applyStatus(
                live,
                effect.statusId,
                world.meta.tick,
                { stacking: effect.stacking === 'ignore' ? 'replace' : effect.stacking, sourceId: spec.id },
                world,
              ),
            );
            applied.push('status');
            break;
          }

          case 'instakill': {
            // Through the SAME resource path as damage, so defeat/fallout/chronicle
            // consumers all fire. A bespoke kill would bypass every one of them.
            const before = num(live.resources.hp);
            if (!writeHp(0, before, { instakill: true })) break;
            applied.push('instakill');
            break;
          }

          case 'ignite': {
            // The burn status has no id in the authored spec. Inventing an
            // engine-owned constant would be inventing vocabulary (§1.1); the
            // convention is a `burn:<id>` tag on the hazard, and absent that the
            // effect is REFUSED with what to declare — never a silent no-op.
            const tags = Array.isArray(spec.tags) ? spec.tags : [];
            const burnTag = tags.find(
              (t): t is string => typeof t === 'string' && t.startsWith('burn:'),
            );
            if (!burnTag) {
              skipped.push({
                kind: 'ignite',
                reason: 'no burn status id — tag the hazard `burn:<statusId>` so ignite has a status to apply',
              });
              break;
            }
            const burnStatusId = burnTag.slice('burn:'.length).trim();
            if (!burnStatusId) {
              skipped.push({
                kind: 'ignite',
                reason: 'empty burn status id — tag the hazard `burn:<statusId>` with a non-empty status id',
              });
              break;
            }
            // F-cd6c7c6c: apply the same live knownStatusIds gate as case 'status'.
            const entry = getRegistryEntry(world, engine);
            if (entry && entry.knownStatusIds.size > 0 && !entry.knownStatusIds.has(burnStatusId)) {
              skipped.push({
                kind: 'ignite',
                reason: `burn statusId "${burnStatusId}" matches no status this pack declares — refused rather than applied as an unknown id`,
              });
              break;
            }
            const roll = pureRoll(world.meta.seed, world.meta.tick, `${spec.id}:ignite:${live.id}`);
            if (roll >= effect.igniteChance) {
              skipped.push({ kind: 'ignite', reason: `ignite roll ${roll.toFixed(3)} >= chance ${effect.igniteChance}` });
              break;
            }
            recordStatus(applyStatus(live, burnStatusId, world.meta.tick, { stacking: 'refresh', sourceId: spec.id }, world));
            applied.push('ignite');
            break;
          }
        }
      }

      applications.push({ hazardId: spec.id, zoneId, entityId: entity.id, applied, skipped });
    }
  } finally {
    // Restored even if an effect throws, so one bad hazard cannot wedge the cap
    // shut for the rest of the session. Delete when returning to 0 so the map
    // does not leak an entry per world instance (F-1a10346d).
    if (depth === 0) depthByWorld.delete(worldId);
    else depthByWorld.set(worldId, depth);
  }

  return { events, applications };
}

/** FNV-1a + avalanche, the same shape `encounter-spawn.spawnRoll` uses. Pure. */
function pureRoll(seed: number, tick: number, salt: string): number {
  let h = 0x811c9dc5;
  const str = `${seed}:${tick}:${salt}`;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h >>>= 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * The per-round step: apply `per-turn` hazards to every entity standing in a
 * hazardous zone. Called from the world tick, like `runEncounterSpawnStep`.
 */
export function runTypedHazardStep(engine: Engine): HazardApplication[] {
  const world = engine.store.state;
  if (!getRegistryEntry(world, engine)) return [];
  const out: HazardApplication[] = [];
  for (const entity of Object.values(world.entities)) {
    if (!entity.zoneId) continue;
    if ((entity.resources.hp ?? 0) <= 0) continue;
    const { applications } = applyTypedHazards(engine, entity.zoneId, entity, 'per-turn');
    out.push(...applications);
  }

  // Timed pass: a persisted elapsed-tick cursor, so a `trigger:'timed'` pack
  // actually fires rather than intake-greening a shape the tick ignores.
  // First observation (no lastTimedTick, or tick has not advanced) is a
  // baseline — same P8-WL-006 "don't re-fire on history" posture as the
  // on-enter cursor. Subsequent ticks apply timed hazards to whoever is
  // standing in the zone.
  const state = getHazardStepState(world);
  const currentTick = world.meta.tick;
  if (state.lastTimedTick === undefined) {
    state.lastTimedTick = currentTick;
  } else if (currentTick > state.lastTimedTick) {
    for (const entity of Object.values(world.entities)) {
      if (!entity.zoneId) continue;
      if ((entity.resources.hp ?? 0) <= 0) continue;
      const { applications } = applyTypedHazards(engine, entity.zoneId, entity, 'timed');
      out.push(...applications);
    }
    state.lastTimedTick = currentTick;
  }
  return out;
}

/** Persisted cursor state — rides world.modules, like encounter-spawn's. */
type HazardStepState = {
  cursor: number;
  /** Last world tick a `timed` pass ran. Absent ⇒ first observation, no fire. */
  lastTimedTick?: number;
  /** Event id of the latest `event.log.compacted` already applied to `cursor` (F-2606b318). */
  lastCompactedEventId?: string;
};

/**
 * The persistence namespace the cursor lives in. Exported so `environment-core`
 * registers it at boot — see the comment there for what happens when nothing does.
 */
export const TYPED_HAZARD_STATE_KEY = 'typed-hazards';
const HAZARD_STATE_KEY = TYPED_HAZARD_STATE_KEY;

function getHazardStepState(world: WorldState): HazardStepState {
  const existing = world.modules[HAZARD_STATE_KEY] as HazardStepState | undefined;
  if (existing) return existing;
  // Baselined to the CURRENT log length, for the reason encounter-spawn learned
  // the hard way (P8-WL-006): a restored save whose namespace is absent would
  // otherwise re-scan the entire historical log and re-apply every hazard the
  // player ever walked into, in one burst.
  const latestCompaction = latestCompactedEventId(world.eventLog);
  const fresh: HazardStepState = {
    cursor: world.eventLog.length,
    lastTimedTick: world.meta.tick,
    ...(latestCompaction ? { lastCompactedEventId: latestCompaction } : {}),
  };
  world.modules[HAZARD_STATE_KEY] = fresh;
  return fresh;
}

/**
 * The ON-ENTER / ON-EXIT step: scan the eventLog delta for `world.zone.entered`
 * and apply that zone's on-enter hazards to whoever entered — then the
 * PREVIOUS zone's on-exit hazards, hanging off `payload.previousZoneId`
 * (traversal-core already stamps it; there is no separate `world.zone.exited`).
 *
 * Cursor-driven, like `runEncounterSpawnStep`, and the cursor ALWAYS advances —
 * including for packs with no registered hazards — so a pack that registers late
 * never replays stale entries.
 *
 * Unlike the spawn step this does NOT filter to the player: an NPC that walks into
 * a poison swamp should take the poison, which is what makes a hazard a property
 * of the world rather than a scripted event about the protagonist.
 */
/** Rebase the persisted typed-hazard eventLog cursor after event.log.compacted. */
export function rebaseTypedHazardCursor(
  world: WorldState,
  droppedCount: number,
  compactionEventId?: string,
  compactionEvent?: ResolvedEvent,
): void {
  const existing = world.modules[HAZARD_STATE_KEY] as HazardStepState | undefined;
  if (!existing) return;
  const next = applyCompactionToCursor(
    existing.cursor,
    existing.lastCompactedEventId,
    droppedCount,
    compactionEventId,
    compactionEvent ? { event: compactionEvent, log: world.eventLog } : { log: world.eventLog },
  );
  if (!next.applied) return;
  existing.cursor = next.cursor;
  if (next.lastCompactedEventId) existing.lastCompactedEventId = next.lastCompactedEventId;
}

export function runTypedHazardEntryStep(engine: Engine): HazardApplication[] {
  const world = engine.store.state;
  const state = getHazardStepState(world);
  const log = world.eventLog;

  const synced = syncCursorWithCompactions(log, state.cursor, state.lastCompactedEventId);
  if (synced.changed) {
    state.cursor = synced.cursor;
    if (synced.lastCompactedEventId) state.lastCompactedEventId = synced.lastCompactedEventId;
  }

  const entries: Array<{ zoneId: string; entityId: string; previousZoneId?: string }> = [];
  for (let i = state.cursor; i < log.length; i++) {
    const event = log[i];
    if (event.type !== 'world.zone.entered') continue;
    const zoneId = event.payload?.zoneId;
    const entityId = event.actorId;
    const previousZoneId = event.payload?.previousZoneId;
    if (typeof zoneId === 'string' && typeof entityId === 'string') {
      entries.push({
        zoneId,
        entityId,
        previousZoneId: typeof previousZoneId === 'string' ? previousZoneId : undefined,
      });
    }
  }
  state.cursor = log.length;

  if (!getRegistryEntry(world, engine)) return [];

  const out: HazardApplication[] = [];
  for (const { zoneId, entityId, previousZoneId } of entries) {
    const entity = engine.store.getEntity(entityId);
    if (!entity) continue;
    if ((entity.resources.hp ?? 0) <= 0) continue;
    // Leave first: on-exit of the zone being departed, then on-enter of the
    // destination. Same-zone re-entry is a no-op for on-exit.
    if (previousZoneId && previousZoneId !== zoneId) {
      out.push(...applyTypedHazards(engine, previousZoneId, entity, 'on-exit').applications);
    }
    out.push(...applyTypedHazards(engine, zoneId, entity, 'on-enter').applications);
  }
  return out;
}

