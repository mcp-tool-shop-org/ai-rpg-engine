// ability-core — register use-ability verb, validate costs, enforce cooldowns
// Genre-agnostic core. Abilities are defined per-genre via AbilityDefinition from content-schema.
// Effects are resolved by resolveEffects() from ability-effects.ts.

import type {
  EngineModule,
  ActionIntent,
  WorldState,
  ResolvedEvent,
  EntityState,
  ScalarValue,
} from '@ai-rpg-engine/core';
import { makeEvent, rejectAction } from './make-event.js';
import type {
  AbilityDefinition,
  ResourceCost,
  ConditionSpec,
} from '@ai-rpg-engine/content-schema';
import { simpleRoll } from './combat-core.js';
import { resolveEffects } from './ability-effects.js';
import {
  affiliationOf,
  candidateTargets,
  matchesAffiliation,
  normalizeAbilityTarget,
} from './targeting.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Maps generic ability stat roles to genre-specific stat names */
export type AbilityStatMapping = {
  /** Stat governing power / raw ability strength (e.g., vigor, chrome, grit) */
  power: string;
  /** Stat governing accuracy / finesse (e.g., instinct, reflex, draw-speed) */
  precision: string;
  /** Stat governing willpower / focus (e.g., will, netrunning, lore) */
  focus: string;
};

export const DEFAULT_ABILITY_STAT_MAPPING: AbilityStatMapping = {
  power: 'vigor',
  precision: 'instinct',
  focus: 'will',
};

/** Per-entity cooldown tracking: entityId -> abilityId -> expiresAtTick */
export type AbilityCooldownState = Record<string, Record<string, number>>;

/** Per-entity use counts: entityId -> abilityId -> count */
export type AbilityUseState = Record<string, Record<string, number>>;

/** Module persistence shape */
export type AbilityModuleState = {
  cooldowns: AbilityCooldownState;
  useCounts: AbilityUseState;
  /**
   * Abilities registered at RUNTIME by a per-entity Profile (see applyProfile /
   * registerProfileAbilities — Profile System Part B). Abilities are otherwise
   * frozen into `createAbilityCore`'s closure at construction; this lets a
   * profile add abilities the base pack never declared and have the entity
   * actually resolve them through `use-ability`.
   *
   * Optional + lazy: the persistence default never sets it, so a world that
   * never applies a profile keeps this key ABSENT and serializes byte-identically
   * to before. Pure data — AbilityDefinition carries no closures, so it round-
   * trips through save/load with the rest of world state.
   */
  registered?: Record<string, AbilityDefinition>;
};

/** Result of a stat check */
export type AbilityCheckResult = {
  stat: string;
  difficulty: number;
  roll: number;
  passed: boolean;
  onFail?: string;
};

/** Config for createAbilityCore */
export type AbilityCoreConfig = {
  /** Ability definitions available in this game instance */
  abilities: AbilityDefinition[];
  /** Maps generic stat roles to genre-specific stat names */
  statMapping?: AbilityStatMapping;
};

// ---------------------------------------------------------------------------
// Ability catalog formula (F-dd1faf2a)
// ---------------------------------------------------------------------------

/**
 * Formula-registry id under which createAbilityCore publishes its
 * construction-frozen ability catalog. The registry is per-engine (it lives
 * on the ModuleManager), so observability modules in the SAME engine —
 * simulation-inspector's zero-arg default path — can resolve the full
 * AbilityDefinition[] list without every starter re-threading it, while
 * parallel engines with different packs never cross-contaminate. Registered
 * formulas are code, never serialized, and re-register on Engine.deserialize.
 */
export const ABILITY_CATALOG_FORMULA = 'ability-core:catalog';

// NOTE (F-6b2a840f): the former UNIVERSAL_ABILITIES / GENRE_ABILITIES /
// getAbilitiesForGenre() genre tables were removed. They claimed to follow
// crafting-recipes.ts's populated-table pattern but were permanently empty
// stubs with zero call sites — getAbilitiesForGenre() returned [] for every
// input, always. All 10 starters define ability catalogs directly in each
// pack's content and hand them to createAbilityCore; that (plus the catalog
// formula above) is the supported path.

// ---------------------------------------------------------------------------
// Condition checking
// ---------------------------------------------------------------------------

