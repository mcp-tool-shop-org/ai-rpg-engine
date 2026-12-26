// observer-presentation — subjective event presentation per observer
// The same event can be described differently depending on who observes it.
// Perception clarity, faction allegiance, and cognitive bias shape how
// events are presented to each observer. One truth, many experiences.

import type {
  EngineModule,
  WorldState,
  EntityState,
  ResolvedEvent,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { getCognition, getBelief } from './cognition-core.js';
import { resolveEntityFaction, getFactionCognition } from './faction-cognition.js';
import type { FactionCognitionState } from './faction-cognition.js';
import { getPerceptionLog } from './perception-filter.js';
import type { PerceivedEvent } from './perception-filter.js';
import { getZonePropertyOrDefault } from './environment-core.js';
import { affiliationOf } from './targeting.js';
import { WorldBindingRegistry } from './world-binding.js';

// --- Types ---

/** Context available to presentation rules */
export type ObserverContext = {
  /** Observer entity */
  observer: EntityState;
  /** Perception clarity for this event (0-1, or undefined if not perceived) */
  clarity: number | undefined;
  /** Observer's faction ID */
  factionId: string | undefined;
  /** Faction cognition state (if any) */
  factionState: FactionCognitionState | undefined;
  /** Is the observer's faction hostile to the event actor? */
  isActorHostile: boolean;
  /** Environmental stability of the observer's zone */
  zoneStability: number;
  /** Observer's current suspicion level */
  suspicion: number;
};

/** A rule that transforms event presentation based on observer context */
export type PresentationRule = {
  id: string;
  /** Event type patterns this rule applies to */
  eventPatterns: string[];
  /** Priority: higher priority rules apply first (default: 0) */
  priority?: number;
  /** Condition: should this rule apply? */
  condition: (event: ResolvedEvent, ctx: ObserverContext) => boolean;
  /** Transform: modify the event's presentation for this observer */
  transform: (event: ResolvedEvent, ctx: ObserverContext) => ResolvedEvent;
};

/** Result of observer-scoped presentation */
export type ObserverPresentedEvent = ResolvedEvent & {
  /** Which observer this version is for */
  _observerId: string;
  /** Observer's perception clarity */
  _clarity: number | undefined;
  /** Which rules were applied */
  _appliedRules: string[];
};

export type ObserverPresentationConfig = {
  /** Custom presentation rules (added to built-ins) */
  rules?: PresentationRule[];
  /** Ring-buffer cap for persisted divergence records (default: 200). */
  maxDivergences?: number;
};

const DEFAULT_MAX_DIVERGENCES = 200;

type ModuleState = {
  /** Log of subjective presentations: eventId → observerId → presented payload */
  divergences: DivergenceRecord[];
  /** Registry key for rule lookup (serializable — avoids structuredClone on functions) */
  _registryId?: string;
};

export type DivergenceRecord = {
  eventId: string;
  tick: number;
  observerId: string;
  objectiveType: string;
  subjectiveDescription: string;
  appliedRules: string[];
  clarity: number | undefined;
};

// --- Rule Registry ---
// Rules contain functions (condition, transform) which can't survive structuredClone.
// We store them in a module-level registry keyed by a serializable ID,
// and persist only the ID in the world state.

const ruleRegistry = new Map<string, PresentationRule[]>();
const worldRuleRegistry = new WorldBindingRegistry<PresentationRule[]>();
const maxDivergencesByWorld = new WorldBindingRegistry<number>();

/** Explicitly drop observer-presentation bindings for a disposed WorldState. */
export function unregisterObserverPresentation(world: WorldState): void {
  worldRuleRegistry.deleteWorld(world);
  maxDivergencesByWorld.deleteWorld(world);
}

/**
 * Deterministic registry key from rule CONTENT — not just ids (F-d16bd990).
 * Rule ids are author-chosen and nothing enforces cross-pack uniqueness: two
 * DIFFERENT custom rule sets that happen to reuse the same rule id used to
 * collide onto the same key, and the second createObserverPresentation()
 * call's ruleRegistry.set(...) silently overwrote the first's entry —
 * changing how an unrelated, already-built world presents events. Each
 * rule's condition/transform source (via Function#toString) is folded into
 * the key alongside its id, so two different implementations sharing an id
 * no longer collide, while re-registering the SAME rule definitions (e.g.
 * a fresh process reconstructing the same config after a save/reload) still
 * produces the SAME key.
 */
function makeRegistryId(customRules: PresentationRule[]): string {
  if (customRules.length === 0) return 'op:builtin';
  const parts = customRules.map((r) => `${r.id}:${hashRuleContent(r)}`);
  return `op:${parts.join(',')}`;
}

/** Cheap, stable string hash (not cryptographic) over a rule's content. */
function hashRuleContent(rule: PresentationRule): string {
  const src = `${rule.priority ?? 0}|${rule.eventPatterns.join(',')}|${rule.condition.toString()}|${rule.transform.toString()}`;
  let hash = 0;
  for (let i = 0; i < src.length; i++) {
    hash = (Math.imul(31, hash) + src.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

// --- Module ---

export function createObserverPresentation(config?: ObserverPresentationConfig): EngineModule {
  const customRules = config?.rules ?? [];
  const maxDivergences = config?.maxDivergences ?? DEFAULT_MAX_DIVERGENCES;
  const allRules: PresentationRule[] = [
    ...getBuiltinRules(),
    ...customRules,
  ].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  const registryId = makeRegistryId(customRules);
  ruleRegistry.set(registryId, allRules);
  const unbinders: Array<() => void> = [];

  return {
    id: 'observer-presentation',
    version: '0.1.0',
    dependsOn: ['cognition-core', 'perception-filter'],

    register(ctx) {
      unbinders.push(worldRuleRegistry.bind(ctx, allRules));
      unbinders.push(maxDivergencesByWorld.bind(ctx, maxDivergences));

      ctx.persistence.registerNamespace('observer-presentation', (world: WorldState) => {
        worldRuleRegistry.setWorld(world, allRules);
        maxDivergencesByWorld.setWorld(world, maxDivergences);
        return {
          divergences: [],
          _registryId: registryId,
        } as ModuleState;
      });

      ctx.debug.registerInspector({
        id: 'presentation-divergences',
        label: 'Presentation Divergences',
        inspect: (world) => getModuleState(world).divergences,
      });
    },

    init(ctx) {
      const world = ctx.getWorld?.();
      if (world) {
        worldRuleRegistry.setWorld(world, allRules);
        maxDivergencesByWorld.setWorld(world, maxDivergences);
      }
    },

    teardown() {
      for (const unbind of unbinders.splice(0)) unbind();
    },
  };
}

// --- State Access ---

function getModuleState(world: WorldState, attach = false): ModuleState {
  const existing = world.modules['observer-presentation'] as ModuleState | undefined;
  if (existing) return existing;
  const fresh: ModuleState = { divergences: [] };
  if (attach) {
    world.modules['observer-presentation'] = fresh;
  }
  return fresh;
}

// --- Presentation API ---

/**
 * Present an event from a specific observer's perspective.
 * Returns the event as the observer would experience it,
 * shaped by their perception clarity, faction allegiance, and cognitive bias.
 */
export function presentForObserver(
  event: ResolvedEvent,
  observerId: string,
  world: WorldState,
  rules?: PresentationRule[],
): ObserverPresentedEvent {
  const observer = world.entities[observerId];
  if (!observer) {
    return { ...event, _observerId: observerId, _clarity: undefined, _appliedRules: [] };
  }

  const ctx = buildObserverContext(observer, event, world);
  const activeRules = rules ?? getAllRules(world);

  let transformed = { ...event };
  const appliedRules: string[] = [];

  for (const rule of activeRules) {
    if (!matchesEventPattern(event.type, rule.eventPatterns)) continue;
    if (!rule.condition(event, ctx)) continue;

    transformed = rule.transform(transformed, ctx);
    appliedRules.push(rule.id);
  }

  // Record divergence if any rules were applied
  if (appliedRules.length > 0) {
    const state = getModuleState(world, true);
    const description = (transformed.payload._subjectiveDescription as string)
      ?? transformed.type;
    state.divergences.push({
      eventId: event.id,
      tick: event.tick,
      observerId,
      objectiveType: event.type,
      subjectiveDescription: description,
      appliedRules,
      clarity: ctx.clarity,
    });
    const cap = maxDivergencesByWorld.get(world) ?? DEFAULT_MAX_DIVERGENCES;
    while (state.divergences.length > cap) {
      state.divergences.shift();
    }
  }

  return {
    ...transformed,
    _observerId: observerId,
    _clarity: ctx.clarity,
    _appliedRules: appliedRules,
  };
}

/**
 * Present an event from all observers' perspectives.
 * Returns one version per observer that perceived or was affected by the event.
 */
export function presentForAllObservers(
  event: ResolvedEvent,
  world: WorldState,
): ObserverPresentedEvent[] {
  const results: ObserverPresentedEvent[] = [];

  for (const entity of Object.values(world.entities)) {
    if (!entity.ai) continue;
    if (entity.id === event.actorId) continue; // actors know what they did

    const presented = presentForObserver(event, entity.id, world);
    results.push(presented);
  }

  return results;
}

/**
 * Get all recorded divergences — events where observers saw different versions.
 */
export function getDivergences(world: WorldState): DivergenceRecord[] {
  return getModuleState(world).divergences;
}

/**
 * Get divergences for a specific event — shows how each observer saw it.
 */
export function getEventDivergences(world: WorldState, eventId: string): DivergenceRecord[] {
  return getModuleState(world).divergences.filter((d) => d.eventId === eventId);
}

// --- Built-in Rules ---

function getBuiltinRules(): PresentationRule[] {
  return [
    // Low clarity: obscure actor identity
    {
      id: 'low-clarity-identity',
      eventPatterns: ['world.zone.entered', 'combat.*'],
      priority: 10,
      condition: (_event, ctx) => (ctx.clarity ?? 1) < 0.4,
      transform: (event, ctx) => ({
        ...event,
        payload: {
          ...event.payload,
          _subjectiveDescription: 'a shadowed figure moves nearby',
          _actorDescription: 'an indistinct shape',
          _clarityLevel: 'obscured',
        },
      }),
    },

    // Medium clarity: partial information
    {
      id: 'medium-clarity-partial',
      eventPatterns: ['world.zone.entered', 'combat.*'],
      priority: 5,
      condition: (_event, ctx) => {
        const clarity = ctx.clarity ?? 1;
        return clarity >= 0.4 && clarity < 0.7;
      },
      transform: (event, ctx) => ({
        ...event,
        payload: {
          ...event.payload,
          _subjectiveDescription: 'someone moves in the dim light',
          _actorDescription: 'a partially visible figure',
          _clarityLevel: 'partial',
        },
      }),
    },

    // Hostile faction: biased framing
    {
      id: 'hostile-faction-bias',
      eventPatterns: ['world.zone.entered'],
      priority: 3,
      condition: (_event, ctx) => ctx.isActorHostile,
      transform: (event, _ctx) => ({
        ...event,
        payload: {
          ...event.payload,
          _subjectiveDescription: 'a hostile intruder advances',
          _actorDescription: 'an enemy combatant',
          _hostileBias: true,
        },
      }),
    },

    // High suspicion: paranoid interpretation
    {
      id: 'high-suspicion-paranoia',
      eventPatterns: ['world.zone.entered'],
      priority: 2,
      condition: (_event, ctx) => ctx.suspicion > 60,
      transform: (event, _ctx) => ({
        ...event,
        payload: {
          ...event.payload,
          _subjectiveDescription: 'a suspicious figure lurks at the threshold',
          _paranoidInterpretation: true,
        },
      }),
    },

    // Unstable environment: glitched perception
    {
      id: 'unstable-environment-glitch',
      eventPatterns: ['*'],
      priority: 1,
      condition: (_event, ctx) => ctx.zoneStability < 2,
      transform: (event, _ctx) => ({
        ...event,
        payload: {
          ...event.payload,
          _environmentalDistortion: true,
          _clarityLevel: 'glitched',
        },
      }),
    },
  ];
}

// --- Internal ---

function getAllRules(world: WorldState): PresentationRule[] {
  // Prefer per-world rules (strict instance isolation, F-f4c55572)
  const perWorld = worldRuleRegistry.get(world);
  if (perWorld) return perWorld;
  // Fallback: look up rules from content-hashed registry using persisted ID
  const state = getModuleState(world);
  if (state._registryId && ruleRegistry.has(state._registryId)) {
    return ruleRegistry.get(state._registryId)!;
  }
  // Fallback: built-in only (when module not registered)
  return getBuiltinRules().sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

function buildObserverContext(
  observer: EntityState,
  event: ResolvedEvent,
  world: WorldState,
): ObserverContext {
  // Find perception clarity for this event
  let clarity: number | undefined;
  if (world.modules['perception-filter']) {
    const perceptionLog = getPerceptionLog(world, observer.id);
    const perception = perceptionLog.find((p) => p.eventId === event.id);
    clarity = perception?.clarity;
  }

  // Identity (not hostility): auto-derived members still see faction cognition.
  const factionId = resolveEntityFaction(world, observer.id);
  const factionState = factionId
    ? getFactionCognition(world, factionId)
    : undefined;

  // Hostility routes through affiliationOf (F-a07b5524, R3). Gate on both
  // entity.faction fields so the type heuristic (player vs npc → enemy)
  // cannot turn every unfactioned walk-in into an intruder. Belief overlay
  // is an independent OR so an unfactioned witness who marked the actor
  // hostile still gets the bias. The registry is not consulted here.
  let isActorHostile = false;
  const actor = event.actorId ? world.entities[event.actorId] : undefined;
  if (
    actor
    && (actor.resources.hp ?? 0) > 0
    && observer.faction
    && actor.faction
    && affiliationOf(observer, actor) === 'enemy'
  ) {
    isActorHostile = true;
  }
  if (event.actorId) {
    const cognition = getCognition(world, observer.id);
    const hostileBelief = getBelief(cognition, event.actorId, 'hostile');
    if (hostileBelief?.value === true && hostileBelief.confidence > 0.5) {
      isActorHostile = true;
    }
  }

  // Zone stability (preserve explicit 0; default to 5 only when unset — F-091e92a7)
  const zoneStability = observer.zoneId
    ? getZonePropertyOrDefault(world, observer.zoneId, 'stability', 5)
    : 5;

  // Suspicion
  const cognition = getCognition(world, observer.id);

  return {
    observer,
    clarity,
    factionId,
    factionState,
    isActorHostile,
    zoneStability,
    suspicion: cognition.suspicion,
  };
}

function matchesEventPattern(eventType: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('.*')) {
      return eventType.startsWith(pattern.slice(0, -2) + '.');
    }
    return eventType === pattern;
  });
}
