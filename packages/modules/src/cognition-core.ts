// cognition-core — AI knowledge, perception, intent, and memory

import type {
  EngineModule,
  EntityState,
  WorldState,
  ResolvedEvent,
  ScalarValue,
  ActionIntent,
  ZoneState,
} from '@ai-rpg-engine/core';
import { genId } from '@ai-rpg-engine/core';
import { hasStatus, applyStatus } from './status-core.js';
import { COMBAT_STATES } from './combat-core.js';
import { affiliationOf } from './targeting.js';
import { hazardBlocksEntry } from './hazard-interpreter.js';
import { evaluateConditions } from './condition-eval.js';
import { WorldBindingRegistry } from './world-binding.js';

// --- Knowledge Model ---

export type Belief = {
  subject: string;     // what this belief is about (entityId, zoneId, fact key)
  key: string;         // the property (e.g. "location", "hostile", "alive")
  value: ScalarValue;  // what the entity believes
  confidence: number;  // 0-1, how sure they are
  source: string;      // how they learned it: 'observed' | 'told' | 'assumed' | 'inferred'
  tick: number;        // when they learned/updated it
};

export type Memory = {
  id: string;
  type: string;        // e.g. 'saw-entity', 'heard-combat', 'was-attacked'
  tick: number;
  entityId?: string;
  zoneId?: string;
  data: Record<string, ScalarValue>;
};

export type BeliefDecayConfig = {
  /** Base decay rate per tick (default: 0.02) */
  baseRate: number;
  /** Minimum confidence before belief is pruned (default: 0.05) */
  pruneThreshold: number;
  /** Environmental instability multiplier (default: 0.5) */
  instabilityFactor: number;
};

export type CognitionState = {
  beliefs: Belief[];
  memories: Memory[];
  currentIntent: string | null;
  morale: number;      // 0-100, affects fight/flee decisions
  suspicion: number;   // 0-100, affects alert behavior
};

/**
 * Ring-buffer cap for persisted Memory[] (rides WorldStore.serialize).
 * Same shift-when-over-cap pattern as perception-filter (F-c68e150a) and
 * rumor-propagation rumorLog (F-646067f5). processBeliefDecay prunes
 * beliefs only; memories need their own cap.
 */
export const DEFAULT_MAX_MEMORIES = 200;

// --- Perception ---

export type PerceptionCheck = {
  /** Can the observer detect the target? */
  observerId: string;
  targetId: string;
  /** Detection difficulty (higher = harder to detect) */
  difficulty: number;
  /** What stat governs perception for this check */
  stat: string;
  /** Environment modifiers */
  modifiers: { source: string; value: number }[];
};

export type PerceptionResult = {
  detected: boolean;
  roll: number;
  threshold: number;
  observerId: string;
  targetId: string;
};

// --- Intent Selection ---

export type IntentOption = {
  verb: string;
  targetIds?: string[];
  priority: number;    // higher = more likely
  reason: string;      // why AI chose this
};

export type IntentProfile = {
  id: string;
  /** Generate possible intents given entity state and cognition */
  evaluate: (entity: EntityState, cognition: CognitionState, world: WorldState) => IntentOption[];
};

// --- Module ---

const DEFAULT_MORALE = 70;
const DEFAULT_SUSPICION = 0;

export type CognitionCoreConfig = {
  profiles?: IntentProfile[];
  decay?: Partial<BeliefDecayConfig>;
  /** Map entity tags to morale flee thresholds. Default threshold: 15. */
  moraleFleeThresholds?: Record<string, number>;
};

/** Formula id publishing this engine's registered intent profiles at construction. */
export const COGNITION_PROFILES_FORMULA = 'cognition-core:profiles';

const DEFAULT_DECAY: BeliefDecayConfig = {
  baseRate: 0.02,
  pruneThreshold: 0.05,
  instabilityFactor: 0.5,
};

const decayConfigByWorld = new WorldBindingRegistry<BeliefDecayConfig>();

