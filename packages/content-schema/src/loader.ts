// Content loader/compiler — validates + compiles a ContentPack into a LoadedContent result

import type { ContentPack } from './refs.js';
import type { ValidationError } from './validate.js';
import {
  validateEntityBlueprint,
  validateZoneDefinition,
  validateDialogueDefinition,
  validateQuestDefinition,
  validateEntityPlacementRecord,
  validateEncounterAnchorRecord,
  validateConnectionRecord,
  validateAbilityDefinition,
  validateStatusDefinition,
  validateDistrictDefinition,
  validateHazardDefinition,
  validateRuleProfile,
  validateFactionRecord,
  validateEntityAiState,
  validateProgressionTreeDefinition,
  validateItemRecord,
  validateItemPlacementRecord,
  validateRulesetDefinition,
  validateAbilityPack,
  validateStatusPackAgainstRuleset,
  formatErrors,
} from './validate.js';
import { validateBuildCatalog } from './build-catalog.js';
import { validateRefs } from './refs.js';
import { sanitizeDiagnosticText } from './diagnostic.js';

export type LoadResult = {
  ok: boolean;
  errors: ValidationError[];
  advisories: ValidationError[];
  pack: ContentPack;
  summary: string;
};

/**
 * Result of loading content from a file. Extends {@link LoadResult} with the
 * cross-reference `advisories` surfaced by {@link validateGameContent} (likely-mistake
 * signals — one-way passages, etc. — that never flip `ok`).
 */
