// Engine — the main orchestrator tying world, actions, events, and modules

import type {
  GameManifest,
  EngineModule,
  ActionIntent,
  ResolvedEvent,
  RulesetDefinition,
  WorldState,
  AvailableAction,
  AvailableActionExpansion,
  ChannelFilter,
  EventChannel,
} from './types.js';
import {
  WorldStore,
  SaveLoadError,
  describeJsonValue,
  migrateModuleStates,
  compactEventLogState,
  type EventQuery,
  type EventLogRetention,
} from './world.js';
import { ActionDispatcher, type ActionExpanderErrorHook } from './actions.js';
import { ModuleManager, type ModuleLifecycleErrorHook } from './modules.js';
import type { FormulaRegistry } from './formulas.js';
import { EventBus, type EventBusListenerErrorHook } from './events.js';
import { PresentationChannels, type PresentedEvent } from './channels.js';
import { stateHash } from './state-hash.js';

/**
 * Action-log retention policy (F-b0ed71a6). Default `keep-all` preserves full
 * replay compatibility; `keep-last` caps the in-memory and serialized log to
 * the most recent `maxEntries` actions.
 */
export type ActionLogRetention =
  | { mode: 'keep-all' }
  | { mode: 'keep-last'; maxEntries: number };

/** Options for {@link createBrowserHostRetentionPreset}. */
export type BrowserHostRetentionPresetOptions = {
  /** Number of recent ticks to retain in `eventLog`. Default: `16`. */
  keepTicks?: number;
  /** Maximum recent entries to retain in `actionLog`. Default: `256`. */
  maxActionLog?: number;
};

/** Bounded retention policies returned by {@link createBrowserHostRetentionPreset}. */
export type BrowserHostRetentionPreset = {
  eventLogRetention: EventLogRetention;
  actionLogRetention: ActionLogRetention;
};

/**
 * Strictly opt-in bounded retention preset for browser/client hosts (keeping
 * core's default at `{ mode: 'keep-all' }`). Spread into `new Engine({ ... })`
 * or `Engine.deserialize(json, { ... })`.
 */
export const BROWSER_HOST_RETENTION: Readonly<{
  readonly eventLogRetention: Readonly<Extract<EventLogRetention, { mode: 'keep-last-ticks' }>>;
  readonly actionLogRetention: Readonly<Extract<ActionLogRetention, { mode: 'keep-last' }>>;
}> = Object.freeze({
  eventLogRetention: Object.freeze({ mode: 'keep-last-ticks' as const, ticks: 16 }),
  actionLogRetention: Object.freeze({ mode: 'keep-last' as const, maxEntries: 256 }),
});

/**
 * Build an opt-in bounded retention preset (`eventLogRetention` +
 * `actionLogRetention`) for browser/client hosts without altering core's
 * `{ mode: 'keep-all' }` default.
 */
export function createBrowserHostRetentionPreset(
  options?: BrowserHostRetentionPresetOptions,
): BrowserHostRetentionPreset {
  const rawTicks = options?.keepTicks ?? 16;
  if (typeof rawTicks !== 'number' || !Number.isFinite(rawTicks) || rawTicks < 0) {
    throw new Error(
      `Invalid BrowserHostRetentionPreset keepTicks (${String(rawTicks)}): expected a finite non-negative number.`,
    );
  }
  const rawMaxActions = options?.maxActionLog ?? 256;
  if (typeof rawMaxActions !== 'number' || !Number.isFinite(rawMaxActions) || rawMaxActions < 0) {
    throw new Error(
      `Invalid BrowserHostRetentionPreset maxActionLog (${String(rawMaxActions)}): expected a finite non-negative number.`,
    );
  }
  return {
    eventLogRetention: { mode: 'keep-last-ticks', ticks: Math.floor(rawTicks) },
    actionLogRetention: { mode: 'keep-last', maxEntries: Math.floor(rawMaxActions) },
  };
}

