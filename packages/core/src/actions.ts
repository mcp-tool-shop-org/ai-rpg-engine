// Action pipeline — the one front door into simulation

import type {
  ActionExpander,
  ActionIntent,
  AvailableActionExpansion,
  ResolvedEvent,
  VerbHandler,
  WorldState,
} from './types.js';
import type { WorldStore } from './world.js';

export type ActionValidationResult = {
  valid: boolean;
  reason?: string;
};

export type ActionValidator = (action: ActionIntent, world: WorldState) => ActionValidationResult;

/**
 * Applied to each handler-resolved event after it is recorded; any events it
 * returns are recorded through the same choke point. The Engine wires
 * `ModuleManager.applyEffects` through this so module-registered RuleEffects
 * actually execute (v2.5 C1 — they were stored and never run).
 */
export type RuleEffectApplier = (event: ResolvedEvent, world: WorldState) => ResolvedEvent[];

/** Extract a one-line message from a thrown value without leaking the stack. */
function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** One-word description of a handler/applier return for rejection reasons. */
function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  return typeof value;
}

/** Non-null non-array object — not yet a recordable event (type may be missing). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * recordEvent stamps id then EventBus.emit does type.indexOf. Null/undefined/
 * array/primitive elements throw on event.id; a plain object with a missing,
 * empty, or non-string type throws on indexOf (F-208d62e4 sibling).
 */
function isEventObject(value: unknown): value is ResolvedEvent {
  return (
    isPlainObject(value) &&
    typeof value.type === 'string' &&
    value.type.length > 0
  );
}

/** Why a handler/applier array element is not a recordable event. */
function describeInvalidEventElement(value: unknown, index: number): string {
  if (!isPlainObject(value)) {
    return `non-object element at index ${index}: ${describeValue(value)}`;
  }
  return `element at index ${index} with missing, empty, or non-string type`;
}

/**
 * Optional hook invoked when an action expander throws or returns a non-array
 * during {@link ActionDispatcher.expandVerb}. Mirrors EventBus /
 * PresentationChannels error hooks: the broken expander is always isolated so
 * later expanders and catalog listing continue normally.
 */
export type ActionExpanderErrorHook = (
  err: unknown,
  verb: string,
  actorId: string,
) => void;

export type ActionDispatcherOptions = {
  onExpanderError?: ActionExpanderErrorHook;
};

const MAX_LISTED_VERBS = 12;

function formatRegisteredVerbs(verbs: readonly string[]): string {
  if (verbs.length === 0) return 'No verbs are currently registered.';
  const shown = verbs.slice(0, MAX_LISTED_VERBS).join(', ');
  const suffix = verbs.length > MAX_LISTED_VERBS ? `, ... (+${verbs.length - MAX_LISTED_VERBS} more)` : '';
  return `Registered verbs: ${shown}${suffix}.`;
}

export class ActionDispatcher {
  private verbs: Map<string, VerbHandler> = new Map();
  private validators: ActionValidator[] = [];
  private effectAppliers: RuleEffectApplier[] = [];
  private expanders: Map<string, ActionExpander[]> = new Map();
  private onExpanderError?: ActionExpanderErrorHook;

  constructor(options?: ActionDispatcherOptions) {
    this.onExpanderError = options?.onExpanderError;
  }

  /**
   * Register a verb handler.
   *
   * A duplicate verb throws by default: two registrations under one verb would
   * silently clobber each other (second wins, no error) — a real pack collision
   * on 'move'/'talk' dead-letters the first module's mechanic. Fail loud,
   * matching FormulaRegistry.register and ModuleManager.register (F-b71bccf1).
   *
   * Pass `{ override: true }` for the intentional replacement case (test
   * doubles, pack overrides).
   */
  registerVerb(verb: string, handler: VerbHandler, opts?: { override?: boolean }): void {
    if (this.verbs.has(verb) && !opts?.override) {
      throw new Error(
        `Verb "${verb}" is already registered. ` +
          `Verbs must be unique; a module has already claimed this verb. ` +
          `Rename one of the conflicting verbs, remove the duplicate registration, or pass { override: true } to replace intentionally.`,
      );
    }
    this.verbs.set(verb, handler);
  }

  /** Register a global validator */
  registerValidator(validator: ActionValidator): void {
    this.validators.push(validator);
  }

  /** Register a rule-effect applier (see {@link RuleEffectApplier}). */
  registerEffectApplier(applier: RuleEffectApplier): void {
    this.effectAppliers.push(applier);
  }

  /** Register a target/tool expander for a verb (getAvailableActionsFor). */
  registerExpander(verb: string, expander: ActionExpander): void {
    const list = this.expanders.get(verb) ?? [];
    list.push(expander);
    this.expanders.set(verb, list);
  }