export type LoadFromFileResult = LoadResult & {
  advisories: ValidationError[];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Every collection field `validateRefs` iterates, and therefore every field the
 * shape guard must cover.
 *
 * ⚠ C1/P2 CLOSES A C0 FINDING HERE. This list used to be four entries long while
 * `validateRefs` went on to do `pack.abilities?.map(...)` on six MORE — so a
 * non-array in any of those six escaped as a raw `TypeError`, straight past the
 * boundary discipline this module's own docstring promises ("never a raw fs
 * throw", "the caller never sees a raw SyntaxError"). C0 pinned it by asserting
 * the throw; that pin is flipped in the same commit as this fix.
 *
 * The invariant to keep: if `validateRefs` reads a key, it belongs here. A
 * guard list shorter than the iteration list is the bug, not a style choice.
 */
const REFS_ITERATED_KEYS = [
  'entities',
  'zones',
  'dialogues',
  'quests',
  'abilities',
  'statuses',
  'verbs',
  'archetypes',
  'backgrounds',
  'itemUseEffects',
  // C3/P1 — the two space-vocabulary collections. `validateRefs` resolves
  // `placements[].entityId`/`.zoneId` and `encounterAnchors[].zoneId`/`.enemyIds[]`
  // against the pack, so by the invariant above they belong here. Added in the
  // SAME commit as their iteration, which is the whole point of the invariant:
  // C0's raw-`TypeError` hole existed because six keys were iterated and not
  // guarded.
  'placements',
  'encounterAnchors',
  'connections',
  'hazardDefinitions',
  'items',
  'districts',
  'itemPlacements',
] as const;

/**
 * Validates the top-level pack shape (CA-02). Returns a list of structured boundary
 * errors; an empty list means the pack is a plain object whose known collection fields
 * are arrays (or absent). This runs BEFORE any per-element iteration so a malformed pack
 * fails with an actionable message instead of a raw TypeError.
 */
function validatePackShape(pack: unknown): ValidationError[] {
  if (!isPlainObject(pack)) {
    return [
      {
        path: 'pack',
        message: `content pack must be a plain object (got ${describe(pack)}) — pass an object like { entities: [...], zones: [...] }`,
      },
    ];
  }

  const errors: ValidationError[] = [];
  // Every collection field validateRefs will touch, when present, must be an array.
  for (const field of REFS_ITERATED_KEYS) {
    const v = (pack as Record<string, unknown>)[field];
    if (v !== undefined && !Array.isArray(v)) {
      errors.push({
        path: `pack.${field}`,
        message: `must be an array if provided (got ${describe(v)})`,
      });
    }
  }
  const entityAi = (pack as Record<string, unknown>).entityAi;
  if (entityAi !== undefined && !isPlainObject(entityAi)) {
    errors.push({
      path: 'pack.entityAi',
      message: `must be an object keyed by entity id if provided (got ${describe(entityAi)})`,
    });
  }
  const ruleProfiles = (pack as Record<string, unknown>).ruleProfiles;
  if (ruleProfiles !== undefined && !isPlainObject(ruleProfiles)) {
    errors.push({
      path: 'pack.ruleProfiles',
      message: `must be an object keyed by profile id if provided (got ${describe(ruleProfiles)})`,
    });
  }
  const ruleset = (pack as Record<string, unknown>).ruleset;
  if (ruleset !== undefined && !isPlainObject(ruleset)) {
    errors.push({
      path: 'pack.ruleset',
      message: `must be a RulesetDefinition object if provided (got ${describe(ruleset)})`,
    });
  }
  const meta = (pack as Record<string, unknown>).meta;
  if (meta !== undefined && !isPlainObject(meta)) {
    errors.push({
      path: 'pack.meta',
      message: `must be an object if provided (got ${describe(meta)})`,
    });
  }
  const manifest = (pack as Record<string, unknown>).manifest;
  if (manifest !== undefined && !isPlainObject(manifest)) {
    errors.push({
      path: 'pack.manifest',
      message: `must be a GameManifest object if provided (got ${describe(manifest)})`,
    });
  }
  const progressionTrees = (pack as Record<string, unknown>).progressionTrees;
  if (progressionTrees !== undefined && !Array.isArray(progressionTrees)) {
    errors.push({
      path: 'pack.progressionTrees',
      message: `must be an array if provided (got ${describe(progressionTrees)})`,
    });
  }
  const buildCatalog = (pack as Record<string, unknown>).buildCatalog;
  if (buildCatalog !== undefined && !isPlainObject(buildCatalog)) {
    errors.push({
      path: 'pack.buildCatalog',
      message: `must be a BuildCatalog object if provided (got ${describe(buildCatalog)})`,
    });
  }
  const factions = (pack as Record<string, unknown>).factions;
  if (factions !== undefined && !isPlainObject(factions)) {
    errors.push({
      path: 'pack.factions',
      message: `must be an object keyed by faction id if provided (got ${describe(factions)})`,
    });
  }
  return errors;
}

function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

const CORE_SUMMARY_KEYS = ['entities', 'zones', 'dialogues', 'quests'] as const;

/**
 * Human-readable collection counts for the load report.
 * The four core keys always appear first (even at 0) so existing tests that
 * match '2 entities' / '1 zones' still pass. Other REFS_ITERATED_KEYS collections
 * are named only when present (F-da9018b8).
 */
function formatCollectionCounts(pack: ContentPack): string {
  const raw = pack as unknown as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of CORE_SUMMARY_KEYS) {
    const v = raw[key];
    parts.push(`${Array.isArray(v) ? v.length : 0} ${key}`);
  }
  for (const key of REFS_ITERATED_KEYS) {
    if ((CORE_SUMMARY_KEYS as readonly string[]).includes(key)) continue;
    const v = raw[key];
    if (v === undefined) continue;
    if (Array.isArray(v)) parts.push(`${v.length} ${key}`);
  }
  return parts.join(', ');
}

function safeLabelId(v: unknown, field = 'id'): string {
  if (!isPlainObject(v)) return '?';
  const raw = v[field];
  return raw === undefined || raw === null ? '?' : sanitizeDiagnosticText(raw);
}