export type EngineOptions = {
  manifest: GameManifest;
  seed?: number;
  modules?: EngineModule[];
  ruleset?: RulesetDefinition;
  /**
   * Optional hook to observe consumer event-listener failures. A throwing
   * listener is always isolated (the tick never aborts); supply this to also
   * surface the failure to a dev overlay / log instead of swallowing it.
   */
  onListenerError?: EventBusListenerErrorHook;
  /**
   * Optional hook to observe isolated module init/teardown failures.
   * When omitted, {@link onListenerError} is used as a fallback so a host
   * that only supplies the listener hook still sees lifecycle errors.
   */
  onModuleError?: ModuleLifecycleErrorHook;
  /**
   * Optional hook to observe isolated action-expander failures (throws or
   * non-array returns). When omitted, {@link onListenerError} is used as a
   * fallback so hosts still see broken expanders.
   */
  onExpanderError?: ActionExpanderErrorHook;
  /**
   * Event-log retention. Default keep-all (byte-identical replay). Applied by
   * {@link Engine.advanceRound} (live) and on a cloned snapshot in
   * {@link Engine.serialize} (side-effect-free on live state), never by a
   * preview clone snapshot.
   */
  eventLogRetention?: EventLogRetention;
  /**
   * Action-log retention policy. Default keep-all (full replay compatibility).
   */
  actionLogRetention?: ActionLogRetention;
  /**
   * Convenience cap for action-log entries (shorthand for
   * `{ mode: 'keep-last', maxEntries }`). Ignored when `actionLogRetention`
   * is explicitly provided.
   */
  maxActionLog?: number;
};

/** Options accepted by {@link Engine.deserialize} — code plus observability & retention hooks. */
export type EngineDeserializeOptions = Pick<
  EngineOptions,
  | 'modules'
  | 'ruleset'
  | 'onListenerError'
  | 'onModuleError'
  | 'onExpanderError'
  | 'eventLogRetention'
  | 'actionLogRetention'
  | 'maxActionLog'
>;

function assertValidActionLogRetention(retention: ActionLogRetention): void {
  const mode = (retention as { mode?: unknown })?.mode;
  if (mode === 'keep-all' || mode === 'keep-last') return;
  const hint =
    mode === 'keep-last-ticks' || mode === 'checkpoint-compact'
      ? ' Did you mean to pass this policy to eventLogRetention instead of actionLogRetention?'
      : '';
  throw new Error(
    `Invalid actionLogRetention mode "${String(mode)}". Expected one of: keep-all, keep-last.${hint}`,
  );
}

function resolveActionLogRetention(
  options: Pick<EngineOptions, 'actionLogRetention' | 'maxActionLog'>,
): ActionLogRetention {
  if (options.actionLogRetention) {
    assertValidActionLogRetention(options.actionLogRetention);
    return options.actionLogRetention;
  }
  if (
    typeof options.maxActionLog === 'number' &&
    Number.isFinite(options.maxActionLog) &&
    options.maxActionLog >= 0
  ) {
    return { mode: 'keep-last', maxEntries: Math.floor(options.maxActionLog) };
  }
  return { mode: 'keep-all' };
}

/** Emit due pending effects with the same isolation processAction uses. */
function emitDuePending(store: WorldStore): void {
  const due = store.processPending();
  for (const pending of due) {
    try {
      const payload =
        pending.payload && typeof pending.payload === 'object' && !Array.isArray(pending.payload)
          ? pending.payload
          : {};
      store.emitEvent(pending.type, payload, {
        causedBy: pending.sourceEventId,
      });
    } catch (err) {
      store.emitEvent('pending.failed', {
        pendingId: pending.id,
        type: pending.type,
        reason: `Due pending effect "${pending.id}" failed to emit: ${err instanceof Error ? err.message : String(err)}. Later due effects still run.`,
      }, { causedBy: pending.sourceEventId });
    }
  }
}

export class Engine {
  readonly store: WorldStore;
  readonly dispatcher: ActionDispatcher;
  readonly moduleManager: ModuleManager;
  readonly ruleset?: RulesetDefinition;
  private readonly presentation: PresentationChannels;

  private actionLog: ActionIntent[] = [];
  private actionLogRetention: ActionLogRetention;
  private closed = false;
  /** Internal handoff so Engine.deserialize constructs directly around the restored store (F-68af2673). */
  private static hydrateStore: WorldStore | null = null;