export function createCognitionCore(configOrProfiles?: CognitionCoreConfig | IntentProfile[]): EngineModule {
  // Support both old (profiles array) and new (config object) signatures
  const config: CognitionCoreConfig = Array.isArray(configOrProfiles)
    ? { profiles: configOrProfiles }
    : (configOrProfiles ?? {});

  // Built-ins first, so every profile id shipped in starter content
  // ('aggressive', 'cautious', 'territorial', 'calculating', 'passive',
  // 'follower') resolves out of the box; config-passed profiles override by id.
  const profileMap = new Map<string, IntentProfile>();
  for (const p of BUILTIN_INTENT_PROFILES) {
    profileMap.set(p.id, p);
  }
  for (const p of config.profiles ?? []) {
    profileMap.set(p.id, p);
  }
  const registeredProfiles: readonly IntentProfile[] = [...profileMap.values()];

  const decayConfig: BeliefDecayConfig = { ...DEFAULT_DECAY, ...config.decay };
  const moraleFleeThresholds = config.moraleFleeThresholds ?? {};
  const unbinders: Array<() => void> = [];

  return {
    id: 'cognition-core',
    version: '0.2.0',

    register(ctx) {
      unbinders.push(decayConfigByWorld.bind(ctx, decayConfig));
      ctx.persistence.registerNamespace('cognition-core', (world: WorldState) => {
        decayConfigByWorld.setWorld(world, decayConfig);
        return {
          entityCognition: {} as Record<string, CognitionState>,
        };
      });
      ctx.formulas.register(COGNITION_PROFILES_FORMULA, () => registeredProfiles);

      // Per-tick defeat morale budget (cap at -20 per entity per tick).
      // Tick-stamped rather than cleared on a 'tick.start' event: the engine
      // never emits tick.start (advanceTick only does meta.tick++), so a
      // clear-on-tick.start listener never fires and the per-tick cap would
      // silently become a per-GAME cap. Each entry records the tick it was set;
      // an entry from a previous tick reads as zero spent (a fresh budget).
      const defeatMoraleBudget = new Map<string, { tick: number; spent: number }>();

      // Listen to events to update entity knowledge
      ctx.events.on('world.zone.entered', (event, world) => {
        updatePerceptions(event, world, getModuleState(world));
      });

      ctx.events.on('combat.contact.hit', (event, world) => {
        recordCombatMemory(event, world, getModuleState(world));
      });

      ctx.events.on('combat.contact.miss', (event, world) => {
        recordCombatMemory(event, world, getModuleState(world));
        // Attacker frustration: morale -2 on miss
        const attackerId = event.payload.attackerId as string;
        const attacker = world.entities[attackerId];
        if (attacker?.ai) {
          const cog = getCognition(world, attackerId);
          const prev = cog.morale;
          cog.morale = Math.max(0, cog.morale - 2);
          if (prev !== cog.morale) {
            ctx.events.emit(makeCognitionEvent('combat.morale.shift', event.tick, {
              entityId: attackerId,
              delta: -2,
              previous: prev,
              current: cog.morale,
              reason: 'miss',
            }));
          }
        }
      });

      // Morale loss on taking damage — proportional to damage/hp, mitigated by will
      ctx.events.on('combat.damage.applied', (event, world) => {
        const targetId = event.payload.targetId as string;
        const target = world.entities[targetId];
        if (!target?.ai) return;

        const cog = getCognition(world, targetId);
        const damage = event.payload.damage as number;
        const previousHp = event.payload.previousHp as number;
        const maxHpEstimate = Math.max(1, previousHp); // best proxy since maxHp not always stored
        const ratio = Math.min(1, damage / maxHpEstimate);

        const will = target.stats.will ?? 3;
        const rawLoss = Math.round(-5 + ratio * -20); // -5 to -25
        const willMitigation = Math.max(0.3, 1 - (will - 3) * 0.1); // will 3=1.0, will 10=0.3
        const mitigatedLoss = Math.round(rawLoss * willMitigation);

        const prev = cog.morale;
        cog.morale = Math.max(0, Math.min(100, cog.morale + mitigatedLoss));

        if (prev !== cog.morale) {
          ctx.events.emit(makeCognitionEvent('combat.morale.shift', event.tick, {
            entityId: targetId,
            delta: mitigatedLoss,
            previous: prev,
            current: cog.morale,
            reason: 'damage',
            will,
          }));
        }

        // Will hold: high-will entity shrugged off significant morale loss
        if (will >= 7 && rawLoss < -15 && mitigatedLoss > -8) {
          ctx.events.emit(makeCognitionEvent('combat.will.hold', event.tick, {
            entityId: targetId,
            rawLoss,
            mitigatedLoss,
            will,
          }));
        }
      });

      ctx.events.on('combat.entity.defeated', (event, world) => {
        // F-76f131bd: when perception-filter is loaded, it gates belief/memory
        // propagation for who sees/hears the defeat, while defeat-morale shifts
        // (affiliation check, killer boost, will mitigation, per-tick cap,
        // FLEEING, combat.morale.flee, combat.morale.rout) still run here.
        if (!world.modules['perception-filter']) {
          const cogState = getModuleState(world);
          broadcastBelief(world, cogState, event.payload.entityId as string, 'alive', false, event.tick);
        }

        // Morale shifts for entities in same zone
        const defeatedId = event.payload.entityId as string;
        const killerId = event.payload.defeatedBy as string;
        const defeated = world.entities[defeatedId];
        const zone = defeated?.zoneId;
        if (!zone) return;

        for (const entity of Object.values(world.entities)) {
          if (entity.id === defeatedId) continue;
          if (entity.zoneId !== zone || !entity.ai) continue;
          if ((entity.resources.hp ?? 0) <= 0) continue;

          const cog = getCognition(world, entity.id);
          const prev = cog.morale;
          let delta = 0;
          let reason = '';

          if (entity.id === killerId) {
            // Killer gets morale boost
            delta = 8;
            reason = 'killed_enemy';
          } else {
            // Witness: check relationship to defeated
            const hostileBelief = getBelief(cog, defeatedId, 'hostile');
            if (hostileBelief?.value === true) {
              // Known hostile was defeated — morale boost
              delta = 5;
              reason = 'enemy_defeated';
            } else {
              // Check if ally (shared faction profile or tags)
              const isAlly = (entity.ai?.profileId && defeated?.ai?.profileId && entity.ai.profileId === defeated.ai.profileId)
                || entity.tags.some(t => t !== 'enemy' && t !== 'npc' && defeated?.tags.includes(t));
              if (isAlly) {
                delta = -12;
                reason = 'ally_defeated';
              }
            }
          }

          // Apply will mitigation to negative defeat morale shifts
          if (delta < 0) {
            const will = entity.stats.will ?? 3;
            const willMitigation = Math.max(0.3, 1 - (will - 3) * 0.1);
            delta = Math.round(delta * willMitigation);

            // Per-tick morale loss cap (-20 max per entity per tick)
            const prevBudget = defeatMoraleBudget.get(entity.id);
            const spent = prevBudget && prevBudget.tick === event.tick ? prevBudget.spent : 0;
            const remaining = Math.max(0, 20 + spent); // spent is negative
            if (remaining <= 0) {
              delta = 0;
            } else if (-delta > remaining) {
              delta = -remaining;
            }
            if (delta !== 0) {
              defeatMoraleBudget.set(entity.id, { tick: event.tick, spent: spent + delta });
            }
          }

          if (delta !== 0) {
            cog.morale = Math.max(0, Math.min(100, cog.morale + delta));
            ctx.events.emit(makeCognitionEvent('combat.morale.shift', event.tick, {
              entityId: entity.id,
              delta,
              previous: prev,
              current: cog.morale,
              reason,
            }));
          }
        }
      });

      // Morale-triggered FLEEING: auto-apply FLEEING when morale drops below threshold
      ctx.events.on('combat.morale.shift', (event: ResolvedEvent, world: WorldState) => {
        const entityId = event.payload.entityId as string;
        const entity = world.entities[entityId];
        if (!entity?.ai || (entity.resources.hp ?? 0) <= 0) return;
        if (hasStatus(entity, COMBAT_STATES.FLEEING)) return;

        const morale = event.payload.current as number;
        const will = entity.stats.will ?? 3;
        const willShift = Math.min(10, Math.max(0, (will - 3) * 3));
        const packThreshold = findPackFleeThreshold(entity, moraleFleeThresholds);
        const threshold = Math.max(0, packThreshold - willShift);

        if (threshold > 0 && morale <= threshold) {
          const statusEvt = applyStatus(entity, COMBAT_STATES.FLEEING, event.tick, {
            duration: 3, sourceId: 'morale_collapse',
          }, world);
          ctx.events.emit(statusEvt);
          ctx.events.emit(makeCognitionEvent('combat.morale.flee', event.tick, {
            entityId,
            entityName: entity.name,
            morale,
            threshold,
            reason: event.payload.reason,
          }));
        }

        // Rout penalty: alone after ally defeat, morale ≤ 20.
        // "Living ally" routes through the shared affiliationOf predicate so a
        // same-faction companion of a different `type` counts (faction compare
        // when both sides carry one; legacy same-`type` heuristic otherwise).
        if (morale <= 20 && event.payload.reason === 'ally_defeated') {
          const zone = entity.zoneId;
          const hasAllies = zone && Object.values(world.entities).some(
            e => e.zoneId === zone && affiliationOf(entity, e) === 'ally' && (e.resources.hp ?? 0) > 0,
          );
          if (!hasAllies) {
            const cog = getCognition(world, entityId);
            const prev = cog.morale;
            // Rout penalty bounded by per-tick cap
            let routDelta = -10;
            const prevBudget = defeatMoraleBudget.get(entityId);
            const spent = prevBudget && prevBudget.tick === event.tick ? prevBudget.spent : 0;
            const remaining = Math.max(0, 20 + spent);
            if (remaining <= 0) routDelta = 0;
            else if (-routDelta > remaining) routDelta = -remaining;
            if (routDelta !== 0) {
              defeatMoraleBudget.set(entityId, { tick: event.tick, spent: spent + routDelta });
              cog.morale = Math.max(0, cog.morale + routDelta);
              ctx.events.emit(makeCognitionEvent('combat.morale.rout', event.tick, {
                entityId,
                entityName: entity.name,
                delta: routDelta,
                previous: prev,
                current: cog.morale,
              }));
            }
          }
        }
      });

      // Guard absorb stabilizes morale
      ctx.events.on('combat.guard.absorbed', (event, world) => {
        const entityId = event.payload.entityId as string;
        const entity = world.entities[entityId];
        if (!entity?.ai) return;

        const cog = getCognition(world, entityId);
        const prev = cog.morale;
        cog.morale = Math.min(100, cog.morale + 3);
        if (prev !== cog.morale) {
          ctx.events.emit(makeCognitionEvent('combat.morale.shift', event.tick, {
            entityId,
            delta: 3,
            previous: prev,
            current: cog.morale,
            reason: 'guard_absorb',
          }));
        }
      });

      // Knowledge decay — process on tick
      ctx.actions.registerVerb('cognition-tick', (_action, world) => {
        processBeliefDecay(world, decayConfig);
        return [];
      });
    },

    init(ctx) {
      const world = ctx.getWorld?.();
      if (world) decayConfigByWorld.setWorld(world, decayConfig);
    },

    teardown() {
      for (const unbind of unbinders.splice(0)) unbind();
    },
  };
}