  /**
   * Run registered expanders for a verb. A throwing or non-array-returning
   * expander is isolated so one broken target enumerator cannot hide the rest
   * of the catalog, and reported to the optional error hook (F-aced85d3).
   */
  expandVerb(
    verb: string,
    actorId: string,
    world: WorldState,
    onError?: ActionExpanderErrorHook,
  ): AvailableActionExpansion[] {
    const list = this.expanders.get(verb);
    if (!list || list.length === 0) return [];
    const errorHook = onError ?? this.onExpanderError;
    const out: AvailableActionExpansion[] = [];
    for (const expander of list) {
      try {
        const items = expander(verb, actorId, world);
        if (Array.isArray(items)) {
          out.push(...items);
        } else if (errorHook) {
          try {
            errorHook(
              new TypeError(
                `Action expander for verb "${verb}" (actor "${actorId}") returned non-array: ${describeValue(items)}. Return an array of AvailableActionExpansion objects.`,
              ),
              verb,
              actorId,
            );
          } catch {
            // Host hook must not abort remaining expanders.
          }
        }
      } catch (err) {
        if (errorHook) {
          try {
            errorHook(err, verb, actorId);
          } catch {
            // Host hook must not abort remaining expanders.
          }
        }
        // Isolate: skip this expander, keep later ones.
      }
    }
    return out;
  }

  private unknownVerbReason(verb: string): string {
    const registered = formatRegisteredVerbs([...this.verbs.keys()]);
    return (
      `unknown verb: ${verb}. ${registered} ` +
      `Register a handler via ctx.actions.registerVerb("${verb}", handler) or check the verb name for a typo.`
    );
  }

  /**
   * Run validators (and the unknown-verb check) without emitting. Does not
   * mutate the event log. Validators themselves are still expected to be pure.
   */
  validate(action: ActionIntent, world: WorldState): ActionValidationResult {
    for (const validator of this.validators) {
      let result: ActionValidationResult;
      try {
        result = validator(action, world);
        if (!(result && typeof result.valid === 'boolean')) {
          return {
            valid: false,
            reason: `validator for "${action.verb}" returned non-object: ${describeValue(result)}`,
          };
        }
      } catch (err) {
        return {
          valid: false,
          reason: `validator for "${action.verb}" threw: ${errMessage(err)}`,
        };
      }
      if (!result.valid) {
        return { valid: false, reason: result.reason ?? 'validation failed' };
      }
    }
    if (!this.verbs.has(action.verb)) {
      return { valid: false, reason: this.unknownVerbReason(action.verb) };
    }
    return { valid: true };
  }

  /** Get all registered verb names */
  getRegisteredVerbs(): string[] {
    return [...this.verbs.keys()];
  }

  /** Check if a verb is registered */
  hasVerb(verb: string): boolean {
    return this.verbs.has(verb);
  }