  constructor(options: EngineOptions) {
    const restoredStore = Engine.hydrateStore;
    Engine.hydrateStore = null;

    this.ruleset = options.ruleset;
    this.actionLogRetention = resolveActionLogRetention(options);

    this.store =
      restoredStore ??
      new WorldStore({
        manifest: options.manifest,
        seed: options.seed,
        ruleset: options.ruleset,
        onListenerError: options.onListenerError,
        eventLogRetention: options.eventLogRetention,
      });

    this.presentation = new PresentationChannels({
      onFilterError: options.onListenerError
        ? (err, event) => options.onListenerError!(err, event)
        : undefined,
    });

    const expanderErrorHook: ActionExpanderErrorHook | undefined =
      options.onExpanderError ??
      (options.onListenerError
        ? (err, verb, actorId) => {
            options.onListenerError!(err, {
              id: '',
              tick: this.store.tick,
              type: 'action.rejected',
              actorId,
              payload: {
                verb,
                actorId,
                phase: 'expand',
                reason: err instanceof Error ? err.message : String(err),
              },
            });
          }
        : undefined);
    this.dispatcher = new ActionDispatcher({ onExpanderError: expanderErrorHook });
    this.moduleManager = new ModuleManager(
      this.dispatcher,
      this.store.events,
      options.onModuleError ??
        (options.onListenerError
          ? (err, phase, moduleId) => {
              options.onListenerError!(err, {
                id: '',
                tick: this.store.tick,
                type: `module.${phase}.failed`,
                payload: {
                  moduleId,
                  phase,
                  reason: err instanceof Error ? err.message : String(err),
                },
              });
            }
          : undefined),
      this.presentation,
    );

    // Register modules
    if (options.modules) {
      // Claim every id first so dependsOn succeeds for peers later in the
      // same array (F-46bb43bc), then register in listed order.
      this.moduleManager.claimAll(options.modules);
      for (const mod of options.modules) {
        this.moduleManager.register(mod, this.store);
      }
      if (!restoredStore) {
        // Stamp each registered module's save-format version into meta (ENG-009)
        // so every serialize carries meta.moduleVersions and a later restore can
        // detect per-module drift. Values are filled into the map the WorldStore
        // constructor literal created — never a fresh object — so meta key order
        // (and byte-identical serialize between same-seed engines) is preserved.
        const moduleVersions = (this.store.state.meta.moduleVersions ??= {});
        for (const mod of options.modules) {
          moduleVersions[mod.id] = mod.version;
        }
        try {
          this.moduleManager.initializeNamespaces(this.store);
          this.moduleManager.initAll();
        } catch (err) {
          // A broken namespace default factory or init must not leave a
          // half-registered world: teardown already-registered modules
          // (isolated) before the constructor throw (F-ae62e975).
          this.moduleManager.teardownAll();
          throw err;
        }
      }
    }

    // Register global validator that runs module rule checks
    this.dispatcher.registerValidator((action, world) => {
      const result = this.moduleManager.checkRules(action, world);
      if (!result.pass) {
        return {
          valid: false,
          reason: result.reason ?? `rule check failed: ${result.failedCheck}`,
        };
      }
      return { valid: true };
    });

    // Wire module rule EFFECTS into the dispatch pipeline (v2.5 C1). Rule
    // checks were wired above since day one, but effects registered via
    // rules.registerEffect were stored and never executed. Each
    // handler-resolved event is offered to every registered effect; events
    // they return are recorded through the same recordEvent choke point so
    // ordering and ids stay deterministic (see ActionDispatcher.dispatch).
    this.dispatcher.registerEffectApplier((event, world) =>
      this.moduleManager.applyEffects(event, world),
    );
  }

  /** Submit a player action */
  submitAction(verb: string, options?: Partial<Pick<ActionIntent, 'targetIds' | 'toolId' | 'parameters'>>): ResolvedEvent[] {
    if (this.closed) return this.rejectShutdown(verb, this.store.state.playerId);
    // Ghost-actor guard, symmetric with submitActionAs (v2.5 C2): the default
    // playerId is '' and nothing forces a consumer to register the player
    // entity before acting. A verb handler reading entities[actorId] for a
    // missing player would crash or silently act on undefined; short-circuit
    // to a structured action.rejected instead. Guarded before createAction so
    // no action id is minted for the ghost attempt (same as submitActionAs);
    // the tick still advances, matching every other rejected action.
    const playerId = this.store.state.playerId;
    if (!Object.hasOwn(this.store.state.entities, playerId)) {
      this.store.emitEvent('action.rejected', {
        verb,
        actorId: playerId,
        reason: playerId === ''
          ? 'unknown actor: state.playerId is not set. Set world.playerId to the player entity\'s id (and add that entity) before submitting player actions.'
          : `unknown actor: no entity "${playerId}" in world state for state.playerId. Add the player entity before acting, or check the id for a typo.`,
      }, { actorId: playerId });
      this.store.advanceTick();
      return [];
    }

    const action = this.dispatcher.createAction(
      verb,
      playerId,
      this.store.tick,
      { source: 'player', ...options },
      this.store.genId('act'),
    );
    return this.processAction(action);
  }