// --- Cognition State Helpers ---

function getModuleState(world: WorldState): Record<string, CognitionState> {
  const mod = world.modules['cognition-core'] as { entityCognition: Record<string, CognitionState> } | undefined;
  return mod?.entityCognition ?? {};
}

export function getCognition(world: WorldState, entityId: string): CognitionState {
  const cogStates = getModuleState(world);
  if (!cogStates[entityId]) {
    cogStates[entityId] = {
      beliefs: [],
      memories: [],
      currentIntent: null,
      morale: DEFAULT_MORALE,
      suspicion: DEFAULT_SUSPICION,
    };
  }
  return cogStates[entityId];
}

// --- Belief Operations ---

export function setBelief(
  cognition: CognitionState,
  subject: string,
  key: string,
  value: ScalarValue,
  confidence: number,
  source: string,
  tick: number,
): void {
  const existing = cognition.beliefs.find(
    (b) => b.subject === subject && b.key === key,
  );
  if (existing) {
    // Update if new info is more confident or more recent
    if (confidence >= existing.confidence || tick > existing.tick) {
      existing.value = value;
      existing.confidence = Math.min(1, confidence);
      existing.source = source;
      existing.tick = tick;
    }
  } else {
    cognition.beliefs.push({ subject, key, value, confidence, source, tick });
  }
}

/**
 * Accepts any object exposing `.beliefs` — narrower than the full
 * CognitionState, which is all this function ever touches (F-0eb004fc). A
 * full CognitionState is structurally assignable here, so no existing caller
 * changes; callers holding only a narrowed `{ beliefs: Belief[] }` shape
 * (e.g. rumor-propagation.ts's extractRelevantBeliefs) no longer need an
 * `as any` escape hatch to call this. If this function's implementation ever
 * needs another CognitionState field, that access now fails to compile right
 * here instead of silently working through a stale cast at every call site.
 */