function collectDuplicateIds(items: unknown[], pathKey: string, kind: string): ValidationError[] {
  const seen = new Set<string>();
  const errors: ValidationError[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isPlainObject(item)) continue;
    const id = item.id;
    if (typeof id !== 'string') continue;
    if (seen.has(id)) {
      const safeId = sanitizeDiagnosticText(id);
      errors.push({
        path: `${pathKey}[${i}](${safeId}).id`,
        message: `duplicate ${kind} id "${safeId}" — ${kind} ids must be unique; rename one of the copies (at load, the later definition silently replaces the earlier one)`,
      });
    }
    seen.add(id);
  }
  return errors;
}

export function loadContent(pack: ContentPack): LoadResult {
  // CA-02: guard the boundary first. If the pack shape is wrong, bail with structured
  // errors rather than iterating into a TypeError or silently returning ok:true.
  const shapeErrors = validatePackShape(pack);
  if (shapeErrors.length > 0) {
    return {
      ok: false,
      errors: shapeErrors,
      advisories: [],
      pack: isPlainObject(pack) ? (pack as ContentPack) : {},
      summary: `Content invalid (${shapeErrors.length} error${shapeErrors.length === 1 ? '' : 's'}):\n${formatErrors({ ok: false, errors: shapeErrors })}`,
    };
  }

  const allErrors: ValidationError[] = [];
  const allAdvisories: ValidationError[] = [];

  // F-53fd73dc / F-a8d37af0: validate optional pack-authored ruleset upfront so
  // ruleset-bound pack validators handle abilities/statuses once without
  // duplicating per-element structural or duplicate-ID errors.
  let rulesetOk = false;
  if (pack.ruleset !== undefined) {
    const rulesetResult = validateRulesetDefinition(pack.ruleset, 'pack.ruleset');
    allErrors.push(...rulesetResult.errors);
    rulesetOk = rulesetResult.ok;
  }
  const rulesetValidatesAbilities = rulesetOk && pack.abilities !== undefined;
  const rulesetValidatesStatuses = rulesetOk && pack.statuses !== undefined;

  // Validate each schema individually. Each validator already rejects non-objects (incl.
  // null) with a structured error, so a null element is reported, never thrown on.
  for (let i = 0; i < (pack.entities ?? []).length; i++) {
    const entity = (pack.entities ?? [])[i];
    const label = `entities[${i}](${safeLabelId(entity)})`;
    const r = validateEntityBlueprint(entity, label);
    allErrors.push(...r.errors);
  }
  for (let i = 0; i < (pack.zones ?? []).length; i++) {
    const zone = (pack.zones ?? [])[i];
    const label = `zones[${i}](${safeLabelId(zone)})`;
    const r = validateZoneDefinition(zone, label);
    allErrors.push(...r.errors);
  }
  for (let i = 0; i < (pack.dialogues ?? []).length; i++) {
    const dialogue = (pack.dialogues ?? [])[i];
    const label = `dialogues[${i}](${safeLabelId(dialogue)})`;
    const r = validateDialogueDefinition(dialogue, label);
    allErrors.push(...r.errors);
    allAdvisories.push(...r.advisories);
  }
  for (let i = 0; i < (pack.quests ?? []).length; i++) {
    const quest = (pack.quests ?? [])[i];
    const label = `quests[${i}](${safeLabelId(quest)})`;
    const r = validateQuestDefinition(quest, label);
    allErrors.push(...r.errors);
  }
  // C3/P1 — the space-vocabulary collections, validated per element like the
  // four above. Labelled by the id an author would recognise: a placement's
  // identity is the pair it names, not an id of its own.
  for (let i = 0; i < (pack.placements ?? []).length; i++) {
    const p = (pack.placements ?? [])[i];
    const label = `placements[${i}](${safeLabelId(p, 'entityId')})`;
    allErrors.push(...validateEntityPlacementRecord(p, label).errors);
  }
  for (let i = 0; i < (pack.encounterAnchors ?? []).length; i++) {
    const a = (pack.encounterAnchors ?? [])[i];
    const label = `encounterAnchors[${i}](${safeLabelId(a)})`;
    allErrors.push(...validateEncounterAnchorRecord(a, label).errors);
  }
  for (let i = 0; i < (pack.connections ?? []).length; i++) {
    const conn = (pack.connections ?? [])[i];
    const label = `connections[${i}](${safeLabelId(conn, 'fromZoneId')}->${safeLabelId(conn, 'toZoneId')})`;
    allErrors.push(...validateConnectionRecord(conn, label).errors);
  }
  // F-b6ded9eb / F-a8d37af0: run standalone per-element checks for abilities
  // and statuses only when the ruleset-bound pack validators below will not run
  // them, preventing duplicate structural + duplicate-ID reports.
  if (!rulesetValidatesAbilities) {
    for (let i = 0; i < (pack.abilities ?? []).length; i++) {
      const ability = (pack.abilities ?? [])[i];
      const label = `abilities[${i}](${safeLabelId(ability)})`;
      allErrors.push(...validateAbilityDefinition(ability, label).errors);
    }
  }
  if (!rulesetValidatesStatuses) {
    for (let i = 0; i < (pack.statuses ?? []).length; i++) {
      const status = (pack.statuses ?? [])[i];
      const label = `statuses[${i}](${safeLabelId(status)})`;
      allErrors.push(...validateStatusDefinition(status, label).errors);
    }
  }
  for (let i = 0; i < (pack.verbs ?? []).length; i++) {
    const verb = (pack.verbs ?? [])[i];
    const label = `verbs[${i}](${safeLabelId(verb)})`;
    if (!isPlainObject(verb)) {
      allErrors.push({ path: label, message: 'must be an object' });
    } else if (typeof verb.id !== 'string' || verb.id.length === 0) {
      allErrors.push({ path: `${label}.id`, message: 'required non-empty string' });
    }
  }
  // F-6fbd6e71: per-element district shape (id/name/zoneIds/tags). Zone-id
  // resolution is validateRefs' job and runs after this pass is clean.
  for (let i = 0; i < (pack.districts ?? []).length; i++) {
    const d = (pack.districts ?? [])[i];
    const label = `districts[${i}](${safeLabelId(d)})`;
    allErrors.push(...validateDistrictDefinition(d, label).errors);
  }
  // F-b6a8aa78: hazardDefinitions / items were unwalked collections — a
  // record with trigger:'whenever' + effects:'nope', or items:[{id:1}],
  // was loadContent ok:true then no-op'd or threw in the interpreter.
  for (let i = 0; i < (pack.hazardDefinitions ?? []).length; i++) {
    const h = (pack.hazardDefinitions ?? [])[i];
    const label = `hazardDefinitions[${i}](${safeLabelId(h)})`;
    allErrors.push(...validateHazardDefinition(h, label).errors);
  }
  for (let i = 0; i < (pack.items ?? []).length; i++) {
    const item = (pack.items ?? [])[i];
    const label = `items[${i}](${safeLabelId(item)})`;
    allErrors.push(...validateItemRecord(item, label).errors);
  }
  for (let i = 0; i < (pack.itemPlacements ?? []).length; i++) {
    const rec = (pack.itemPlacements ?? [])[i];
    const label = `itemPlacements[${i}](${safeLabelId(rec, 'itemId')})`;
    allErrors.push(...validateItemPlacementRecord(rec, label).errors);
  }
  if (isPlainObject(pack.entityAi)) {
    for (const [id, ai] of Object.entries(pack.entityAi)) {
      allErrors.push(...validateEntityAiState(ai, `entityAi.${sanitizeDiagnosticText(id)}`).errors);
    }
  }
  if (isPlainObject(pack.ruleProfiles)) {
    for (const [id, rec] of Object.entries(pack.ruleProfiles)) {
      allErrors.push(...validateRuleProfile(rec, `ruleProfiles.${sanitizeDiagnosticText(id)}`).errors);
    }
  }
  if (isPlainObject(pack.factions)) {
    for (const [id, rec] of Object.entries(pack.factions)) {
      const safeId = sanitizeDiagnosticText(id);
      const factionPath = `factions.${safeId}`;
      allErrors.push(...validateFactionRecord(rec, factionPath).errors);
      if (isPlainObject(rec) && typeof rec.id === 'string' && rec.id.length > 0 && rec.id !== id) {
        allErrors.push({
          path: `${factionPath}.id`,
          message:
            `faction record id "${sanitizeDiagnosticText(rec.id)}" does not match map key "${safeId}" — ` +
            `set factions["${safeId}"].id to "${safeId}" (or re-key the entry) or applyContentPack will drop it`,
        });
      }
    }
  }
  if (Array.isArray(pack.progressionTrees)) {
    for (let i = 0; i < pack.progressionTrees.length; i++) {
      const tree = pack.progressionTrees[i];
      const label = `progressionTrees[${i}](${safeLabelId(tree)})`;
      allErrors.push(...validateProgressionTreeDefinition(tree, label).errors);
    }
    allErrors.push(...collectDuplicateIds(pack.progressionTrees, 'progressionTrees', 'progression tree'));
  }
  if (pack.buildCatalog !== undefined) {
    const bc = validateBuildCatalog(pack.buildCatalog, 'pack.buildCatalog');
    allErrors.push(...bc.errors);
    allAdvisories.push(...bc.advisories);
  }

  // F-53fd73dc / F-a8d37af0: bind abilities and statuses against valid ruleset
  // (covers element shape, duplicate IDs, and ruleset resource/stat/tag binding in one pass).
  if (rulesetValidatesAbilities && pack.ruleset) {
    const ab = validateAbilityPack(pack.abilities!, pack.ruleset, 'pack.abilities');
    allErrors.push(...ab.errors);
    allAdvisories.push(...ab.advisories);
  }
  if (rulesetValidatesStatuses && pack.ruleset) {
    const st = validateStatusPackAgainstRuleset(pack.statuses!, pack.ruleset, 'pack.statuses');
    allErrors.push(...st.errors);
    allAdvisories.push(...st.advisories);
  }

  // F-9c5db864: pack-level uniqueness for standalone collections (skip abilities/statuses
  // when already checked by validateAbilityPack / validateStatusPackAgainstRuleset above).
  if (!rulesetValidatesAbilities) {
    allErrors.push(...collectDuplicateIds(pack.abilities ?? [], 'abilities', 'ability'));
  }
  if (!rulesetValidatesStatuses) {
    allErrors.push(...collectDuplicateIds(pack.statuses ?? [], 'statuses', 'status'));
  }
  allErrors.push(...collectDuplicateIds(pack.verbs ?? [], 'verbs', 'verb'));
  allErrors.push(...collectDuplicateIds(pack.hazardDefinitions ?? [], 'hazardDefinitions', 'hazard'));
  allErrors.push(...collectDuplicateIds(pack.items ?? [], 'items', 'item'));

  // Cross-reference validation. validateRefs reads .id off elements, so only run it once
  // per-element structural validation has confirmed shapes (errors above already flag bad
  // elements). It is null-safe for the fields it touches here.
  const refsSkipped = allErrors.length > 0;
  if (!refsSkipped) {
    const refResult = validateRefs(pack);
    allErrors.push(...refResult.errors);
    allAdvisories.push(...refResult.advisories);
  }

  const ok = allErrors.length === 0;
  const counts = formatCollectionCounts(pack);

  const summary = ok
    ? `Content loaded: ${counts}`
    : `Content invalid (${allErrors.length} error${allErrors.length === 1 ? '' : 's'}): ${counts}\n${formatErrors({ ok: false, errors: allErrors })}` +
      (refsSkipped
        ? '\nNote: cross-reference validation (validateRefs) was skipped due to structural errors above — fix them and re-run to check references.'
        : '');

  return { ok, errors: allErrors, advisories: allAdvisories, pack, summary };
}