  /** Submit an action on behalf of any entity (party member, ally, NPC).
   *  Like submitAction but for non-player actors — avoids the need to
   *  manually create actions via dispatcher.createAction(). */
  submitActionAs(entityId: string, verb: string, options?: Partial<Pick<ActionIntent, 'targetIds' | 'toolId' | 'parameters'>>): ResolvedEvent[] {
    if (this.closed) return this.rejectShutdown(verb, entityId);
    // Guard against dispatching for a ghost actor (a typo'd or already-removed
    // entity id). A verb handler reading state.entities[actorId] for a missing
    // actor would either crash or silently act on undefined; short-circuit to a
    // structured action.rejected naming the actor instead. The tick still
    // advances so the rejected attempt is recorded in the same lifecycle as any
    // other rejected action.
    if (!Object.hasOwn(this.store.state.entities, entityId)) {
      this.store.emitEvent('action.rejected', {
        verb,
        actorId: entityId,
        reason: `unknown actor: no entity "${entityId}" in world state. Add the entity before acting as it, or check the actor id for a typo.`,
      }, { actorId: entityId });
      this.store.advanceTick();
      return [];
    }

    const action = this.dispatcher.createAction(
      verb,
      entityId,
      this.store.tick,
      { source: 'ai', ...options },
      this.store.genId('act'),
    );
    return this.processAction(action);
  }

  /** Process any action through the pipeline */
  processAction(action: ActionIntent): ResolvedEvent[] {
    if (this.closed) return this.rejectShutdown(action.verb, action.actorId);
    // Ghost-actor guard (v2.5 C2), symmetric with submitActionAs: this method
    // is public and accepts a caller-built ActionIntent, so the actor must be
    // validated here too. Guarded BEFORE the actionLog push so a ghost action
    // never enters the replay log — matching submitActionAs, whose guard
    // fires before the action is even created.
    if (!Object.hasOwn(this.store.state.entities, action.actorId)) {
      this.store.emitEvent('action.rejected', {
        verb: action.verb,
        actorId: action.actorId,
        reason: `unknown actor: no entity "${action.actorId}" in world state. Add the entity before acting as it, or check the actor id for a typo.`,
      }, { actorId: action.actorId });
      this.store.advanceTick();
      return [];
    }

    this.actionLog.push(action);
    this.trimActionLog();
    const events = this.dispatcher.dispatch(action, this.store);

    // Process pending effects that are due. Isolate each emit the way dispatch
    // isolates handler events so one bad due effect cannot abort the tick
    // after action.resolved is already in the log (F-0a03d557).
    emitDuePending(this.store);

    // Advance tick after each action
    this.store.advanceTick();

    return events;
  }

  /**
   * Side-effect-free dispatch: clone the world, rebind modules onto the copy,
   * run the verb, return the clone's events, restore the live store.
   * Live tick, actionLog, rngState, and eventLog are unchanged.
   */
  preview(
    verb: string,
    options?: Partial<Pick<ActionIntent, 'targetIds' | 'toolId' | 'parameters'>>,
  ): ResolvedEvent[] {
    if (this.closed) return [];
    const liveStore = this.store;
    // Guard missing/removed playerId BEFORE cloning/deserializing so preview()
    // returns a structured action.rejected matching submitAction() instead of
    // throwing SaveLoadError out of WorldStore.deserialize (F-5ec2389f).
    const playerId = liveStore.state.playerId;
    if (!Object.hasOwn(liveStore.state.entities, playerId)) {
      const nextIdCounter = liveStore.state.meta.idCounter + 1;
      return [
        {
          id: `evt_${nextIdCounter.toString(36)}`,
          tick: liveStore.tick,
          type: 'action.rejected',
          actorId: playerId,
          payload: {
            verb,
            actorId: playerId,
            reason:
              playerId === ''
                ? 'unknown actor: state.playerId is not set. Set world.playerId to the player entity\'s id (and add that entity) before submitting player actions.'
                : `unknown actor: no entity "${playerId}" in world state for state.playerId. Add the player entity before acting, or check the id for a typo.`,
          },
        },
      ];
    }
    // Wire module-registered listeners onto an isolated preview EventBus so
    // reactive cascades run during preview without firing external host
    // listeners or mutating live subscriptions (F-551c7dc0).
    const previewBus = this.moduleManager.createPreviewEventBus();
    const clone = WorldStore.deserialize(liveStore.serialize(), previewBus, this.ruleset);
    const prevBus = this.moduleManager.rebindEventBus(previewBus);
    this.moduleManager.rebindStore(clone);
    try {
      return this.runPlayerIntentOnStore(clone, verb, options);
    } finally {
      this.moduleManager.rebindStore(liveStore);
      this.moduleManager.rebindEventBus(prevBus);
    }
  }