export function getBelief(
  cognition: Pick<CognitionState, 'beliefs'>,
  subject: string,
  key: string,
): Belief | undefined {
  return cognition.beliefs.find((b) => b.subject === subject && b.key === key);
}

export function getBeliefValue(
  cognition: CognitionState,
  subject: string,
  key: string,
): ScalarValue | undefined {
  return getBelief(cognition, subject, key)?.value;
}

/** Does this entity believe something to be true? */
export function believes(
  cognition: CognitionState,
  subject: string,
  key: string,
  value?: ScalarValue,
): boolean {
  const belief = getBelief(cognition, subject, key);
  if (!belief) return false;
  if (value !== undefined) return belief.value === value;
  return true;
}

// --- Memory Operations ---

export function addMemory(
  world: WorldState,
  cognition: CognitionState,
  type: string,
  tick: number,
  data: Record<string, ScalarValue>,
  entityId?: string,
  zoneId?: string,
): void {
  cognition.memories.push({
    // Memory ids are serialized in cognition state, so they must be deterministic
    // and per-instance — minted from the world's serialized counter, not the
    // deprecated process-global `nextId`.
    id: genId(world, 'mem'),
    type,
    tick,
    entityId,
    zoneId,
    data,
  });
  // Ring-buffer cap (F-646067f5): one push per call, so a single shift
  // keeps the invariant; the while also self-heals memories persisted
  // over-cap by an older save.
  while (cognition.memories.length > DEFAULT_MAX_MEMORIES) {
    cognition.memories.shift();
  }
}

export function getMemories(
  cognition: CognitionState,
  type?: string,
): Memory[] {
  if (!type) return cognition.memories;
  return cognition.memories.filter((m) => m.type === type);
}

export function getRecentMemories(
  cognition: CognitionState,
  withinTicks: number,
  currentTick: number,
): Memory[] {
  return cognition.memories.filter((m) => currentTick - m.tick <= withinTicks);
}

// --- Perception ---

export function checkPerception(
  observer: EntityState,
  target: EntityState,
  world: WorldState,
  perceptionStat: string,
  baseDifficulty: number,
): PerceptionResult {
  const modifiers: { source: string; value: number }[] = [];

  // Zone light affects detection
  const zone = world.zones[observer.zoneId ?? ''];
  if (zone) {
    const light = zone.light ?? 5;
    // Low light makes detection harder
    modifiers.push({ source: 'light', value: (light - 5) * 2 });
  }

  // Target visibility
  if (target.visibility?.hidden) {
    modifiers.push({ source: 'hidden', value: -20 });
  }

  // Observer stat
  const statValue = observer.stats[perceptionStat] ?? 5;
  const totalModifier = modifiers.reduce((sum, m) => sum + m.value, 0);
  const threshold = baseDifficulty - totalModifier;

  // Deterministic roll based on tick + IDs + world seed (F-72031a20; seed 0 = back-compatible)
  const roll = deterministicRoll(world.meta.tick, observer.id, target.id, world.meta.seed);
  const perceptionScore = statValue * 7 + roll;

  return {
    detected: perceptionScore >= threshold,
    roll: perceptionScore,
    threshold,
    observerId: observer.id,
    targetId: target.id,
  };
}

// --- Intent Selection ---

export function selectIntent(
  entity: EntityState,
  cognition: CognitionState,
  world: WorldState,
  profile: IntentProfile,
): IntentOption | null {
  const options = profile.evaluate(entity, cognition, world);
  if (options.length === 0) return null;

  // Pick highest priority
  options.sort((a, b) => b.priority - a.priority);
  return options[0];
}

/** Built-in aggressive profile: attack visible hostiles, flee when low morale */
export const aggressiveProfile: IntentProfile = {
  id: 'aggressive',
  evaluate(entity, cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other combat intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    // Will-shifted morale thresholds: high-will NPCs hold ground longer
    const willShift = Math.min(10, Math.max(0, ((entity.stats.will ?? 3) - 3) * 3));

    // Find entities in same zone
    const nearby = Object.values(world.entities).filter(
      (e) => e.id !== entity.id && e.zoneId === zone && (e.resources.hp ?? 0) > 0,
    );

    // Check for known hostiles
    for (const target of nearby) {
      const isHostile = believes(cognition, target.id, 'hostile', true)
        || target.tags.includes('player')
        || target.tags.includes('enemy');

      if (isHostile) {
        if (cognition.morale <= 30 - willShift) {
          // Low morale — disengage if possible, else flee
          const zoneState = world.zones[zone ?? ''];
          const disengagePriority = hasStatus(entity, COMBAT_STATES.EXPOSED) ? 95 : 85;
          if (zoneState?.neighbors.length) {
            options.push({
              verb: 'disengage',
              priority: disengagePriority,
              reason: 'disengage: low morale',
            });
          }
        } else if (cognition.morale <= 50 - willShift && (entity.resources.hp ?? 0) < ((entity.resources.maxHp ?? 30) * 0.4)) {
          // Moderate morale but hurt — guard
          options.push({
            verb: 'guard',
            priority: 70,
            reason: 'guard: wounded',
          });
        } else {
          // Confident — attack, but deprioritize guarded targets
          let attackPriority = 80 + cognition.suspicion * 0.2;
          if (hasStatus(target, COMBAT_STATES.GUARDED)) attackPriority -= 5;
          options.push({
            verb: 'attack',
            targetIds: [target.id],
            priority: attackPriority,
            reason: `attack hostile: ${target.name}`,
          });
        }
      }
    }

    // Default: idle/inspect
    if (options.length === 0) {
      options.push({
        verb: 'inspect',
        priority: 10,
        reason: 'idle: nothing to do',
      });
    }

    return options;
  },
};