function checkCondition(cond: ConditionSpec, entityTags: string[]): boolean {
  switch (cond.type) {
    case 'has-tag':
      return entityTags.includes(cond.params.tag as string);
    case 'not-tag':
      return !entityTags.includes(cond.params.tag as string);
    default:
      // Unknown condition type — fail open (don't gate)
      return true;
  }
}

function formatRequirement(req: ConditionSpec): string {
  const tag = typeof req.params?.tag === 'string' && req.params.tag.length > 0
    ? req.params.tag
    : undefined;
  switch (req.type) {
    case 'has-tag':
      return tag ? `requires tag "${tag}"` : 'requires tag';
    case 'not-tag':
      return tag ? `must not have tag "${tag}"` : 'must not have tag';
    default:
      return `${req.type} ${JSON.stringify(req.params)}`;
  }
}

function checkRequirements(
  ability: AbilityDefinition,
  entity: EntityState,
): { valid: boolean; reason?: string } {
  if (!ability.requirements || ability.requirements.length === 0) {
    return { valid: true };
  }
  for (const req of ability.requirements) {
    if (!checkCondition(req, entity.tags)) {
      return {
        valid: false,
        reason: `missing requirement: ${formatRequirement(req)}`,
      };
    }
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Resource checking
// ---------------------------------------------------------------------------

function checkResources(
  costs: ResourceCost[] | undefined,
  entity: EntityState,
): { valid: boolean; reason?: string } {
  if (!costs || costs.length === 0) return { valid: true };

  for (const cost of costs) {
    const current = entity.resources[cost.resourceId] ?? 0;
    if (current < cost.amount) {
      return {
        valid: false,
        reason: `not enough ${cost.resourceId}: need ${cost.amount}, have ${current}`,
      };
    }
  }
  return { valid: true };
}

function deductResources(
  costs: ResourceCost[] | undefined,
  entity: EntityState,
  action: ActionIntent,
): ResolvedEvent[] {
  if (!costs || costs.length === 0) return [];

  const events: ResolvedEvent[] = [];
  for (const cost of costs) {
    const previous = entity.resources[cost.resourceId] ?? 0;
    entity.resources[cost.resourceId] = previous - cost.amount;
    events.push(makeEvent(action, 'resource.changed', {
      entityId: entity.id,
      resource: cost.resourceId,
      previous,
      current: entity.resources[cost.resourceId],
      delta: -cost.amount,
    }));
  }
  return events;
}

// ---------------------------------------------------------------------------
// Cooldown helpers
// ---------------------------------------------------------------------------

function getModuleState(world: WorldState, attach = false): AbilityModuleState {
  const existing = world.modules['ability-core'] as AbilityModuleState | undefined;
  if (existing) return existing;
  const fresh: AbilityModuleState = { cooldowns: {}, useCounts: {} };
  if (attach) {
    world.modules['ability-core'] = fresh;
  }
  return fresh;
}

/** Check if an ability is on cooldown */
export function isAbilityOnCooldown(
  world: WorldState,
  entityId: string,
  abilityId: string,
): boolean {
  const state = getModuleState(world);
  const expiresAt = state.cooldowns[entityId]?.[abilityId] ?? 0;
  return world.meta.tick < expiresAt;
}

/** Get the tick when an ability's cooldown expires (0 if not on cooldown) */
export function getAbilityCooldown(
  world: WorldState,
  entityId: string,
  abilityId: string,
): number {
  const state = getModuleState(world);
  return state.cooldowns[entityId]?.[abilityId] ?? 0;
}

/** Check if an ability is ready to use */
export function isAbilityReady(
  world: WorldState,
  entityId: string,
  abilityId: string,
  abilities: AbilityDefinition[],
): boolean {
  const ability = abilities.find((a) => a.id === abilityId);
  if (!ability) return false;

  const entity = world.entities[entityId];
  if (!entity) return false;
  if ((entity.resources.hp ?? 0) <= 0) return false;

  // Check cooldown
  if (isAbilityOnCooldown(world, entityId, abilityId)) return false;

  // Check resources
  const resourceCheck = checkResources(ability.costs, entity);
  if (!resourceCheck.valid) return false;

  // Check requirements
  const reqCheck = checkRequirements(ability, entity);
  if (!reqCheck.valid) return false;

  return true;
}

/** Get all abilities an entity can use right now */
export function getAvailableAbilities(
  world: WorldState,
  entityId: string,
  abilities: AbilityDefinition[],
): AbilityDefinition[] {
  return abilities.filter((a) => isAbilityReady(world, entityId, a.id, abilities));
}

function setCooldown(
  world: WorldState,
  entityId: string,
  abilityId: string,
  cooldownTicks: number,
): void {
  const state = getModuleState(world, true);
  if (!state.cooldowns[entityId]) {
    state.cooldowns[entityId] = {};
  }
  state.cooldowns[entityId][abilityId] = world.meta.tick + cooldownTicks;
}

function incrementUseCount(
  world: WorldState,
  entityId: string,
  abilityId: string,
): void {
  const state = getModuleState(world, true);
  if (!state.useCounts[entityId]) {
    state.useCounts[entityId] = {};
  }
  state.useCounts[entityId][abilityId] =
    (state.useCounts[entityId][abilityId] ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// Profile ability registration (Profile System Part B)
// ---------------------------------------------------------------------------

/**
 * Register a Profile's abilities into world state so the `use-ability` verb can
 * RESOLVE them at runtime — the ability half of {@link applyProfile}.
 *
 * Why this exists: abilities are frozen into `createAbilityCore`'s closure at
 * construction, so a per-entity Profile can SCORE its abilities (the pure
 * advisor is handed `profile.abilities` directly) but could not EXECUTE them.
 * This stores them under `AbilityModuleState.registered`, which the handler
 * consults as a fallback AFTER the frozen pack.
 *
 * Contract:
 *  - Base-pack ids always win (checked first in the handler) — profile abilities
 *    that collide with a base id are shadowed. Cross-PROFILE id collisions are
 *    caught upstream by validateProfileSet (ERROR).
 *  - Deterministic + idempotent: re-registering overwrites the same keys with
 *    equal data; no ids / Date.now / Math.random. An empty list is a no-op and
 *    leaves `registered` absent (preserving the byte-identical default shape).
 *  - Pure data: AbilityDefinition has no closures, so registered abilities ride
 *    save/load with the rest of world state.
 */
export function registerProfileAbilities(
  world: WorldState,
  abilities: AbilityDefinition[],
): void {
  if (abilities.length === 0) return;
  const state = getModuleState(world, true);
  const registered = state.registered ?? {};
  for (const ability of abilities) {
    registered[ability.id] = ability;
  }
  state.registered = registered;
}

// ---------------------------------------------------------------------------
// Stat checks
// ---------------------------------------------------------------------------

function resolveChecks(
  ability: AbilityDefinition,
  entity: EntityState,
  tick: number,
  // world.meta.seed as a PURE hash input (F-SEED / P8-WL-005): ability stat
  // checks were the last seed-blind stream beside the tactics rolls — two
  // fresh runs with different seeds rolled byte-identical check outcomes at
  // the same tick sequence. seed 0 (the default) is the legacy stream
  // byte-for-byte, so callers that do not thread a seed keep their history.
  seed = 0,
): AbilityCheckResult[] {
  if (!ability.checks || ability.checks.length === 0) return [];

  return ability.checks.map((check) => {
    const statValue = entity.stats[check.stat] ?? 0;
    // Roll 1-20, pass if statValue + roll >= difficulty * 2
    // This gives a stat-dependent check where higher stats pass more often
    const roll = simpleRoll(tick, entity.id, `check:${ability.id}:${check.stat}`, seed);
    const rollNorm = ((roll - 1) / 99) * 20 + 1; // map 1-100 to 1-20
    const passed = (statValue + rollNorm) >= (check.difficulty * 2);

    return {
      stat: check.stat,
      difficulty: check.difficulty,
      roll: Math.round(rollNorm),
      passed,
      onFail: check.onFail,
    };
  });
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

function resolveTargets(
  ability: AbilityDefinition,
  action: ActionIntent,
  world: WorldState,
): { targets: EntityState[]; reason?: string } {
  const actor = world.entities[action.actorId];
  if (!actor) return { targets: [], reason: 'actor not found' };

  switch (ability.target.type) {
    case 'self':
      return { targets: [actor] };

    case 'none':
      return { targets: [] };

    case 'single': {
      const targetId = action.targetIds?.[0];
      if (!targetId) return { targets: [], reason: 'no target specified' };
      const target = world.entities[targetId];
      if (!target) return { targets: [], reason: `target ${targetId} not found` };
      if (target.zoneId !== actor.zoneId) {
        return { targets: [], reason: 'target not in same zone' };
      }
      if ((target.resources.hp ?? 0) <= 0) {
        return { targets: [], reason: 'target is already defeated' };
      }
      // Filter check
      if (ability.target.filter && ability.target.filter.length > 0) {
        const hasTag = ability.target.filter.some((f) => target.tags.includes(f));
        if (!hasTag) {
          return { targets: [], reason: `target lacks required tags: ${ability.target.filter.join(', ')}` };
        }
      }
      // Affiliation gate (M2): the spec's affiliation axis decides friend/foe via
      // the faction predicate — an offensive single ability can no longer land on
      // a same-faction recruited ally. The axis default is support-aware (M7):
      // a bare legacy { type:'single' } HEAL targets allies (self included), not
      // enemies. Explicit `affiliation` axes always win over both defaults.
      const norm = normalizeAbilityTarget(ability);
      if (!matchesAffiliation(actor, target, norm.affiliation, norm.includeSelf)) {
        const rel = affiliationOf(actor, target);
        return {
          targets: [],
          reason: rel === 'self'
            ? `this ability cannot target the caster (targets: ${norm.affiliation})`
            : `target ${targetId} is an ${rel}; this ability targets ${norm.affiliation === 'any' ? 'any' : norm.affiliation} targets`,
        };
      }
      return { targets: [target] };
    }

    case 'all-enemies': {
      // Affiliation predicate (M2): route through the same faction-aware
      // candidate machinery the zone-effect path uses (candidateTargets), so an
      // enemy-only blast SPARES a same-faction, different-`type` recruited ally
      // and hits true enemies. Candidates come back sorted by entity id — the
      // stable AoE application order used everywhere else in targeting.
      const enemies = candidateTargets(ability.target, actor, world);
      if (enemies.length === 0) {
        return { targets: [], reason: 'no valid targets in zone' };
      }
      return { targets: enemies };
    }

    case 'zone':
      // Zone-targeted abilities don't need entity targets
      return { targets: [] };

    default:
      return { targets: [], reason: `unknown target type: ${ability.target.type}` };
  }
}

// ---------------------------------------------------------------------------
// Module factory
// ---------------------------------------------------------------------------

export function createAbilityCore(config: AbilityCoreConfig): EngineModule {
  const abilityMap = new Map<string, AbilityDefinition>();
  for (const ability of config.abilities) {
    abilityMap.set(ability.id, ability);
  }

  const _statMapping = config.statMapping ?? DEFAULT_ABILITY_STAT_MAPPING;

  return {
    id: 'ability-core',
    version: '0.1.0',
    dependsOn: ['status-core'],

    register(ctx) {
      ctx.actions.registerVerb('use-ability', (action, world) =>
        useAbilityHandler(action, world, abilityMap, _statMapping),
      );

      ctx.persistence.registerNamespace('ability-core', {
        cooldowns: {},
        useCounts: {},
      } satisfies AbilityModuleState);

      // Publish the construction-frozen catalog so same-engine observability
      // modules (simulation-inspector) can compute a CORRECT availability
      // read by default (F-dd1faf2a) — see ABILITY_CATALOG_FORMULA.
      ctx.formulas.register(ABILITY_CATALOG_FORMULA, () => config.abilities);
    },
  };
}

// ---------------------------------------------------------------------------
// Verb handler
// ---------------------------------------------------------------------------

function useAbilityHandler(
  action: ActionIntent,
  world: WorldState,
  abilityMap: Map<string, AbilityDefinition>,
  _statMapping: AbilityStatMapping,
): ResolvedEvent[] {
  const events: ResolvedEvent[] = [];

  // 1. Lookup ability
  const abilityId = action.parameters?.abilityId as string | undefined;
  if (!abilityId) {
    return [rejectAction(action, 'no abilityId specified')];
  }

  // The construction-frozen pack wins; a Profile-registered ability
  // (applyProfile / registerProfileAbilities) resolves ONLY as a fallback. So
  // every id the base pack defines behaves exactly as before, and a world that
  // never registered a profile ability sees the same 'not found' rejection —
  // byte-identical. The new path only resolves ids the base pack lacks.
  const ability = abilityMap.get(abilityId) ?? getModuleState(world).registered?.[abilityId];
  if (!ability) {
    return [rejectAction(action, `ability ${abilityId} not found`)];
  }

  // 2. Validate actor
  const actor = world.entities[action.actorId];
  if (!actor) {
    return [rejectAction(action, 'actor not found')];
  }
  if ((actor.resources.hp ?? 0) <= 0) {
    return [rejectAction(action, 'actor is defeated')];
  }

  // 3. Check requirements (tags)
  const reqCheck = checkRequirements(ability, actor);
  if (!reqCheck.valid) {
    return [makeEvent(action, 'ability.rejected', {
      abilityId,
      abilityName: ability.name,
      reason: reqCheck.reason,
    })];
  }

  // 4. Check cooldown
  if (isAbilityOnCooldown(world, actor.id, abilityId)) {
    const expiresAt = getAbilityCooldown(world, actor.id, abilityId);
    return [makeEvent(action, 'ability.rejected', {
      abilityId,
      abilityName: ability.name,
      reason: `on cooldown until tick ${expiresAt}`,
      cooldownExpiresAt: expiresAt,
    })];
  }

  // 5. Check resources
  const resourceCheck = checkResources(ability.costs, actor);
  if (!resourceCheck.valid) {
    return [makeEvent(action, 'ability.rejected', {
      abilityId,
      abilityName: ability.name,
      reason: resourceCheck.reason,
    })];
  }

  // 6. Resolve targets
  const { targets, reason: targetReason } = resolveTargets(ability, action, world);
  if (targetReason && ability.target.type !== 'none' && ability.target.type !== 'zone') {
    return [makeEvent(action, 'ability.rejected', {
      abilityId,
      abilityName: ability.name,
      reason: targetReason,
    })];
  }

  // 7. Stat checks (world.meta.seed threaded — F-SEED / P8-WL-005)
  const checkResults = resolveChecks(ability, actor, world.meta.tick, world.meta.seed);
  const anyAbort = checkResults.find((c) => !c.passed && c.onFail === 'abort');
  if (anyAbort) {
    // Ability fails entirely — still deduct costs (you tried)
    events.push(...deductResources(ability.costs, actor, action));

    // Set cooldown even on failure
    if (ability.cooldown && ability.cooldown > 0) {
      setCooldown(world, actor.id, abilityId, ability.cooldown);
    }

    events.push(makeEvent(action, 'ability.check.failed', {
      abilityId,
      abilityName: ability.name,
      checks: checkResults,
      aborted: true,
    }, {
      targetIds: targets.map((t) => t.id),
      presentation: { channels: ['objective'], priority: 'normal' },
    }));
    return events;
  }

  // 8. Deduct resources
  events.push(...deductResources(ability.costs, actor, action));

  // 9. Set cooldown
  if (ability.cooldown && ability.cooldown > 0) {
    setCooldown(world, actor.id, abilityId, ability.cooldown);
  }

  // 10. Increment use count
  incrementUseCount(world, actor.id, abilityId);

  // 11. Compute check pass state
  const allChecksPassed = checkResults.every((c) => c.passed);

  // 12. Emit ability.used event
  events.push(makeEvent(action, 'ability.used', {
    abilityId,
    abilityName: ability.name,
    verb: ability.verb,
    actorId: actor.id,
    actorName: actor.name,
    targetIds: targets.map((t) => t.id),
    targetNames: targets.map((t) => t.name),
    costs: (ability.costs ?? []).map((c) => ({
      resourceId: c.resourceId,
      amount: c.amount,
    })),
    checks: checkResults,
    allChecksPassed,
    tags: ability.tags,
    ui: ability.ui,
  }, {
    targetIds: targets.map((t) => t.id),
    tags: ['ability', ...ability.tags],
    presentation: {
      channels: ['objective', 'narrator'],
      priority: 'high',
      soundCues: ability.ui?.soundCue ? [ability.ui.soundCue] : undefined,
    },
  }));

  // 13. Resolve effects (damage, heal, status, etc.)
  events.push(...resolveEffects(
    ability,
    actor,
    targets,
    world,
    world.meta.tick,
    action,
    allChecksPassed,
  ));

  return events;
}