  /**
   * Player-facing legal verbs in the current context (dry validators, no emit).
   * Returns passing verb ids so existing catalog consumers keep working.
   * Rejection reasons live on {@link getAvailableActionsFor}.
   */
  getAvailableActions(): string[] {
    if (this.closed) return [];
    return this.listAvailableActions(this.store.state.playerId)
      .filter((a) => a.available)
      .map((a) => a.verb);
  }

  /** Unfiltered registered-verb catalog (no legality dry-run). */
  getRegisteredVerbs(): string[] {
    return this.dispatcher.getRegisteredVerbs();
  }

  /**
   * Dry-run every registered verb for `actorId`: pass/fail + reason, plus
   * module-registered target/tool expansions.
   */
  getAvailableActionsFor(actorId: string): AvailableAction[] {
    if (this.closed) return [];
    return this.listAvailableActions(actorId);
  }

  /**
   * Advance the living-world half of a turn: due pending, module onRound
   * hooks (registration order, isolated), optional log compaction, then tick.
   */
  advanceRound(rounds = 1): ResolvedEvent[] {
    if (this.closed) return [];
    const n = Number.isFinite(rounds) ? Math.min(1000, Math.max(1, Math.floor(rounds))) : 1;
    const events: ResolvedEvent[] = [];
    for (let i = 0; i < n; i++) {
      if (this.closed) break;
      events.push(...this.advanceOneRound());
    }
    return events;
  }

  /** Canonical state hash (sorted keys, quantized numbers). */
  hash(): string {
    return stateHash(this.store.state);
  }

  /** Present one event through the engine-owned PresentationChannels. */
  present(event: ResolvedEvent): PresentedEvent[] {
    return this.presentation.present(event);
  }

  /** Present a batch through the engine-owned PresentationChannels. */
  presentAll(events: ResolvedEvent[]): PresentedEvent[] {
    return this.presentation.presentAll(events);
  }

  addChannelFilter(channel: EventChannel, filter: ChannelFilter): void {
    this.presentation.addFilter(channel, filter);
  }

  queryEvents(query: EventQuery = {}): ResolvedEvent[] {
    return this.store.queryEvents(query);
  }

  compactEventLog(): ResolvedEvent | undefined {
    return this.store.compactEventLog();
  }

  private runPlayerIntentOnStore(
    store: WorldStore,
    verb: string,
    options?: Partial<Pick<ActionIntent, 'targetIds' | 'toolId' | 'parameters'>>,
  ): ResolvedEvent[] {
    const playerId = store.state.playerId;
    const logBefore = store.state.eventLog.length;
    if (!Object.hasOwn(store.state.entities, playerId)) {
      store.emitEvent('action.rejected', {
        verb,
        actorId: playerId,
        reason: playerId === ''
          ? 'unknown actor: state.playerId is not set. Set world.playerId to the player entity\'s id (and add that entity) before submitting player actions.'
          : `unknown actor: no entity "${playerId}" in world state for state.playerId. Add the player entity before acting, or check the id for a typo.`,
      }, { actorId: playerId });
      store.advanceTick();
    } else {
      const action = this.dispatcher.createAction(
        verb,
        playerId,
        store.tick,
        { source: 'player', ...options },
        store.genId('act'),
      );
      this.dispatcher.dispatch(action, store);
      emitDuePending(store);
      store.advanceTick();
    }
    return store.state.eventLog.slice(logBefore);
  }