/** Built-in cautious profile: observe first, attack only when confident */
export const cautiousProfile: IntentProfile = {
  id: 'cautious',
  evaluate(entity, cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other combat intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    // Will-shifted morale thresholds: high-will NPCs hold ground longer
    const willShift = Math.min(10, Math.max(0, ((entity.stats.will ?? 3) - 3) * 3));

    const nearby = Object.values(world.entities).filter(
      (e) => e.id !== entity.id && e.zoneId === zone && (e.resources.hp ?? 0) > 0,
    );

    for (const target of nearby) {
      const hostileBelief = getBelief(cognition, target.id, 'hostile');
      const isKnownHostile = hostileBelief && hostileBelief.value === true && hostileBelief.confidence > 0.6;

      if (isKnownHostile) {
        if (cognition.morale <= 30 - willShift) {
          // Very low morale — disengage
          const zoneState = world.zones[zone ?? ''];
          if (zoneState?.neighbors.length) {
            options.push({
              verb: 'disengage',
              priority: 80,
              reason: 'disengage: morale collapsed',
            });
          }
        } else if (cognition.morale <= 50 - willShift) {
          // Moderate morale — guard defensively
          options.push({
            verb: 'guard',
            priority: 65,
            reason: 'guard: cautious under pressure',
          });
        } else {
          // Confident — attack, but deprioritize guarded targets
          let attackPriority = 60;
          if (hasStatus(target, COMBAT_STATES.GUARDED)) attackPriority -= 5;
          options.push({
            verb: 'attack',
            targetIds: [target.id],
            priority: attackPriority,
            reason: `attack confirmed hostile: ${target.name}`,
          });
        }
      } else if (cognition.suspicion > 50) {
        // Suspicious but not sure — watch
        options.push({
          verb: 'inspect',
          targetIds: [target.id],
          priority: 40,
          reason: `suspicious of: ${target.name}`,
        });
      }
    }

    if (options.length === 0) {
      options.push({
        verb: 'inspect',
        priority: 10,
        reason: 'idle: scanning',
      });
    }

    return options;
  },
};

/**
 * Built-in territorial profile: holds its zone. Attacks intruders on contact
 * (place-triggered — presence in the zone is hostile evidence enough), lets
 * fleeing targets go rather than pursue them out of its territory, and guards
 * its ground when no valid target is present. Even at low morale it digs in
 * and guards instead of abandoning the zone; only a full morale COLLAPSE
 * (the FLEEING status applied by this module's morale listener) makes it leave.
 */
export const territorialProfile: IntentProfile = {
  id: 'territorial',
  evaluate(entity, cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other combat intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    // Will-shifted morale thresholds: high-will NPCs hold ground longer
    const willShift = Math.min(10, Math.max(0, ((entity.stats.will ?? 3) - 3) * 3));

    // Find entities in same zone
    const nearby = Object.values(world.entities).filter(
      (e) => e.id !== entity.id && e.zoneId === zone && (e.resources.hp ?? 0) > 0,
    );

    for (const target of nearby) {
      // An intruder is anyone in this entity's zone that reads as an enemy
      // (faction predicate) or is a believed hostile. Allies are never intruders.
      const isIntruder = affiliationOf(entity, target) === 'enemy'
        || believes(cognition, target.id, 'hostile', true);
      if (!isIntruder) continue;

      if (hasStatus(target, COMBAT_STATES.FLEEING)) {
        // Do not pursue — the zone is what matters, not the kill.
        options.push({
          verb: 'guard',
          priority: 60,
          reason: `hold zone: ${target.name} is fleeing, let them go`,
        });
      } else if (cognition.morale <= 20 - willShift) {
        // Low morale — a territorial defender holds ground rather than abandon
        // its zone. (Morale collapse still routes through FLEEING above.)
        options.push({
          verb: 'guard',
          priority: 75,
          reason: 'guard: holding ground despite low morale',
        });
      } else {
        // Defend the territory — attack, but deprioritize guarded targets
        let attackPriority = 85 + cognition.suspicion * 0.1;
        if (hasStatus(target, COMBAT_STATES.GUARDED)) attackPriority -= 5;
        options.push({
          verb: 'attack',
          targetIds: [target.id],
          priority: attackPriority,
          reason: `attack intruder: ${target.name}`,
        });
      }
    }

    // No valid target — guard the territory instead of idling
    if (options.length === 0) {
      options.push({
        verb: 'guard',
        priority: 30,
        reason: 'guard: holding territory',
      });
    }

    return options;
  },
};

/**
 * Built-in calculating profile: strikes only from advantage — a weakened
 * target (below half hp), favorable numbers (its side outnumbers the threats),
 * or an off-guard target (EXPOSED / OFF_BALANCE). A guarded, healthy target is
 * a low-percentage attack and is never taken. With no advantage it observes
 * (inspect) while healthy or keeps its guard up while hurt, and it cuts losses
 * decisively when morale collapses.
 */