  /** Dispatch an action through the full pipeline */
  dispatch(action: ActionIntent, store: WorldStore): ResolvedEvent[] {
    const world = store.state;

    // Emit action.declared
    store.emitEvent('action.declared', {
      verb: action.verb,
      actorId: action.actorId,
      targetIds: action.targetIds,
    }, { actorId: action.actorId });

    // Validate without a second emit path — ActionDispatcher.validate is the
    // dry-run used by Engine.getAvailableActions / preview legality.
    const validation = this.validate(action, world);
    if (!validation.valid) {
      store.emitEvent('action.rejected', {
        verb: action.verb,
        reason: validation.reason ?? 'validation failed',
      }, { actorId: action.actorId });
      return [];
    }

    // Find verb handler (unknown verbs already rejected by validate)
    const handler = this.verbs.get(action.verb);
    if (!handler) {
      store.emitEvent('action.rejected', {
        verb: action.verb,
        reason: this.unknownVerbReason(action.verb),
      }, { actorId: action.actorId });
      return [];
    }

    // Resolve. The handler is module-supplied; a throw must surface as a
    // structured action.rejected (verb + that the handler threw) so a single
    // buggy verb cannot crash the tick or leak a stack to the player.
    // A non-array return (undefined/null/plain object — forgetting `return [...]`)
    // is the same class: the `for...of` below used to sit outside this try and
    // abort the tick with TypeError (F-daece5c6). Guard Array.isArray before
    // iterating — strings are iterable, so a typeof/try wrap is not enough.
    let events: ResolvedEvent[];
    try {
      events = handler(action, world);
    } catch (err) {
      store.emitEvent('action.rejected', {
        verb: action.verb,
        reason: `handler for "${action.verb}" threw: ${errMessage(err)}`,
      }, { actorId: action.actorId });
      return [];
    }
    if (!Array.isArray(events)) {
      store.emitEvent('action.rejected', {
        verb: action.verb,
        reason: `handler for "${action.verb}" returned non-array: ${describeValue(events)}`,
      }, { actorId: action.actorId });
      return [];
    }

    // Array.isArray is not enough: `return [maybeEvent]` with a failed
    // construction is a valid-looking array of null/undefined. recordEvent
    // reads event.id and would throw outside the handler try (F-208d62e4).
    // A non-null object with no string type (`[{ payload: {} }]`) passes the
    // object check then EventBus.emit type.indexOf TypeError-aborts the tick
    // declared-only. Reject the action without recording any element.
    for (let i = 0; i < events.length; i++) {
      if (!isEventObject(events[i])) {
        store.emitEvent('action.rejected', {
          verb: action.verb,
          index: i,
          reason: `handler for "${action.verb}" returned ${describeInvalidEventElement(events[i], i)}`,
        }, { actorId: action.actorId });
        return [];
      }
    }

    // Record all resolved events. Capture the log entries (cloned + enriched)
    // so the returned array aliases eventLog, not the caller's pre-record object.
    const recorded: ResolvedEvent[] = [];
    for (const event of events) {
      recorded.push(store.recordEvent(event));
    }

    // Apply registered rule effects (v2.5 C1). Each applier sees every
    // handler-resolved event in order; events they return are recorded through
    // the same recordEvent choke point (deterministic ids), after the
    // handler's own events and before action.resolved. Single pass — effect
    // output is NOT re-fed to effects, so cascades are bounded and the id
    // sequence stays replayable. An applier is consumer-adjacent code; a throw
    // degrades to a structured rule.effect.failed event, never a lost tick
    // (module-level RuleEffects are additionally isolated per-effect inside
    // ModuleManager.applyEffects).
    const effectEvents: ResolvedEvent[] = [];
    for (const event of recorded) {
      for (const applier of this.effectAppliers) {
        try {
          const produced = applier(event, world);
          if (!Array.isArray(produced)) {
            // Same non-array class as verb handlers (F-daece5c6). The spread
            // was already inside try so the tick survived, but a named
            // rule.effect.failed is the structured signal, not "X is not iterable".
            effectEvents.push({
              id: '',
              tick: event.tick,
              type: 'rule.effect.failed',
              payload: {
                sourceEventId: event.id,
                reason: `rule-effect applier returned non-array: ${describeValue(produced)}`,
              },
              causedBy: event.id,
            });
          } else {
            // [null] and [{ payload }] pass Array.isArray then throw in the
            // unguarded recordEvent loop after this try (F-208d62e4). Skip
            // the hole; name the index; keep later elements and action.resolved.
            for (let i = 0; i < produced.length; i++) {
              const item = produced[i];
              if (!isEventObject(item)) {
                effectEvents.push({
                  id: '',
                  tick: event.tick,
                  type: 'rule.effect.failed',
                  payload: {
                    sourceEventId: event.id,
                    index: i,
                    reason: `rule-effect applier returned ${describeInvalidEventElement(item, i)}`,
                  },
                  causedBy: event.id,
                });
              } else {
                effectEvents.push(item);
              }
            }
          }
        } catch (err) {
          effectEvents.push({
            id: '',
            tick: event.tick,
            type: 'rule.effect.failed',
            payload: {
              sourceEventId: event.id,
              reason: `rule-effect applier threw: ${errMessage(err)}`,
            },
            causedBy: event.id,
          });
        }
      }
    }

    const recordedEffects: ResolvedEvent[] = [];
    for (const event of effectEvents) {
      recordedEffects.push(store.recordEvent(event));
    }

    // Emit action.resolved. eventCount is everything the action recorded
    // between declared and resolved (handler events + effect events) — with
    // no effects registered this equals events.length, the pre-C1 value.
    store.emitEvent('action.resolved', {
      verb: action.verb,
      actorId: action.actorId,
      eventCount: recorded.length + recordedEffects.length,
    }, { actorId: action.actorId });

    return recordedEffects.length > 0 ? [...recorded, ...recordedEffects] : recorded;
  }

  /**
   * Create an ActionIntent with defaults.
   *
   * The id is supplied by the caller (the Engine mints it from the per-world
   * deterministic counter via `store.genId('act')`) because action ids live in
   * the serialized actionLog and must be replayable byte-for-byte. The
   * dispatcher itself is stateless and has no world to draw a counter from.
   * `id` defaults to '' so direct test callers that don't assert on action.id
   * keep working; production paths always pass a real id.
   */
  createAction(
    verb: string,
    actorId: string,
    tick: number,
    options?: Partial<Pick<ActionIntent, 'targetIds' | 'toolId' | 'parameters' | 'source'>>,
    id = '',
  ): ActionIntent {
    return {
      id,
      actorId,
      verb,
      source: 'player',
      issuedAtTick: tick,
      ...options,
    };
  }
}