  private listAvailableActions(actorId: string): AvailableAction[] {
    const world = this.store.state;
    const verbs = this.dispatcher.getRegisteredVerbs();
    const out: AvailableAction[] = [];
    for (const verb of verbs) {
      const bare = this.dispatcher.createAction(verb, actorId, this.store.tick, { source: 'player' }, '');
      const validation = this.dispatcher.validate(bare, world);
      const expansions: AvailableActionExpansion[] = [];
      for (const expansion of this.dispatcher.expandVerb(verb, actorId, world)) {
        const expanded = this.dispatcher.createAction(
          verb,
          actorId,
          this.store.tick,
          {
            source: 'player',
            targetIds: expansion.targetIds,
            toolId: expansion.toolId,
            parameters: expansion.parameters,
          },
          '',
        );
        if (this.dispatcher.validate(expanded, world).valid) expansions.push(expansion);
      }
      const available = validation.valid || expansions.length > 0;
      const entry: AvailableAction = { verb, available };
      if (!validation.valid) entry.reason = validation.reason;
      if (expansions.length > 0) entry.expansions = expansions;
      out.push(entry);
    }
    return out;
  }

  private advanceOneRound(): ResolvedEvent[] {
    const logBefore = this.store.state.eventLog.length;
    emitDuePending(this.store);
    this.moduleManager.runRound();
    // Capture newly emitted round events BEFORE compaction trims the prefix
    // (F-46653feb); append event.log.compacted when compaction drops events.
    const roundEvents = this.store.state.eventLog.slice(logBefore);
    const compacted = this.store.compactEventLog();
    if (compacted) {
      roundEvents.push(compacted);
    }
    this.store.advanceTick();
    return roundEvents;
  }

  /** Get debug inspectors registered by modules (thin pass-through). */
  getInspectors(): import('./types.js').DebugInspector[] {
    return this.moduleManager.getInspectors();
  }

  /** Get UI panels registered by modules (thin pass-through). */
  getPanels(): import('./types.js').PanelDefinition[] {
    return this.moduleManager.getPanels();
  }

  /** Tear down all modules. Call on engine shutdown so modules can release any
   *  resources they hold (timers, listeners, file handles). After this returns
   *  the engine is closed: submitAction/submitActionAs/processAction emit a
   *  structured action.rejected naming shutdown and do not dispatch.
   *  Idempotent from the caller's view — teardown() on a module is invoked at
   *  most once per call. */
  shutdown(): void {
    this.closed = true;
    this.moduleManager.teardownAll();
  }

  private rejectShutdown(verb: string, actorId?: string): ResolvedEvent[] {
    this.store.emitEvent('action.rejected', {
      verb,
      actorId,
      reason:
        'engine is shut down. Engine.shutdown() already ran; this instance will not dispatch further actions. Create a new Engine or deserialize a save to continue play.',
    }, actorId !== undefined ? { actorId } : undefined);
    return [];
  }

  /** Get the action log for replay */
  getActionLog(): readonly ActionIntent[] {
    return this.actionLog;
  }

  setActionLogRetention(retention: ActionLogRetention): void {
    assertValidActionLogRetention(retention);
    this.actionLogRetention = retention;
    this.trimActionLog();
  }

  getActionLogRetention(): ActionLogRetention {
    return this.actionLogRetention;
  }

  private trimActionLog(): void {
    const policy = this.actionLogRetention;
    if (!policy) return;
    assertValidActionLogRetention(policy);
    if (policy.mode === 'keep-all') return;
    if (policy.mode !== 'keep-last') return;
    if (
      typeof policy.maxEntries !== 'number' ||
      !Number.isFinite(policy.maxEntries) ||
      policy.maxEntries < 0
    ) {
      return;
    }
    const cap = Math.floor(policy.maxEntries);
    if (this.actionLog.length > cap) {
      this.actionLog.splice(0, this.actionLog.length - cap);
    }
  }