export const calculatingProfile: IntentProfile = {
  id: 'calculating',
  evaluate(entity, cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other combat intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    // Will-shifted morale thresholds: high-will NPCs hold ground longer
    const willShift = Math.min(10, Math.max(0, ((entity.stats.will ?? 3) - 3) * 3));

    const nearby = Object.values(world.entities).filter(
      (e) => e.id !== entity.id && e.zoneId === zone && (e.resources.hp ?? 0) > 0,
    );

    const threats = nearby.filter(
      (t) => affiliationOf(entity, t) === 'enemy' || believes(cognition, t.id, 'hostile', true),
    );
    // A believed-hostile ally (a traitor) counts as a threat, never as backup.
    const allyCount = nearby.filter(
      (t) => affiliationOf(entity, t) === 'ally' && !threats.includes(t),
    ).length;
    const numbersFavor = threats.length > 0 && allyCount + 1 > threats.length;

    // Morale collapsed — a calculating fighter cuts losses decisively.
    // Priority 95 outranks every attack option (max 90) when an exit exists;
    // cornered (no exit), it falls through to the advantage calculus below.
    if (threats.length > 0 && cognition.morale <= 30 - willShift) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 95,
          reason: 'disengage: odds no longer acceptable',
        });
      }
    }

    for (const target of threats) {
      const targetHp = target.resources.hp ?? 0;
      const targetMaxHp = target.resources.maxHp ?? target.resources.hp ?? 30;
      const targetHpRatio = targetMaxHp > 0 ? targetHp / targetMaxHp : 0;
      const weakened = targetHpRatio < 0.5;
      const offGuard = hasStatus(target, COMBAT_STATES.EXPOSED)
        || hasStatus(target, COMBAT_STATES.OFF_BALANCE);
      const guarded = hasStatus(target, COMBAT_STATES.GUARDED);

      // Advantage calculus: strike only when the odds favor it. A guarded,
      // healthy target is a low-percentage attack — never take it.
      const advantaged = (weakened || numbersFavor || offGuard) && !(guarded && !weakened);

      if (advantaged) {
        let attackPriority = 75;
        if (weakened) attackPriority += 10;
        if (offGuard) attackPriority += 5;
        if (guarded) attackPriority -= 5;
        const edge = weakened ? 'weakened' : numbersFavor ? 'numbers' : 'off-guard';
        options.push({
          verb: 'attack',
          targetIds: [target.id],
          priority: attackPriority,
          reason: `attack advantaged (${edge}): ${target.name}`,
        });
      } else {
        const ownHp = entity.resources.hp ?? 0;
        const ownMaxHp = entity.resources.maxHp ?? entity.resources.hp ?? 30;
        const ownRatio = ownMaxHp > 0 ? ownHp / ownMaxHp : 0;
        if (ownRatio < 0.6) {
          options.push({
            verb: 'guard',
            priority: 55,
            reason: 'guard: no advantage, staying defensive',
          });
        } else {
          options.push({
            verb: 'inspect',
            targetIds: [target.id],
            priority: 50,
            reason: `observe: waiting for an advantage over ${target.name}`,
          });
        }
      }
    }

    if (options.length === 0) {
      options.push({
        verb: 'inspect',
        priority: 10,
        reason: 'idle: assessing',
      });
    }

    return options;
  },
};

/**
 * Built-in passive profile: non-combatant default (used by World Forge for
 * npc, merchant, and quest-giver roles). Never proposes a hostile intent
 * regardless of perceived threats, idles/inspects peacefully, and disengages
 * through the FLEEING path when morale collapses.
 */
export const passiveProfile: IntentProfile = {
  id: 'passive',
  evaluate(entity, _cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    options.push({
      verb: 'inspect',
      priority: 10,
      reason: 'idle: passive',
    });

    return options;
  },
};

function canFollowerEnterZone(world: WorldState, zoneId: string, entity: EntityState): boolean {
  const zone = world.zones[zoneId];
  if (!zone) return false;
  if (zone.entryGate?.mode === 'hard') {
    const { met } = evaluateConditions(zone.entryGate.conditions ?? [], world, entity.id);
    if (!met) return false;
  }
  if (hazardBlocksEntry(world, zoneId, entity).blocked) return false;
  return true;
}

function findNextStepTowardZone(
  world: WorldState,
  fromZoneId: string,
  toZoneId: string,
  entity?: EntityState,
): string | undefined {
  const start = world.zones[fromZoneId];
  if (!start || !world.zones[toZoneId]) return undefined;

  const visited = new Set<string>([fromZoneId]);
  const queue: Array<{ zoneId: string; firstStep: string }> = [];

  for (const neighbor of start.neighbors) {
    if (!world.zones[neighbor] || visited.has(neighbor)) continue;
    if (entity && !canFollowerEnterZone(world, neighbor, entity)) continue;
    if (neighbor === toZoneId) return neighbor;
    visited.add(neighbor);
    queue.push({ zoneId: neighbor, firstStep: neighbor });
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const zone = world.zones[current.zoneId];
    for (const neighbor of zone.neighbors) {
      if (!world.zones[neighbor] || visited.has(neighbor)) continue;
      if (entity && !canFollowerEnterZone(world, neighbor, entity)) continue;
      if (neighbor === toZoneId) return current.firstStep;
      visited.add(neighbor);
      queue.push({ zoneId: neighbor, firstStep: current.firstStep });
    }
  }

  return undefined;
}

/**
 * Built-in follower profile: companion default (used by World Forge for
 * companion roles). Follows the player one step along a neighbor path when
 * apart, idles/inspects in the player's zone, never proposes a hostile intent
 * regardless of perceived threats, and disengages through the FLEEING path
 * when morale collapses.
 */
export const followerProfile: IntentProfile = {
  id: 'follower',
  evaluate(entity, _cognition, world) {
    const options: IntentOption[] = [];
    const zone = entity.zoneId;

    // Fleeing entities can only disengage — suppress all other intents
    if (hasStatus(entity, COMBAT_STATES.FLEEING)) {
      const zoneState = world.zones[zone ?? ''];
      if (zoneState?.neighbors.length) {
        options.push({
          verb: 'disengage',
          priority: 100,
          reason: 'disengage: fleeing',
        });
      }
      return options;
    }

    const player = world.entities[world.playerId];
    const playerZone = player?.zoneId ?? world.locationId;
    if (player && entity.id !== world.playerId && zone && playerZone && zone !== playerZone) {
      const nextZone = findNextStepTowardZone(world, zone, playerZone, entity);
      if (nextZone) {
        options.push({
          verb: 'move',
          targetIds: [nextZone],
          priority: 60,
          reason: `follow player: move toward ${playerZone}`,
        });
        return options;
      }
    }

    options.push({
      verb: 'inspect',
      priority: 10,
      reason: 'idle: follower',
    });

    return options;
  },
};

