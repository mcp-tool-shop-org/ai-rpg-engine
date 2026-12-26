// Build validation — checks a CharacterBuild against a BuildCatalog and RulesetDefinition

import type { RulesetDefinition } from '@ai-rpg-engine/core';
import type {
  CharacterBuild,
  BuildCatalog,
  BuildValidationResult,
  TraitEffect,
} from './types.js';
import { resolveTitle, resolveEntanglements } from './titles.js';

/**
 * Validate a character build against a catalog and ruleset.
 * Returns computed final stats, resources, tags, title, and any errors/warnings.
 */
export function validateBuild(
  build: CharacterBuild,
  catalog: BuildCatalog,
  ruleset: RulesetDefinition,
): BuildValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const resolvedTags: string[] = ['player'];

  // --- Lookup archetype ---
  const archetype = catalog.archetypes.find((a) => a.id === build.archetypeId);
  if (!archetype) {
    errors.push(`Unknown archetype: ${build.archetypeId}`);
    return { ok: false, errors, warnings, resolvedTags, finalStats: {}, finalResources: {}, resolvedRelations: {} };
  }

  // --- Lookup background ---
  const background = catalog.backgrounds.find((b) => b.id === build.backgroundId);
  if (!background) {
    errors.push(`Unknown background: ${build.backgroundId}`);
    return { ok: false, errors, warnings, resolvedTags, finalStats: {}, finalResources: {}, resolvedRelations: {} };
  }

  // --- Lookup traits ---
  const traits = build.traitIds.map((tid) => catalog.traits.find((t) => t.id === tid));
  for (let i = 0; i < build.traitIds.length; i++) {
    if (!traits[i]) errors.push(`Unknown trait: ${build.traitIds[i]}`);
  }
  const validTraits = traits.filter((t) => t != null);

  // --- Check trait count ---
  if (build.traitIds.length > catalog.maxTraits) {
    errors.push(`Too many traits: ${build.traitIds.length} > max ${catalog.maxTraits}`);
  }

  // --- Check required flaws ---
  const flawCount = validTraits.filter((t) => t.category === 'flaw').length;
  if (flawCount < catalog.requiredFlaws) {
    errors.push(`Not enough flaws: ${flawCount} < required ${catalog.requiredFlaws}`);
  }

  // --- Check duplicate traits ---
  if (new Set(build.traitIds).size !== build.traitIds.length) {
    errors.push('Duplicate trait IDs detected');
  }

  // --- Check trait incompatibilities ---
  const selectedIds = new Set(build.traitIds);
  for (const trait of validTraits) {
    if (trait.incompatibleWith) {
      for (const incompat of trait.incompatibleWith) {
        if (selectedIds.has(incompat)) {
          errors.push(`Incompatible traits: ${trait.id} conflicts with ${incompat}`);
        }
      }
    }
  }

  // --- Lookup discipline (optional) ---
  let discipline = undefined;
  if (build.disciplineId) {
    discipline = catalog.disciplines.find((d) => d.id === build.disciplineId);
    if (!discipline) {
      errors.push(`Unknown discipline: ${build.disciplineId}`);
    }
  }

  // --- Check discipline required tags ---
  if (discipline?.requiredTags) {
    // Collect tags so far: archetype + background + traits
    const currentTags = new Set([...archetype.startingTags, ...background.startingTags]);
    for (const trait of validTraits) {
      for (const eff of trait.effects) {
        if (eff.type === 'grant-tag') currentTags.add(eff.tag);
      }
    }
    for (const reqTag of discipline.requiredTags) {
      if (!currentTags.has(reqTag)) {
        errors.push(`Discipline ${discipline.id} requires tag: ${reqTag}`);
      }
    }
  }

  // --- Compute final stats ---
  const finalStats: Record<string, number> = {};

  // Start with archetype base
  for (const [stat, val] of Object.entries(archetype.statPriorities)) {
    if (!isSafeRecordKey(stat)) continue;
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    finalStats[stat] = val;
  }

  // Apply background modifiers
  for (const [stat, mod] of Object.entries(background.statModifiers)) {
    if (!isSafeRecordKey(stat)) continue;
    if (typeof mod !== 'number' || !Number.isFinite(mod)) continue;
    const current =
      Object.hasOwn(finalStats, stat) && Number.isFinite(finalStats[stat])
        ? finalStats[stat]
        : 0;
    finalStats[stat] = current + mod;
  }

  // Apply trait stat effects
  for (const trait of validTraits) {
    applyStatEffects(trait.effects, finalStats);
  }

  // Apply discipline passive/drawback stat effects
  if (discipline) {
    applyStatEffects([discipline.passive], finalStats);
    applyStatEffects([discipline.drawback], finalStats);
  }

  // Resolve entanglements early so their stat & resource effects are applied
  // BEFORE ruleset clamping and maxHp derivation (F-48f1bbda).
  const entanglements = build.disciplineId
    ? resolveEntanglements(build.archetypeId, build.disciplineId, catalog)
    : [];

  // Apply stat allocations. Each per-stat value must be a finite number >= 0
  // (F-3a74d1fe): a sum-only check lets { str: -5, dex: 8 } dump one stat
  // into another while allocTotal stays inside catalog.statBudget.
  let allocTotal = 0;
  if (build.statAllocations) {
    for (const [stat, amount] of Object.entries(build.statAllocations)) {
      if (!Object.hasOwn(finalStats, stat)) {
        errors.push(`Cannot allocate to unknown stat: ${stat}`);
        continue;
      }
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        errors.push(`Stat allocation for ${stat} must be a finite number >= 0`);
        continue;
      }
      finalStats[stat] += amount;
      allocTotal += amount;
    }
  }

  // Check stat budget
  if (allocTotal > catalog.statBudget) {
    errors.push(`Stat budget exceeded: ${allocTotal} > ${catalog.statBudget}`);
  }
  if (allocTotal < 0) {
    errors.push(`Negative stat allocation total: ${allocTotal}`);
  }

  // Apply entanglement stat effects before clamping to ruleset bounds (F-48f1bbda).
  for (const ent of entanglements) {
    applyStatEffects(ent.effects, finalStats);
  }

  // Clamp stats to ruleset bounds
  for (const statDef of ruleset.stats) {
    if (Object.hasOwn(finalStats, statDef.id)) {
      const lo = statDef.min ?? 0;
      const hi = statDef.max ?? 99;
      finalStats[statDef.id] = Math.max(lo, Math.min(hi, finalStats[statDef.id]));
    }
  }

  // --- Compute final resources ---
  const finalResources: Record<string, number> = {};

  // Start with ruleset defaults
  for (const resDef of ruleset.resources) {
    finalResources[resDef.id] = resDef.default;
  }

  // Apply archetype overrides
  if (archetype.resourceOverrides) {
    for (const [res, val] of Object.entries(archetype.resourceOverrides)) {
      if (!isSafeRecordKey(res)) continue;
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      finalResources[res] = val;
    }
  }

  // Apply trait resource effects
  for (const trait of validTraits) {
    applyResourceEffects(trait.effects, finalResources);
  }

  // Apply discipline resource effects
  if (discipline) {
    applyResourceEffects([discipline.passive], finalResources);
    applyResourceEffects([discipline.drawback], finalResources);
  }

  // Apply entanglement resource effects before clamping & maxHp derivation (F-48f1bbda).
  for (const ent of entanglements) {
    applyResourceEffects(ent.effects, finalResources);
  }

  // Clamp resources to ruleset bounds
  for (const resDef of ruleset.resources) {
    if (Object.hasOwn(finalResources, resDef.id)) {
      const lo = resDef.min ?? 0;
      const hi = resDef.max ?? 999;
      finalResources[resDef.id] = Math.max(lo, Math.min(hi, finalResources[resDef.id]));
    }
  }

  // --- Derive maxHp (T0-player-maxhp) ---
  // The HUD's HP bar and (low) warning render only when `resources.maxHp`
  // exists (terminal-ui reads resources.maxHp first, legacy stats.maxHp
  // second). Rulesets don't define maxHp as a resource, so created characters
  // never carried one and the bar was boss-only. Creation-time hp IS the
  // character's maximum — every archetype override, trait modifier, and clamp
  // has applied by this point — so pin it unless the pack set one explicitly.
  if (finalResources.hp !== undefined && finalResources.maxHp === undefined) {
    finalResources.maxHp = finalResources.hp;
  }

  // --- Collect tags ---
  resolvedTags.push(...archetype.startingTags);
  resolvedTags.push(...background.startingTags);
  for (const trait of validTraits) {
    for (const eff of trait.effects) {
      if (eff.type === 'grant-tag') resolvedTags.push(eff.tag);
    }
  }
  if (discipline) {
    for (const eff of [discipline.passive, discipline.drawback]) {
      if (eff.type === 'grant-tag') resolvedTags.push(eff.tag);
    }
  }

  // --- Collect faction standings (F-80d5ef70) ---
  // TraitEffect includes faction-modifier and backgrounds author
  // factionModifiers, but these used to be folded nowhere — resolveEntity
  // never wrote EntityState.relations, so every shipped discipline drawback
  // of that type was discarded after validateBuild accepted the build.
  const resolvedRelations: Record<string, number> = {};
  if (background.factionModifiers) {
    for (const [faction, amount] of Object.entries(background.factionModifiers)) {
      if (!isSafeRecordKey(faction)) continue;
      if (typeof amount !== 'number' || !Number.isFinite(amount)) continue;
      const current =
        Object.hasOwn(resolvedRelations, faction) && Number.isFinite(resolvedRelations[faction])
          ? resolvedRelations[faction]
          : 0;
      resolvedRelations[faction] = current + amount;
    }
  }
  for (const trait of validTraits) {
    applyFactionEffects(trait.effects, resolvedRelations);
  }
  if (discipline) {
    applyFactionEffects([discipline.passive, discipline.drawback], resolvedRelations);
  }

  // --- Resolve title ---
  let resolvedTitleStr: string | undefined;
  if (build.disciplineId) {
    resolvedTitleStr = resolveTitle(build.archetypeId, build.disciplineId, catalog);
    if (resolvedTitleStr) {
      const titleEntry = catalog.crossTitles.find(
        (ct) => ct.archetypeId === build.archetypeId && ct.disciplineId === build.disciplineId,
      );
      if (titleEntry) resolvedTags.push(...titleEntry.tags);
    }
  }

  // --- Resolve entanglements (warnings, faction & tag effects) ---
  for (const ent of entanglements) {
    warnings.push(`Entanglement: ${ent.description}`);
    applyFactionEffects(ent.effects, resolvedRelations);
    for (const eff of ent.effects) {
      if (eff.type === 'grant-tag') resolvedTags.push(eff.tag);
    }
  }

  // --- Name check ---
  if (typeof build.name !== 'string' || build.name.trim().length === 0) {
    errors.push('Character name is required');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    resolvedTitle: resolvedTitleStr,
    resolvedTags: [...new Set(resolvedTags)],
    finalStats,
    finalResources,
    resolvedRelations,
  };
}

function isSafeRecordKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function applyStatEffects(effects: TraitEffect[], stats: Record<string, number>): void {
  for (const eff of effects) {
    if (eff.type === 'stat-modifier') {
      if (!isSafeRecordKey(eff.stat)) continue;
      if (typeof eff.amount !== 'number' || !Number.isFinite(eff.amount)) continue;
      const current = Object.hasOwn(stats, eff.stat) && Number.isFinite(stats[eff.stat]) ? stats[eff.stat] : 0;
      stats[eff.stat] = current + eff.amount;
    }
  }
}

function applyResourceEffects(effects: TraitEffect[], resources: Record<string, number>): void {
  for (const eff of effects) {
    if (eff.type === 'resource-modifier') {
      if (!isSafeRecordKey(eff.resource)) continue;
      if (typeof eff.amount !== 'number' || !Number.isFinite(eff.amount)) continue;
      const current =
        Object.hasOwn(resources, eff.resource) && Number.isFinite(resources[eff.resource])
          ? resources[eff.resource]
          : 0;
      resources[eff.resource] = current + eff.amount;
    }
  }
}

function applyFactionEffects(effects: TraitEffect[], relations: Record<string, number>): void {
  for (const eff of effects) {
    if (eff.type === 'faction-modifier') {
      if (!isSafeRecordKey(eff.faction)) continue;
      if (typeof eff.amount !== 'number' || !Number.isFinite(eff.amount)) continue;
      const current =
        Object.hasOwn(relations, eff.faction) && Number.isFinite(relations[eff.faction])
          ? relations[eff.faction]
          : 0;
      relations[eff.faction] = current + eff.amount;
    }
  }
}