  /**
   * Serialize full engine state. Side-effect-free on live state (F-545fea94):
   * when `eventLogRetention` is active, compaction runs on a copy-on-write
   * shallow clone of `state`, `meta`, and `eventLog` so `this.store.state`,
   * `meta.idCounter`, `this.hash()`, and live EventBus subscribers are never
   * mutated by saving — without a redundant JSON stringify/parse round-trip.
   * Compacts the detached snapshot directly rather than re-running
   * `WorldStore.deserialize` so saving succeeds consistently even if
   * `state.playerId` references a removed entity (F-9acb4693).
   */
  serialize(): string {
    const retention = this.store.getEventLogRetention();
    const worldData = this.store.toSnapshot();
    if (retention && retention.mode !== 'keep-all') {
      const detachedState: WorldState = {
        ...worldData.state,
        meta: { ...worldData.state.meta },
        eventLog: worldData.state.eventLog.slice(),
      };
      compactEventLogState(detachedState, retention);
      worldData.state = detachedState;
    }
    return JSON.stringify({
      world: worldData,
      actionLog: this.actionLog,
    });
  }

  /**
   * Reconstruct a fully-wired Engine from a string produced by {@link serialize}.
   *
   * Unlike replaying the actionLog through a fresh game, this restores the exact
   * saved world state (entities, eventLog, globals, pending, rngState, and the
   * per-instance meta.idCounter) so continuing to play resumes the deterministic
   * id sequence without colliding with ids already in the loaded eventLog.
   *
   * Modules/ruleset must be supplied by the caller — code (verb handlers, event
   * subscribers) is never serialized, only state. The saved world is restored
   * through WorldStore.deserialize FIRST (rngState check → migration chain →
   * meta-shape assert, in that order, so a migration may backfill legacy meta
   * fields — v2.5 PC-2), then module-level migrations run (ENG-009: each
   * registered module whose persisted meta.moduleVersions entry differs from
   * its registered version gets migrateState() on its namespace slice), then
   * the manifest is reconstructed from the restored post-migration meta so the
   * dispatcher, moduleManager, and module state namespaces are registered, and
   * the live EventBus those modules subscribed to is threaded into the
   * restored WorldStore so subscriptions survive the swap (core-004). After
   * the swap, namespaces ABSENT from the save are initialized to their
   * modules' registered defaults; PRESENT namespaces are never re-initialized.
   *
   * @throws SaveLoadError on malformed or unsupported-version saves, and with
   *   code SAVE_MODULE_MIGRATION_FAILED when a module's migrateState throws.
   */
  static deserialize(
    serialized: string,
    options: EngineDeserializeOptions = {},
  ): Engine {
    let data: { world: { state: WorldState; rngState: number }; actionLog?: ActionIntent[] };
    try {
      data = JSON.parse(serialized) as typeof data;
    } catch {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: 'Engine save is not valid JSON.',
        hint: 'The save may be truncated or corrupted. Restore from a backup.',
      });
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Engine save root must be a plain object, got ${describeJsonValue(data)}.`,
        hint: 'Expected an object with { world: { state, rngState }, actionLog }.',
      });
    }
    if (
      !Object.hasOwn(data, 'world') ||
      typeof data.world !== 'object' ||
      data.world === null ||
      Array.isArray(data.world)
    ) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Engine save is missing required world container (world must be a plain object, got ${describeJsonValue(data.world)}).`,
        hint: 'Expected an object with { world: { state, rngState }, actionLog }.',
      });
    }
    if (
      !Object.hasOwn(data.world, 'state') ||
      typeof data.world.state !== 'object' ||
      data.world.state === null ||
      Array.isArray(data.world.state)
    ) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Engine save is missing required world state (world.state must be a plain object, got ${describeJsonValue(data.world.state)}).`,
        hint: 'Expected an object with { world: { state, rngState }, actionLog }.',
      });
    }
    if (
      !Object.hasOwn(data.world.state, 'meta') ||
      typeof data.world.state.meta !== 'object' ||
      data.world.state.meta === null ||
      Array.isArray(data.world.state.meta)
    ) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Engine save is missing required world state.meta (world.state.meta must be a plain object, got ${describeJsonValue(data.world.state.meta)}).`,
        hint: 'Expected an object with { world: { state, rngState }, actionLog }.',
      });
    }

    if (data.actionLog !== undefined) {
      if (!Array.isArray(data.actionLog)) {
        throw new SaveLoadError({
          code: 'SAVE_MALFORMED',
          message: `Save actionLog must be an array, got ${data.actionLog === null ? 'null' : typeof data.actionLog}.`,
          hint: 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
        });
      }
      for (let i = 0; i < data.actionLog.length; i++) {
        const entry = data.actionLog[i] as unknown;
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          throw new SaveLoadError({
            code: 'SAVE_MALFORMED',
            message: `Save actionLog[${i}] must be a plain object, got ${entry === null ? 'null' : Array.isArray(entry) ? 'an array' : typeof entry}.`,
            hint: 'Each actionLog entry must be an ActionIntent object with string verb and actorId. Restore from a backup.',
          });
        }
        const rec = entry as Record<string, unknown>;
        if (typeof rec.verb !== 'string' || typeof rec.actorId !== 'string') {
          throw new SaveLoadError({
            code: 'SAVE_MALFORMED',
            message: `Save actionLog[${i}] must have string verb and actorId (got verb: ${typeof rec.verb}, actorId: ${typeof rec.actorId}).`,
            hint: 'Each actionLog entry must be a valid ActionIntent. Restore from a backup.',
          });
        }
      }
    }

    // Restore the world FIRST with a live EventBus carrying onListenerError so
    // Engine construction wires directly against the restored store (no
    // throwaway WorldStore — F-68af2673).
    const restoredBus = new EventBus({ onListenerError: options.onListenerError });
    const restored = WorldStore.deserializeObject(data.world, restoredBus, options.ruleset);
    if (options.eventLogRetention) {
      restored.setEventLogRetention(options.eventLogRetention);
    }

    // Reconstruct the manifest from the RESTORED (post-migration, shape-
    // asserted) meta — not the raw save blob — and wire dispatcher +
    // moduleManager directly against `restored`. Module `register(ctx)` runs
    // here (populating persistence namespace key mappings for F-ff2f7c01),
    // while `initializeNamespaces` and `initAll` are deferred until AFTER
    // `migrateModuleStates` succeeds.
    const meta = restored.state.meta;
    const manifest: GameManifest = {
      id: meta.gameId,
      title: '',
      version: '',
      engineVersion: '0.1.0',
      ruleset: meta.activeRuleset,
      modules: meta.activeModules,
      contentPacks: [],
    };
    let engine: Engine;
    Engine.hydrateStore = restored;
    try {
      engine = new Engine({
        manifest,
        seed: meta.seed,
        modules: options.modules,
        ruleset: options.ruleset,
        onListenerError: options.onListenerError,
        onModuleError: options.onModuleError,
        onExpanderError: options.onExpanderError,
        eventLogRetention: options.eventLogRetention,
        actionLogRetention: options.actionLogRetention,
        maxActionLog: options.maxActionLog,
      });
    } finally {
      Engine.hydrateStore = null;
    }

    // Module-level save-migration seam (ENG-009 / F-ff2f7c01): pass the
    // registered `mod.id -> persistence namespace key(s)` map so modules whose
    // namespace key differs from `mod.id` (e.g. character-profile-core ->
    // 'character-profile') migrate their actual persisted slice.
    try {
      migrateModuleStates(
        restored.state,
        options.modules ?? [],
        engine.moduleManager.getModuleNamespaces(),
      );
    } catch (err) {
      engine.moduleManager.teardownAll();
      throw err;
    }

    // Namespace-init guarantee (ENG-009): ABSENT namespaces get registered
    // defaults against the restored store; PRESENT (or migrated) slices are
    // never clobbered. Run module init(ctx) ONCE against the restored
    // WorldStore (F-68af2673). Both sit inside try/catch -> teardownAll() so a
    // throwing or non-cloneable NamespaceDefaultsFactory cleans up registered
    // modules (F-ae62e975).
    try {
      engine.moduleManager.initializeNamespaces(restored);
      if (options.modules && options.modules.length > 0) {
        engine.moduleManager.initAll();
      }
    } catch (err) {
      engine.moduleManager.teardownAll();
      throw err;
    }

    engine.actionLog = Array.isArray(data.actionLog) ? [...data.actionLog] : [];
    engine.trimActionLog();

    return engine;
  }

  /** Get current tick */
  get tick(): number {
    return this.store.tick;
  }

  /** Get current world state (read-only access) */
  get world(): Readonly<WorldState> {
    return this.store.state;
  }

  /** Get the formula registry */
  get formulas(): FormulaRegistry {
    return this.moduleManager.formulas;
  }
}