// --- Built-in Profile Registry ---

/**
 * All built-in intent profiles, in id-resolution order. Content references
 * these by `entity.ai.profileId` — the six shipped ids are 'aggressive',
 * 'cautious', 'territorial', 'calculating', 'passive', and 'follower'.
 * `createCognitionCore` seeds its profile map from this list (config-passed
 * profiles override by id), and `resolveIntentProfile` / `selectActionForEntity`
 * resolve against it.
 */
export const BUILTIN_INTENT_PROFILES: readonly IntentProfile[] = [
  aggressiveProfile,
  cautiousProfile,
  territorialProfile,
  calculatingProfile,
  passiveProfile,
  followerProfile,
];

/**
 * Return the intent profiles registered on `engine` by cognition-core,
 * falling back to `BUILTIN_INTENT_PROFILES` when cognition-core is absent.
 */
export function getRegisteredIntentProfiles(
  engine: { formulas: { has: (id: string) => boolean; get: (id: string) => () => unknown } },
): IntentProfile[] {
  if (engine.formulas.has(COGNITION_PROFILES_FORMULA)) {
    const registered = engine.formulas.get(COGNITION_PROFILES_FORMULA)();
    if (Array.isArray(registered)) return [...(registered as IntentProfile[])];
  }
  return [...BUILTIN_INTENT_PROFILES];
}

/**
 * Resolve an intent profile by id. Caller-supplied `extraProfiles` win over
 * built-ins (same override rule as `createCognitionCore`'s config.profiles).
 * Returns undefined when the id matches nothing.
 */
export function resolveIntentProfile(
  profileId: string,
  extraProfiles?: readonly IntentProfile[],
): IntentProfile | undefined {
  return extraProfiles?.find((p) => p.id === profileId)
    ?? BUILTIN_INTENT_PROFILES.find((p) => p.id === profileId);
}

/** Result of `selectActionForEntity` — the chosen action plus the full option list. */
export type EntityActionSelection = {
  entityId: string;
  /** Profile id the entity asked for (`entity.ai.profileId`). */
  requestedProfileId: string;
  /** Profile that actually evaluated (differs from requested when the fallback engaged). */
  profileId: string;
  /** True when the requested id resolved to nothing and the fallback profile ran instead. */
  usedFallback: boolean;
  /** Chosen action — the highest-priority option. */
  verb: string;
  targetIds?: string[];
  reason: string;
  /** Every evaluated option, highest priority first (`options[0]` is the chosen one). */
  options: IntentOption[];
};

/**
 * One-call AI turn driver: resolve `entityId`'s intent profile from its
 * `ai.profileId` and return the chosen action. This is the convenience the
 * per-hostile turn loop calls — no manual getCognition / resolve / selectIntent
 * plumbing.
 *
 * Resolution order: `opts.profiles` (caller overrides) → built-ins. An unknown
 * profile id falls back to `opts.fallbackProfileId` (default 'aggressive') so a
 * content typo degrades to a sensible behavior instead of an NPC that never
 * acts — the `usedFallback` flag lets drivers log the mismatch.
 *
 * Returns null (no action) when the entity is missing, has no `ai` state, or
 * is downed (`(hp ?? 0) <= 0` — the same liveness convention the profiles use).
 *
 * Deterministic: pure over (world, entityId, opts); the option sort is stable,
 * so ties keep the profile's own evaluation order (same rule as selectIntent).
 */
export function selectActionForEntity(
  world: WorldState,
  entityId: string,
  opts?: { profiles?: readonly IntentProfile[]; fallbackProfileId?: string },
): EntityActionSelection | null {
  const entity = world.entities[entityId];
  if (!entity?.ai) return null;
  if ((entity.resources.hp ?? 0) <= 0) return null;

  const requestedProfileId = entity.ai.profileId;
  let profile = resolveIntentProfile(requestedProfileId, opts?.profiles);
  let usedFallback = false;
  if (!profile) {
    profile = resolveIntentProfile(opts?.fallbackProfileId ?? 'aggressive', opts?.profiles);
    usedFallback = true;
  }
  if (!profile) return null; // unknown fallback id too — nothing to evaluate

  const cognition = getCognition(world, entityId);
  const options = [...profile.evaluate(entity, cognition, world)]
    .sort((a, b) => b.priority - a.priority);
  if (options.length === 0) return null;

  const chosen = options[0];
  return {
    entityId,
    requestedProfileId,
    profileId: profile.id,
    usedFallback,
    verb: chosen.verb,
    targetIds: chosen.targetIds,
    reason: chosen.reason,
    options,
  };
}

// --- Internal Helpers ---

function updatePerceptions(event: ResolvedEvent, world: WorldState, cogStates: Record<string, CognitionState>): void {
  // If perception-filter is loaded, it handles filtered awareness
  if (world.modules['perception-filter']) return;

  const zoneId = event.payload.zoneId as string;
  const actorId = event.actorId;
  if (!actorId || !zoneId) return;

  // All AI entities in the zone become aware of the new arrival
  for (const entity of Object.values(world.entities)) {
    if (entity.id === actorId) continue;
    if (entity.zoneId !== zoneId) continue;
    if (!entity.ai) continue;

    const cog = getCognition(world, entity.id);
    setBelief(cog, actorId, 'location', zoneId, 0.9, 'observed', event.tick);
    setBelief(cog, actorId, 'present', true, 1.0, 'observed', event.tick);
    addMemory(world, cog, 'saw-entity', event.tick, { entityId: actorId, zoneId }, actorId, zoneId);
  }
}

function recordCombatMemory(event: ResolvedEvent, world: WorldState, cogStates: Record<string, CognitionState>): void {
  const attackerId = event.payload.attackerId as string;
  const targetId = event.payload.targetId as string;
  if (!attackerId || !targetId) return;

  // Target ALWAYS knows attacker is hostile (direct experience, no perception needed)
  const target = world.entities[targetId];
  if (target?.ai) {
    const cog = getCognition(world, targetId);
    setBelief(cog, attackerId, 'hostile', true, 1.0, 'observed', event.tick);
    addMemory(world, cog, 'was-attacked', event.tick, { attackerId }, attackerId, target.zoneId);

    // Morale changes are now handled by combat.damage.applied and combat.contact.miss listeners
    cog.suspicion = Math.min(100, cog.suspicion + 20);
  }

  // Bystander awareness — only if perception-filter is NOT handling it
  if (world.modules['perception-filter']) return;

  const zone = world.entities[attackerId]?.zoneId;
  if (!zone) return;

  for (const entity of Object.values(world.entities)) {
    if (entity.id === attackerId || entity.id === targetId) continue;
    if (entity.zoneId !== zone || !entity.ai) continue;

    const cog = getCognition(world, entity.id);
    setBelief(cog, attackerId, 'hostile', true, 0.7, 'observed', event.tick);
    addMemory(world, cog, 'heard-combat', event.tick, { attackerId, targetId }, undefined, zone);
    cog.suspicion = Math.min(100, cog.suspicion + 15);
  }
}

function broadcastBelief(
  world: WorldState,
  cogStates: Record<string, CognitionState>,
  subject: string,
  key: string,
  value: ScalarValue,
  tick: number,
): void {
  const subjectEntity = world.entities[subject];
  const zone = subjectEntity?.zoneId;
  if (!zone) return;

  for (const entity of Object.values(world.entities)) {
    if (entity.zoneId !== zone || !entity.ai) continue;
    const cog = getCognition(world, entity.id);
    setBelief(cog, subject, key, value, 0.9, 'observed', tick);
  }
}

function deterministicRoll(tick: number, id1: string, id2: string, seed = 0): number {
  let hash = seed === 0 ? tick * 2654435761 : (tick * 2654435761 + seed * 40503) | 0;
  for (const char of id1 + id2 + 'perception') {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return (Math.abs(hash) % 50) + 1; // 1-50
}

function findPackFleeThreshold(entity: EntityState, thresholds: Record<string, number>): number {
  for (const tag of entity.tags) {
    if (tag in thresholds) return thresholds[tag];
  }
  return 15; // default
}

function makeCognitionEvent(
  type: string,
  tick: number,
  payload: Record<string, unknown>,
): ResolvedEvent {
  return {
    // Empty id: every caller emits this through `ctx.events.emit`, which routes
    // to `store.recordEvent` — the single choke point that stamps a deterministic
    // per-instance id when none is present. Minting here via the deprecated
    // process-global `nextId` would reintroduce the cross-instance id collision.
    id: '',
    tick,
    type,
    actorId: payload.entityId as string,
    payload,
  };
}

// --- Knowledge Decay ---

/** Reinforce a belief by resetting its tick to current (prevents decay) */
export function reinforceBelief(
  cognition: CognitionState,
  subject: string,
  key: string,
  tick: number,
  confidenceBoost: number = 0,
): boolean {
  const belief = getBelief(cognition, subject, key);
  if (!belief) return false;
  belief.tick = tick;
  belief.confidence = Math.min(1, belief.confidence + confidenceBoost);
  return true;
}

/** Process belief decay for all entities */
export function processBeliefDecay(world: WorldState, decayConfig?: BeliefDecayConfig): void {
  const effectiveConfig = decayConfig ?? decayConfigByWorld.get(world) ?? DEFAULT_DECAY;
  const cogStates = getModuleState(world);
  const tick = world.meta.tick;

  for (const [entityId, cog] of Object.entries(cogStates)) {
    const entity = world.entities[entityId];
    if (!entity) continue;

    // Get environmental instability for the entity's zone
    let instability = 0;
    if (entity.zoneId && world.modules['environment-core']) {
      const envState = world.modules['environment-core'] as {
        dynamics: Record<string, Record<string, number>>;
      };
      const dynamics = envState.dynamics?.[entity.zoneId];
      const noise = dynamics?.noise ?? 0;
      const stability = dynamics?.stability ?? 5;
      instability = Math.min(1, noise * 0.1 + Math.max(0, (5 - stability) * 0.1));
    }

    // Decay each belief
    const toRemove: number[] = [];
    for (let i = 0; i < cog.beliefs.length; i++) {
      const belief = cog.beliefs[i];
      const elapsed = tick - belief.tick;
      if (elapsed <= 0) continue;

      // Decay formula: confidence -= baseRate * elapsed * (1 + instability * instabilityFactor)
      const decayAmount = effectiveConfig.baseRate * elapsed
        * (1 + instability * effectiveConfig.instabilityFactor);
      belief.confidence = Math.max(0, belief.confidence - decayAmount);

      if (belief.confidence < effectiveConfig.pruneThreshold) {
        toRemove.push(i);
      }
    }

    // Prune dead beliefs (reverse order)
    for (let i = toRemove.length - 1; i >= 0; i--) {
      cog.beliefs.splice(toRemove[i], 1);
    }

    // Suspicion also decays (slowly)
    if (cog.suspicion > 0) {
      cog.suspicion = Math.max(0, cog.suspicion - 1);
    }
  }
}
