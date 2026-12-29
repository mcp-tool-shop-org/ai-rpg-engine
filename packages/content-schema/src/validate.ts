// Runtime content validators — clear errors, no external deps

import { sanitizeDiagnosticText } from './diagnostic.js';

// --- Result type ---

export type ValidationError = {
  path: string;
  message: string;
  code?: string;
  entityId?: string;
  profileId?: string;
};

export type ValidationResult = {
  ok: boolean;
  errors: ValidationError[];
};

function fail(errors: ValidationError[]): ValidationResult {
  return { ok: false, errors };
}

// --- Helpers ---

type Checker = { errors: ValidationError[]; path: string };

function checker(path: string): Checker {
  return { errors: [], path };
}

function describeNumber(v: unknown): string {
  if (typeof v !== 'number') return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  return String(v);
}

function describeReceived(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof v === 'string') return v.length === 0 ? 'empty string ""' : `"${sanitizeDiagnosticText(v)}"`;
  if (typeof v === 'number') return describeNumber(v);
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function reqStr(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (typeof v !== 'string' || v.length === 0) {
    c.errors.push({ path: `${c.path}.${field}`, message: `required non-empty string (got ${describeReceived(v)})` });
  }
}

/** Non-finite numbers (NaN / ±Infinity, including JSON 1e1000 overflow) are authoring errors, not values to clamp. */
function finiteNumMessage(field: string, v: unknown, required: boolean): string {
  const got = describeNumber(v);
  const requirement = required ? 'required finite number' : `must be a finite number if provided`;
  return `${requirement} (got ${got}) — NaN/Infinity is an authoring error, not a value to clamp. Set ${field} to a finite number (JSON 1e1000 overflows to Infinity).`;
}

function reqNum(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: finiteNumMessage(field, v, true) });
  }
}

function optStr(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (v !== undefined && typeof v !== 'string') {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be a string if provided (got ${describeReceived(v)})` });
  }
}

function optNum(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (v === undefined) return;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: finiteNumMessage(field, v, false) });
  }
}

function optStrArr(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (v === undefined) return;
  if (!Array.isArray(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be an array if provided (got ${describeReceived(v)})` });
    return;
  }
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== 'string') {
      c.errors.push({ path: `${c.path}.${field}[${i}]`, message: `must be a string (got ${describeReceived(v[i])})` });
    }
  }
}

function reqStrArr(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (!Array.isArray(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `required array (got ${describeReceived(v)})` });
    return;
  }
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== 'string') {
      c.errors.push({ path: `${c.path}.${field}[${i}]`, message: `must be a string (got ${describeReceived(v[i])})` });
    }
  }
}

function optScalarRecord(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (v === undefined) return;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be an object if provided (got ${describeReceived(v)})` });
    return;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const t = typeof val;
    if (t !== 'string' && t !== 'number' && t !== 'boolean') {
      c.errors.push({ path: `${c.path}.${field}.${k}`, message: `must be a string, number, or boolean (got ${describeReceived(val)})` });
    } else if (t === 'number' && !Number.isFinite(val as number)) {
      c.errors.push({
        path: `${c.path}.${field}.${k}`,
        message: finiteNumMessage(`${field}.${k}`, val, false),
      });
    }
  }
}

function optResistanceRecord(c: Checker, obj: Record<string, unknown>, field: string): void {
  const v = obj[field];
  if (v === undefined) return;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be an object if provided (got ${describeReceived(v)})` });
    return;
  }
  // Unknown level names are dropped at intake (entityBlueprintToState), not
  // refused here — a typo'd resistance must not skip the whole entity.
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== 'string') {
      c.errors.push({ path: `${c.path}.${field}.${k}`, message: `must be a string if provided (got ${describeReceived(val)})` });
    }
  }
}

function optRecord(c: Checker, obj: Record<string, unknown>, field: string, valType: 'string' | 'number'): void {
  const v = obj[field];
  if (v === undefined) return;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be an object if provided (got ${describeReceived(v)})` });
    return;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (valType === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        c.errors.push({
          path: `${c.path}.${field}.${k}`,
          message: finiteNumMessage(`${field}.${k}`, val, false),
        });
      }
    } else if (typeof val !== valType) {
      c.errors.push({ path: `${c.path}.${field}.${k}`, message: `must be a ${valType} (got ${describeReceived(val)})` });
    }
  }
}

function reqEnum<T extends string>(c: Checker, obj: Record<string, unknown>, field: string, values: T[]): void {
  const v = obj[field];
  if (!values.includes(v as T)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be one of: ${values.join(', ')} (got ${describeReceived(v)})` });
  }
}

function optEnum<T extends string>(c: Checker, obj: Record<string, unknown>, field: string, values: T[]): void {
  const v = obj[field];
  if (v === undefined) return;
  if (!values.includes(v as T)) {
    c.errors.push({ path: `${c.path}.${field}`, message: `must be one of: ${values.join(', ')} (got ${describeReceived(v)})` });
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// --- Sub-schema validators ---

function vScalarParams(c: Checker, params: Record<string, unknown>, paramsPath: string): void {
  for (const [k, val] of Object.entries(params)) {
    const t = typeof val;
    if (t !== 'string' && t !== 'number' && t !== 'boolean') {
      c.errors.push({
        path: `${paramsPath}.${k}`,
        message: `must be a string, finite number, or boolean (got ${describeReceived(val)})`,
      });
    } else if (t === 'number' && !Number.isFinite(val as number)) {
      c.errors.push({
        path: `${paramsPath}.${k}`,
        message: finiteNumMessage(`params.${k}`, val, false),
      });
    }
  }
}

function vConditionSpec(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'type');
  if (v.params !== undefined) {
    if (!isObj(v.params)) {
      c.errors.push({ path: `${path}.params`, message: 'must be an object' });
    } else {
      vScalarParams(c, v.params, `${path}.params`);
    }
  }
  return c.errors;
}

function vEffectDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'type');
  optEnum(c, v, 'target', ['actor', 'target', 'zone']);
  if (v.params !== undefined) {
    if (!isObj(v.params)) {
      c.errors.push({ path: `${path}.params`, message: 'must be an object' });
    } else {
      vScalarParams(c, v.params, `${path}.params`);
    }
  }
  return c.errors;
}

function vRewardDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'type');
  if (!isObj(v.params)) {
    c.errors.push({ path: `${path}.params`, message: 'required object' });
  } else {
    vScalarParams(c, v.params, `${path}.params`);
  }
  return c.errors;
}

function vTargetSpec(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  // `type` stays required (the back-compat flat enum and the default source for
  // the independent axes when they are omitted).
  reqEnum(c, v, 'type', ['self', 'single', 'zone', 'all-enemies', 'none']);
  optNum(c, v, 'range');
  optStrArr(c, v, 'filter');
  // Independent axes (optional) — accepted alongside the flat `type`.
  optEnum(c, v, 'scope', ['self', 'single', 'all']);
  optEnum(c, v, 'affiliation', ['ally', 'enemy', 'any']);
  optEnum(c, v, 'life', ['alive', 'dead', 'any']);
  optStr(c, v, 'area');
  if (v.includeSelf !== undefined && typeof v.includeSelf !== 'boolean') {
    c.errors.push({ path: `${path}.includeSelf`, message: `must be a boolean if provided` });
  }
  return c.errors;
}

function vResourceCost(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'resourceId');
  reqNum(c, v, 'amount');
  if (typeof v.amount === 'number' && Number.isFinite(v.amount) && v.amount < 0) {
    c.errors.push({ path: `${path}.amount`, message: 'must be a non-negative number' });
  }
  return c.errors;
}

function vCheckDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'stat');
  reqNum(c, v, 'difficulty');
  optStr(c, v, 'onFail');
  return c.errors;
}

function vDurationSpec(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqEnum(c, v, 'type', ['ticks', 'permanent', 'conditional']);
  optNum(c, v, 'value');
  if (v.type === 'ticks' && v.value === undefined) {
    c.errors.push({ path: `${path}.value`, message: 'ticks duration value is required and must be a positive integer' });
  } else if (typeof v.value === 'number' && Number.isFinite(v.value)) {
    if (v.type === 'ticks') {
      if (!Number.isInteger(v.value) || v.value < 1) {
        c.errors.push({ path: `${path}.value`, message: 'ticks duration value must be a positive integer' });
      }
    } else if (v.value < 0) {
      c.errors.push({ path: `${path}.value`, message: 'must be a non-negative number' });
    }
  }
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  return c.errors;
}

function vModifierDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'stat');
  reqEnum(c, v, 'operation', ['add', 'multiply']);
  reqNum(c, v, 'value');
  return c.errors;
}

function vTriggerDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'event');
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  c.errors.push(...vEffectDefinition(`${path}.effect`, v.effect));
  return c.errors;
}

function vTextBlock(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'text');
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  return c.errors;
}

function vExitDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'targetZoneId');
  optStr(c, v, 'label');
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  optEnum(c, v, 'mode', ['hard', 'soft']);
  optStr(c, v, 'reason');
  return c.errors;
}

function vArr(path: string, arr: unknown, itemValidator: (p: string, v: unknown) => ValidationError[]): ValidationError[] {
  if (!Array.isArray(arr)) return [{ path, message: `must be an array (got ${describeReceived(arr)})` }];
  const errors: ValidationError[] = [];
  for (let i = 0; i < arr.length; i++) {
    errors.push(...itemValidator(`${path}[${i}]`, arr[i]));
  }
  return errors;
}

function optArr(path: string, arr: unknown, itemValidator: (p: string, v: unknown) => ValidationError[]): ValidationError[] {
  if (arr === undefined) return [];
  return vArr(path, arr, itemValidator);
}

// --- Top-level validators ---

export function validateEntityBlueprint(v: unknown, path = 'EntityBlueprint'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'type');
  reqStr(c, v, 'name');
  optStrArr(c, v, 'tags');
  optRecord(c, v, 'baseStats', 'number');
  optRecord(c, v, 'baseResources', 'number');
  optStrArr(c, v, 'startingStatuses');
  optStrArr(c, v, 'inventory');
  optRecord(c, v, 'equipment', 'string');
  optStr(c, v, 'aiProfile');
  optStrArr(c, v, 'scripts');
  optScalarRecord(c, v, 'relations');
  optScalarRecord(c, v, 'custom');
  optResistanceRecord(c, v, 'resistances');
  optStr(c, v, 'faction');
  optStr(c, v, 'ruleProfileId');
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateAbilityDefinition(v: unknown, path = 'AbilityDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqStr(c, v, 'verb');
  reqStrArr(c, v, 'tags');
  c.errors.push(...optArr(`${path}.costs`, v.costs, vResourceCost));
  c.errors.push(...vTargetSpec(`${path}.target`, v.target));
  c.errors.push(...optArr(`${path}.checks`, v.checks, vCheckDefinition));
  if (!Array.isArray(v.effects)) {
    c.errors.push({ path: `${path}.effects`, message: 'required array' });
  } else {
    c.errors.push(...vArr(`${path}.effects`, v.effects, vEffectDefinition));
  }
  optNum(c, v, 'cooldown');
  if (typeof v.cooldown === 'number' && Number.isFinite(v.cooldown) && v.cooldown < 0) {
    c.errors.push({ path: `${path}.cooldown`, message: 'must be a non-negative number' });
  }
  c.errors.push(...optArr(`${path}.requirements`, v.requirements, vConditionSpec));
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateStatusDefinition(v: unknown, path = 'StatusDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqStrArr(c, v, 'tags');
  reqEnum(c, v, 'stacking', ['replace', 'stack', 'refresh']);
  optNum(c, v, 'maxStacks');
  if (typeof v.maxStacks === 'number' && Number.isFinite(v.maxStacks) && (!Number.isInteger(v.maxStacks) || v.maxStacks < 1)) {
    c.errors.push({ path: `${path}.maxStacks`, message: 'must be a positive integer' });
  }
  if (v.duration !== undefined) {
    c.errors.push(...vDurationSpec(`${path}.duration`, v.duration));
  }
  c.errors.push(...optArr(`${path}.modifiers`, v.modifiers, vModifierDefinition));
  c.errors.push(...optArr(`${path}.triggers`, v.triggers, vTriggerDefinition));
  c.errors.push(...optArr(`${path}.removal`, v.removal, vConditionSpec));
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Cross-validates a collection of StatusDefinitions.
 *
 * Runs `validateStatusDefinition()` on each entry, then checks:
 * - No duplicate IDs
 * - When `knownTags` is supplied, used tags must be ⊆ declared (ERROR — a pack
 *   that ships `tags: ['made-up']` against a ruleset that declared its
 *   vocabulary is invalid). When `knownTags` is omitted the tag check is
 *   skipped; there is no invented global vocabulary.
 */
export function validateStatusDefinitionPack(
  defs: unknown[],
  knownTags?: string[],
  path = 'StatusDefinitionPack',
): ValidationResult & { advisories: ValidationError[] } {
  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];

  if (!Array.isArray(defs)) {
    return { ok: false, errors: [{ path, message: `must be an array (got ${describeReceived(defs)})` }], advisories: [] };
  }

  let tagSet: Set<string> | null = null;
  if (knownTags !== undefined) {
    if (!Array.isArray(knownTags)) {
      return {
        ok: false,
        errors: [
          {
            path: `${path}.knownTags`,
            message: `knownTags must be an array of strings if provided (got ${describeReceived(knownTags)})`,
          },
        ],
        advisories: [],
      };
    }
    tagSet = new Set(knownTags.filter((t): t is string => typeof t === 'string'));
  }

  const sortedDeclared = tagSet ? [...tagSet].sort() : [];
  const declaredPreview =
    sortedDeclared.length === 0
      ? '(none declared)'
      : sortedDeclared.length <= 20
        ? sortedDeclared.map((t) => sanitizeDiagnosticText(t)).join(', ')
        : `${sortedDeclared.slice(0, 20).map((t) => sanitizeDiagnosticText(t)).join(', ')}, +${sortedDeclared.length - 20} more`;

  const seenIds = new Set<string>();

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    const defPath = `${path}[${i}]`;

    // Structural validation
    const structResult = validateStatusDefinition(def, defPath);
    errors.push(...structResult.errors);

    if (!isObj(def)) continue;

    // Duplicate ID check
    const id = def.id;
    if (typeof id === 'string') {
      if (seenIds.has(id)) {
        errors.push({
          path: `${defPath}.id`,
          message: `duplicate status id "${sanitizeDiagnosticText(id)}" — status ids must be unique; rename one of the copies`,
        });
      }
      seenIds.add(id);
    }

    // used ⊆ declared. Bound only when the caller supplies the declared set —
    // that is the pack's contentConventions.statusTags, not a guessed vocab.
    if (tagSet && Array.isArray(def.tags)) {
      for (let j = 0; j < (def.tags as unknown[]).length; j++) {
        const tag = (def.tags as unknown[])[j];
        if (typeof tag === 'string' && !tagSet.has(tag)) {
          errors.push({
            path: `${defPath}.tags[${j}]`,
            message: `tag "${sanitizeDiagnosticText(tag)}" is not in the declared statusTags vocabulary (allowed: ${declaredPreview})`,
          });
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, advisories };
}

/**
 * Bind a status pack against a ruleset's `contentConventions.statusTags`.
 *
 * One helper for every starter's schema-conformance (and for JSON packs that
 * have a ruleset in hand). Passes the declared tags through to
 * {@link validateStatusDefinitionPack} so used ⊆ declared is an error, not an
 * advisory the caller can ignore.
 */
export function validateStatusPackAgainstRuleset(
  defs: unknown[],
  ruleset: { contentConventions?: { statusTags?: string[] } },
  path = 'StatusDefinitionPack',
): ValidationResult & { advisories: ValidationError[] } {
  if (!isObj(ruleset)) {
    return {
      ok: false,
      errors: [
        {
          path: `${path}.ruleset`,
          message: `ruleset must be an object (got ${describeReceived(ruleset)})`,
        },
      ],
      advisories: [],
    };
  }
  if (ruleset.contentConventions !== undefined && !isObj(ruleset.contentConventions)) {
    return {
      ok: false,
      errors: [
        {
          path: `${path}.ruleset.contentConventions`,
          message: `ruleset.contentConventions must be an object if provided (got ${describeReceived(ruleset.contentConventions)})`,
        },
      ],
      advisories: [],
    };
  }
  return validateStatusDefinitionPack(defs, ruleset.contentConventions?.statusTags, path);
}

export function validateZoneDefinition(v: unknown, path = 'ZoneDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  optStrArr(c, v, 'tags');
  if (v.description !== undefined) {
    c.errors.push(...vArr(`${path}.description`, v.description, vTextBlock));
  }
  optStrArr(c, v, 'neighbors');
  optNum(c, v, 'light');
  optNum(c, v, 'noise');
  optStrArr(c, v, 'hazards');
  optStrArr(c, v, 'interactables');
  optStrArr(c, v, 'entities');
  optStrArr(c, v, 'hazardRefs');
  if (v.scene !== undefined) {
    c.errors.push(...vSceneDescriptor(`${path}.scene`, v.scene));
  }
  c.errors.push(...optArr(`${path}.exits`, v.exits, vExitDefinition));
  // C3/P2 — the entry gate.
  if (v.entryGate !== undefined) {
    c.errors.push(...vEntryGate(`${path}.entryGate`, v.entryGate));
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

/** C3/P4 scene descriptor — stable keys only, matching ZoneDefinition.scene. */
function vSceneDescriptor(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object if provided' }];
  const c = checker(path);
  optStr(c, v, 'biome');
  optStr(c, v, 'timeOfDay');
  optEnum(c, v, 'dressingDensity', ['sparse', 'normal', 'dense']);
  optStrArr(c, v, 'variantTags');
  return c.errors;
}

/**
 * `EntryGateDefinition` shape guard.
 *
 * ⚠ AN EMPTY `conditions` ARRAY IS REFUSED. An AND-array with no members is
 * vacuously TRUE, so an empty gate silently unlocks the zone it was authored to
 * lock — the most dangerous shape this type can take, and indistinguishable from
 * a working gate by inspection. The exporter also refuses to emit one (a gate
 * whose conditions all failed to compile exports as NO gate, with a warning);
 * this is the second line, at the boundary, because the pack may not have come
 * from our exporter.
 */
function vEntryGate(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  if (!Array.isArray(v.conditions)) {
    c.errors.push({ path: `${path}.conditions`, message: 'required array of ConditionSpec' });
  } else if (v.conditions.length === 0) {
    c.errors.push({
      path: `${path}.conditions`,
      message:
        'must not be empty — an AND-array with no members is vacuously TRUE, so an empty gate silently unlocks the zone. Omit `entryGate` to leave a zone ungated.',
    });
  } else {
    c.errors.push(...vArr(`${path}.conditions`, v.conditions, vConditionSpec));
  }
  reqEnum(c, v, 'mode', ['hard', 'soft']);
  optStr(c, v, 'reason');
  return c.errors;
}

/**
 * `EntityPlacementRecord` — WHERE one entity stands (C3/P1).
 *
 * Referential resolution (does `entityId` name a real blueprint? does `zoneId`
 * name a real zone?) is NOT here: this is the structural guard, and the refs
 * pass owns cross-references. Splitting them matters because a shape failure
 * must stop the pack before `validateRefs` dereferences anything — C1's ledger
 * entry 5 is exactly this, where widening a shape guard did not close a
 * raw-`TypeError` hole because the refs pass ran unconditionally afterward.
 */
export function validateEntityPlacementRecord(v: unknown, path = 'EntityPlacementRecord'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'entityId');
  reqStr(c, v, 'zoneId');
  if (v.spawnCondition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.spawnCondition`, v.spawnCondition));
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

/** Authored giveItem: itemId onto entityId, optionally hidden or conditionally spawned. */
export function validateItemPlacementRecord(v: unknown, path = 'ItemPlacementRecord'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'itemId');
  reqStr(c, v, 'entityId');
  optStr(c, v, 'zoneId');
  optStr(c, v, 'containerId');
  optNum(c, v, 'quantity');
  if (typeof v.quantity === 'number' && Number.isFinite(v.quantity) && (!Number.isInteger(v.quantity) || v.quantity < 1)) {
    c.errors.push({ path: `${path}.quantity`, message: 'must be a positive integer if provided' });
  }
  optStr(c, v, 'slot');
  if (v.hidden !== undefined && typeof v.hidden !== 'boolean') {
    c.errors.push({ path: `${path}.hidden`, message: `must be a boolean if provided (got ${describeReceived(v.hidden)})` });
  }
  if (v.spawnCondition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.spawnCondition`, v.spawnCondition));
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

/** Directed or bidirectional zone connection record (F-d45a9c2a). */
export function validateConnectionRecord(v: unknown, path = 'ConnectionRecord'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'fromZoneId');
  reqStr(c, v, 'toZoneId');
  optStr(c, v, 'kind');
  if (v.bidirectional !== undefined && typeof v.bidirectional !== 'boolean') {
    c.errors.push({ path: `${path}.bidirectional`, message: `must be a boolean if provided (got ${describeReceived(v.bidirectional)})` });
  }
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  optEnum(c, v, 'mode', ['hard', 'soft']);
  optStr(c, v, 'reason');
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * `EncounterAnchorRecord` — a per-zone spawn-set entry (C3/P1).
 *
 * `probability` is range-checked here rather than clamped. A clamp turns an
 * authoring mistake into a silent behaviour change, which is the
 * silent-fallback shape C0 measured four separate times (`slot`, `rarity`,
 * `difficulty`, `genre`).
 *
 * `encounterType` is the closed map play's encounterAnchorsChannel accepts
 * (ambush/patrol/horde/duel). `boss-fight` and `solo` are deliberately absent.
 */
export const ENCOUNTER_ANCHOR_TYPES = ['ambush', 'patrol', 'horde', 'duel'] as const;

export function validateEncounterAnchorRecord(v: unknown, path = 'EncounterAnchorRecord'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'zoneId');
  reqEnum(c, v, 'encounterType', [...ENCOUNTER_ANCHOR_TYPES]);
  reqStrArr(c, v, 'enemyIds');
  reqNum(c, v, 'probability');
  if (typeof v.probability === 'number' && Number.isFinite(v.probability) && (v.probability < 0 || v.probability > 1)) {
    c.errors.push({
      path: `${path}.probability`,
      message: 'must be a finite number in [0, 1] — a spawn chance outside that range is an authoring error, not a value to clamp',
    });
  }
  reqNum(c, v, 'cooldownTurns');
  if (typeof v.cooldownTurns === 'number' && (!Number.isInteger(v.cooldownTurns) || v.cooldownTurns < 0)) {
    c.errors.push({
      path: `${path}.cooldownTurns`,
      message: 'must be a non-negative integer number of rounds',
    });
  }
  reqStrArr(c, v, 'tags');
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Typed hazard record (F-b6a8aa78). Shape mirrors ContentPack.hazardDefinitions
 * — reqStr id/trigger, effects as an array of objects, finite optionals.
 * Cross-ref of zone.hazardRefs → hazard id is validateRefs' job.
 */
export function validateHazardDefinition(v: unknown, path = 'HazardDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'trigger');
  optStr(c, v, 'name');
  optNum(c, v, 'moveCostDelta');
  optStr(c, v, 'passable');
  if (v.blocksVision !== undefined && typeof v.blocksVision !== 'boolean') {
    c.errors.push({ path: `${path}.blocksVision`, message: 'must be a boolean if provided' });
  }
  optStrArr(c, v, 'weatherConditions');
  optStrArr(c, v, 'immuneTags');
  optStrArr(c, v, 'tags');
  if (!Array.isArray(v.effects)) {
    c.errors.push({ path: `${path}.effects`, message: 'required array of objects' });
  } else {
    for (let i = 0; i < (v.effects as unknown[]).length; i++) {
      if (!isObj((v.effects as unknown[])[i])) {
        c.errors.push({ path: `${path}.effects[${i}]`, message: 'must be an object' });
      }
    }
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Minimal item record (F-b6a8aa78). Non-empty string id; refuse non-objects.
 * Full slot/rarity/loadout shape lives on `@ai-rpg-engine/equipment`
 * ItemDefinition, which is assignable to ContentPack.items. Cross-ref of
 * inventory/reward ids is validateGameContent's job.
 */
export function validateItemRecord(v: unknown, path = 'ItemDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  optStr(c, v, 'name');
  optStr(c, v, 'description');
  optStr(c, v, 'slot');
  optStr(c, v, 'rarity');
  optRecord(c, v, 'statModifiers', 'number');
  optRecord(c, v, 'resourceModifiers', 'number');
  optStrArr(c, v, 'grantedTags');
  optStrArr(c, v, 'grantedVerbs');
  optStrArr(c, v, 'requiredTags');
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Structural district record (F-6fbd6e71). Shape mirrors ContentPack.districts
 * — id/name/zoneIds/tags required; controllingFaction and baseMetrics optional.
 * Zone-id resolution against pack.zones is validateRefs' job.
 */
export function validateDistrictDefinition(v: unknown, path = 'DistrictDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqStrArr(c, v, 'zoneIds');
  reqStrArr(c, v, 'tags');
  optStr(c, v, 'controllingFaction');
  optRecord(c, v, 'baseMetrics', 'number');
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Structural RuleProfile (F-0987c369). statMapping.attack/precision/resolve
 * required non-empty strings. formulaOverrides is reserved and unread.
 */
export function validateRuleProfile(v: unknown, path = 'RuleProfile'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  const mapping = v.statMapping;
  if (!isObj(mapping)) {
    c.errors.push({ path: `${path}.statMapping`, message: 'required object { attack, precision, resolve }' });
    return { ok: false, errors: c.errors };
  }
  const m = checker(`${path}.statMapping`);
  reqStr(m, mapping, 'attack');
  reqStr(m, mapping, 'precision');
  reqStr(m, mapping, 'resolve');
  c.errors.push(...m.errors);
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Structural PackFactionRecord (F-4432e397). id/name/disposition required
 * non-empty strings; reputation required finite number.
 */
export function validateFactionRecord(v: unknown, path = 'FactionRecord'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqNum(c, v, 'reputation');
  reqStr(c, v, 'disposition');
  return { ok: c.errors.length === 0, errors: c.errors };
}

/**
 * Structural EntityAiState (F-4432e397). profileId required non-empty string;
 * goals/fears optional string arrays; alertLevel optional finite number;
 * knowledge optional plain object.
 */
export function validateEntityAiState(v: unknown, path = 'EntityAiState'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object ({ profileId, goals?, fears?, alertLevel?, knowledge? })' }]);
  const c = checker(path);
  reqStr(c, v, 'profileId');
  optStrArr(c, v, 'goals');
  optStrArr(c, v, 'fears');
  optNum(c, v, 'alertLevel');
  if (v.knowledge !== undefined && !isObj(v.knowledge)) {
    c.errors.push({ path: `${path}.knowledge`, message: 'must be an object if provided' });
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateRoomDefinition(v: unknown, path = 'RoomDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  if (!Array.isArray(v.zones)) {
    c.errors.push({ path: `${path}.zones`, message: 'required array of ZoneDefinition' });
  } else {
    for (let i = 0; i < (v.zones as unknown[]).length; i++) {
      const zr = validateZoneDefinition((v.zones as unknown[])[i], `${path}.zones[${i}]`);
      c.errors.push(...zr.errors);
    }
  }
  optStrArr(c, v, 'tags');
  if (v.ambientText !== undefined) {
    c.errors.push(...vArr(`${path}.ambientText`, v.ambientText, vTextBlock));
  }
  optStrArr(c, v, 'hazards');
  optStrArr(c, v, 'encounterTable');
  c.errors.push(...optArr(`${path}.exits`, v.exits, vExitDefinition));
  optStrArr(c, v, 'scripts');
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateQuestDefinition(v: unknown, path = 'QuestDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  if (!Array.isArray(v.stages)) {
    c.errors.push({ path: `${path}.stages`, message: 'required array of QuestStage' });
  } else {
    const stages = v.stages as unknown[];
    // Collect ids first so nextStage/failStage can resolve against this quest
    // the same way dialogue nextNodeId resolves against node keys (F-640e9025),
    // and flag duplicate stage IDs (F-f1bf7597).
    const stageIds = new Set<string>();
    const seenStageIds = new Set<string>();
    for (const s of stages) {
      if (isObj(s) && typeof s.id === 'string' && s.id.length > 0) stageIds.add(s.id);
    }
    for (let i = 0; i < stages.length; i++) {
      const s = stages[i];
      const sp = `${path}.stages[${i}]`;
      if (!isObj(s)) {
        c.errors.push({ path: sp, message: 'must be an object' });
      } else {
        const sc = checker(sp);
        reqStr(sc, s, 'id');
        if (typeof s.id === 'string' && s.id.length > 0) {
          if (seenStageIds.has(s.id)) {
            sc.errors.push({
              path: `${sp}.id`,
              message: `duplicate stage id "${sanitizeDiagnosticText(s.id)}" — stage ids within a quest must be unique`,
            });
          }
          seenStageIds.add(s.id);
        }
        reqStr(sc, s, 'name');
        optStr(sc, s, 'description');
        optStrArr(sc, s, 'objectives');
        optStr(sc, s, 'nextStage');
        optStr(sc, s, 'failStage');
        c.errors.push(...optArr(`${sp}.triggers`, s.triggers, vTriggerDefinition));
        // Non-final wallpaper: a stage that is not last and has neither a
        // trigger nor a nextStage can never leave stage 1. Final stages may
        // omit both (single-stage quests complete via their own trigger, or
        // are the last hop after nextStage).
        if (i < stages.length - 1) {
          const hasTriggers = Array.isArray(s.triggers) && (s.triggers as unknown[]).length > 0;
          const hasNext = typeof s.nextStage === 'string' && s.nextStage.length > 0;
          if (!hasTriggers && !hasNext) {
            sc.errors.push({
              path: sp,
              message:
                'non-final stage has neither triggers nor nextStage — journal wallpaper that can never advance. Author a trigger (advance/progress) and/or nextStage, or drop the stage.',
            });
          }
        }
        // A dangling hop cannot complete: nextStage/failStage, when present,
        // must equal some stages[j].id. Error, not advisory.
        if (typeof s.nextStage === 'string' && s.nextStage.length > 0 && !stageIds.has(s.nextStage)) {
          sc.errors.push({
            path: `${sp}.nextStage`,
            message: `references unknown stage "${sanitizeDiagnosticText(s.nextStage)}"`,
          });
        }
        if (typeof s.failStage === 'string' && s.failStage.length > 0 && !stageIds.has(s.failStage)) {
          sc.errors.push({
            path: `${sp}.failStage`,
            message: `references unknown stage "${sanitizeDiagnosticText(s.failStage)}"`,
          });
        }
        c.errors.push(...sc.errors);
      }
    }
  }
  c.errors.push(...optArr(`${path}.triggers`, v.triggers, vTriggerDefinition));
  c.errors.push(...optArr(`${path}.rewards`, v.rewards, vRewardDefinition));
  c.errors.push(...optArr(`${path}.failConditions`, v.failConditions, vConditionSpec));
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateDialogueDefinition(
  v: unknown,
  path = 'DialogueDefinition',
): ValidationResult & { advisories: ValidationError[] } {
  if (!isObj(v)) return { ...fail([{ path, message: 'must be an object' }]), advisories: [] };
  const c = checker(path);
  const advisories: ValidationError[] = [];
  reqStr(c, v, 'id');
  reqStrArr(c, v, 'speakers');
  reqStr(c, v, 'entryNodeId');

  if (!isObj(v.nodes)) {
    c.errors.push({ path: `${path}.nodes`, message: 'required object mapping nodeId → DialogueNode' });
  } else {
    const nodes = v.nodes as Record<string, unknown>;
    const nodeIds = new Set(Object.keys(nodes));
    const declaredSpeakers = new Set<string>(
      Array.isArray(v.speakers)
        ? (v.speakers as unknown[]).filter((s): s is string => typeof s === 'string')
        : [],
    );
    const declaredSpeakersLower = new Set<string>(
      [...declaredSpeakers].map((s) => s.toLowerCase()),
    );
    const speakersUseDisplayNames = [...declaredSpeakers].some((s) => /[A-Z\s]/.test(s));

    // Verify entryNodeId exists
    if (typeof v.entryNodeId === 'string' && !nodeIds.has(v.entryNodeId)) {
      c.errors.push({ path: `${path}.entryNodeId`, message: `references missing node "${sanitizeDiagnosticText(v.entryNodeId)}"` });
    }

    for (const [nodeId, node] of Object.entries(nodes)) {
      const safeNodeId = sanitizeDiagnosticText(nodeId);
      const np = `${path}.nodes.${safeNodeId}`;
      if (!isObj(node)) {
        c.errors.push({ path: np, message: 'must be an object' });
        continue;
      }
      const nc = checker(np);
      reqStr(nc, node, 'id');
      optStr(nc, node, 'speaker');

      // Advisory for undeclared node.speaker (F-fa0a3d9c):
      // Dialogue packs conventionally put entity IDs in dialogue.speakers and
      // capitalized display names in node.speaker (e.g. 'npc-quartermaster' vs
      // 'Quartermaster'). Warn when dialogue.speakers is empty or when node.speaker
      // looks like an entity id (or speakers itself uses display names) and is undeclared.
      if (typeof node.speaker === 'string' && node.speaker.length > 0) {
        if (declaredSpeakers.size === 0) {
          advisories.push({
            path: `${np}.speaker`,
            message: `speaker "${sanitizeDiagnosticText(node.speaker)}" is set on node "${safeNodeId}" while dialogue.speakers is empty — declare participating speaker ids in dialogue.speakers`,
          });
        } else if (
          !declaredSpeakers.has(node.speaker) &&
          !declaredSpeakersLower.has(node.speaker.toLowerCase()) &&
          (speakersUseDisplayNames || /^[a-z0-9][a-z0-9_-]*$/.test(node.speaker))
        ) {
          advisories.push({
            path: `${np}.speaker`,
            message: `speaker "${sanitizeDiagnosticText(node.speaker)}" is not declared in dialogue.speakers — add it to dialogue.speakers or fix the speaker id`,
          });
        }
      }

      // text can be string or TextBlock[]
      if (typeof node.text !== 'string' && !Array.isArray(node.text)) {
        nc.errors.push({ path: `${np}.text`, message: 'must be a string or TextBlock[]' });
      } else if (Array.isArray(node.text)) {
        nc.errors.push(...vArr(`${np}.text`, node.text, vTextBlock));
      }

      // Validate id matches key
      if (typeof node.id === 'string' && node.id !== nodeId) {
        nc.errors.push({ path: `${np}.id`, message: `node id "${sanitizeDiagnosticText(node.id)}" does not match key "${safeNodeId}"` });
      }

      // choices
      if (node.choices !== undefined) {
        if (!Array.isArray(node.choices)) {
          nc.errors.push({ path: `${np}.choices`, message: 'must be an array' });
        } else {
          const seenChoiceIds = new Set<string>();
          for (let i = 0; i < (node.choices as unknown[]).length; i++) {
            const ch = (node.choices as unknown[])[i];
            const cp = `${np}.choices[${i}]`;
            if (!isObj(ch)) {
              nc.errors.push({ path: cp, message: 'must be an object' });
            } else {
              const cc = checker(cp);
              reqStr(cc, ch, 'id');
              if (typeof ch.id === 'string' && ch.id.length > 0) {
                if (seenChoiceIds.has(ch.id)) {
                  const safeChoiceId = sanitizeDiagnosticText(ch.id);
                  cc.errors.push({
                    path: `${cp}.id`,
                    message: `duplicate choice id "${safeChoiceId}" within node "${safeNodeId}" — choice ids within a node must be unique; rename one of the copies`,
                  });
                }
                seenChoiceIds.add(ch.id);
              }
              reqStr(cc, ch, 'text');
              reqStr(cc, ch, 'nextNodeId');
              if (typeof ch.nextNodeId === 'string' && !nodeIds.has(ch.nextNodeId)) {
                cc.errors.push({ path: `${cp}.nextNodeId`, message: `references missing node "${sanitizeDiagnosticText(ch.nextNodeId)}"` });
              }
              if (ch.condition !== undefined) {
                cc.errors.push(...vConditionSpec(`${cp}.condition`, ch.condition));
              }
              cc.errors.push(...optArr(`${cp}.effects`, ch.effects, vEffectDefinition));
              nc.errors.push(...cc.errors);
            }
          }
        }
      }

      // effects on node
      nc.errors.push(...optArr(`${np}.effects`, node.effects, vEffectDefinition));
      // nextNodeId
      if (node.nextNodeId !== undefined) {
        if (typeof node.nextNodeId !== 'string') {
          nc.errors.push({ path: `${np}.nextNodeId`, message: 'must be a string' });
        } else if (!nodeIds.has(node.nextNodeId)) {
          nc.errors.push({ path: `${np}.nextNodeId`, message: `references missing node "${sanitizeDiagnosticText(node.nextNodeId)}"` });
        }
      }

      c.errors.push(...nc.errors);
    }

    // CA-07: reachability — walk from entryNodeId following choices + nextNodeId; any node
    // never visited is an orphan (unreachable). This is an advisory (the dialogue still
    // loads), not an error. Only walk when the entry node actually exists.
    if (typeof v.entryNodeId === 'string' && nodeIds.has(v.entryNodeId)) {
      const reachable = new Set<string>();
      const stack: string[] = [v.entryNodeId];
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (reachable.has(current)) continue;
        reachable.add(current);
        const node = nodes[current];
        if (!isObj(node)) continue;
        if (Array.isArray(node.choices)) {
          for (const ch of node.choices as unknown[]) {
            if (isObj(ch) && typeof ch.nextNodeId === 'string' && nodeIds.has(ch.nextNodeId)) {
              stack.push(ch.nextNodeId);
            }
          }
        }
        if (typeof node.nextNodeId === 'string' && nodeIds.has(node.nextNodeId)) {
          stack.push(node.nextNodeId);
        }
      }
      const safeEntryId = sanitizeDiagnosticText(v.entryNodeId);
      for (const nodeId of nodeIds) {
        if (!reachable.has(nodeId)) {
          const safeUnreachableId = sanitizeDiagnosticText(nodeId);
          advisories.push({
            path: `${path}.nodes.${safeUnreachableId}`,
            message: `node "${safeUnreachableId}" is unreachable from entry node "${safeEntryId}" — link a choice/nextNodeId to it or remove it`,
          });
        }
      }
    }
  }

  return { ok: c.errors.length === 0, errors: c.errors, advisories };
}

export function validateProgressionTreeDefinition(v: unknown, path = 'ProgressionTreeDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqStr(c, v, 'currency');
  if (!Array.isArray(v.nodes)) {
    c.errors.push({ path: `${path}.nodes`, message: 'required array of ProgressionNode' });
  } else {
    const nodeIds = new Set((v.nodes as unknown[]).filter(isObj).map((n) => n.id));
    const seenNodeIds = new Set<string>();
    const requiresGraph = new Map<string, string[]>();
    for (let i = 0; i < (v.nodes as unknown[]).length; i++) {
      const n = (v.nodes as unknown[])[i];
      const np = `${path}.nodes[${i}]`;
      if (!isObj(n)) {
        c.errors.push({ path: np, message: 'must be an object' });
      } else {
        const nc = checker(np);
        reqStr(nc, n, 'id');
        if (typeof n.id === 'string' && n.id.length > 0) {
          if (seenNodeIds.has(n.id)) {
            nc.errors.push({
              path: `${np}.id`,
              message: `duplicate node id "${sanitizeDiagnosticText(n.id)}" — progression node ids must be unique`,
            });
          }
          seenNodeIds.add(n.id);
        }
        reqStr(nc, n, 'name');
        optStr(nc, n, 'description');
        reqNum(nc, n, 'cost');
        if (typeof n.cost === 'number' && Number.isFinite(n.cost) && n.cost < 0) {
          nc.errors.push({ path: `${np}.cost`, message: 'must be a non-negative number' });
        }
        const validReqs: string[] = [];
        if (n.requires !== undefined) {
          if (!Array.isArray(n.requires)) {
            nc.errors.push({ path: `${np}.requires`, message: 'must be an array' });
          } else {
            for (let j = 0; j < (n.requires as unknown[]).length; j++) {
              const req = (n.requires as unknown[])[j];
              if (typeof req !== 'string') {
                nc.errors.push({ path: `${np}.requires[${j}]`, message: 'must be a string' });
              } else if (!nodeIds.has(req)) {
                nc.errors.push({ path: `${np}.requires[${j}]`, message: `references missing node "${sanitizeDiagnosticText(req)}"` });
              } else {
                validReqs.push(req);
              }
            }
          }
        }
        if (typeof n.id === 'string' && n.id.length > 0 && !requiresGraph.has(n.id)) {
          requiresGraph.set(n.id, validReqs);
        }
        if (!Array.isArray(n.effects)) {
          nc.errors.push({ path: `${np}.effects`, message: 'required array' });
        } else {
          nc.errors.push(...vArr(`${np}.effects`, n.effects, vEffectDefinition));
        }
        c.errors.push(...nc.errors);
      }
    }

    // Cycle detection over node.requires (F-f1bf7597): 0=unvisited, 1=visiting, 2=visited.
    const state = new Map<string, number>();
    const reportedCycles = new Set<string>();
    const dfs = (id: string, stack: string[]): void => {
      state.set(id, 1);
      stack.push(id);
      for (const req of requiresGraph.get(id) ?? []) {
        const s = state.get(req) ?? 0;
        if (s === 1) {
          const cycleStart = stack.indexOf(req);
          const cycle = [...stack.slice(cycleStart), req].map((nodeId) => sanitizeDiagnosticText(nodeId)).join(' -> ');
          if (!reportedCycles.has(cycle)) {
            reportedCycles.add(cycle);
            c.errors.push({
              path: `${path}.nodes`,
              message: `circular progression dependency detected: ${cycle}`,
            });
          }
        } else if (s === 0 && requiresGraph.has(req)) {
          dfs(req, stack);
        }
      }
      stack.pop();
      state.set(id, 2);
    };
    for (const id of requiresGraph.keys()) {
      if ((state.get(id) ?? 0) === 0) dfs(id, []);
    }
  }
  return { ok: c.errors.length === 0, errors: c.errors };
}

export function validateSoundCueDefinition(v: unknown, path = 'SoundCueDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'trigger');
  optEnum(c, v, 'channel', ['ambient', 'stinger', 'voice', 'ui']);
  optEnum(c, v, 'priority', ['low', 'normal', 'high']);
  if (v.condition !== undefined) {
    c.errors.push(...vConditionSpec(`${path}.condition`, v.condition));
  }
  optStrArr(c, v, 'tags');
  return { ok: c.errors.length === 0, errors: c.errors };
}

// --- Ruleset validator ---

/**
 * Cross-checks numeric bounds on a stat/resource definition (CA-04): min <= max, and
 * min <= default <= max. Only compares fields that are actually numbers, so a missing
 * (optional) min/max imposes no constraint. Reports structured errors naming the field.
 */
function checkBounds(c: Checker, v: Record<string, unknown>): void {
  const min = v.min;
  const max = v.max;
  const def = v.default;
  const hasMin = typeof min === 'number';
  const hasMax = typeof max === 'number';
  const hasDef = typeof def === 'number';

  if (hasMin && hasMax && (min as number) > (max as number)) {
    c.errors.push({
      path: `${c.path}.min`,
      message: `min (${min}) must be <= max (${max})`,
    });
  }
  if (hasDef && hasMin && (def as number) < (min as number)) {
    c.errors.push({
      path: `${c.path}.default`,
      message: `default (${def}) must be >= min (${min})`,
    });
  }
  if (hasDef && hasMax && (def as number) > (max as number)) {
    c.errors.push({
      path: `${c.path}.default`,
      message: `default (${def}) must be <= max (${max})`,
    });
  }
}

function vStatDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  optNum(c, v, 'min');
  optNum(c, v, 'max');
  reqNum(c, v, 'default');
  checkBounds(c, v);
  return c.errors;
}

function vResourceDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  optNum(c, v, 'min');
  optNum(c, v, 'max');
  reqNum(c, v, 'default');
  optNum(c, v, 'regenRate');
  checkBounds(c, v);
  return c.errors;
}

function vVerbDefinition(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  optStrArr(c, v, 'tags');
  optStr(c, v, 'description');
  return c.errors;
}

function vFormulaDeclaration(path: string, v: unknown): ValidationError[] {
  if (!isObj(v)) return [{ path, message: 'must be an object' }];
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  optStr(c, v, 'description');
  reqStrArr(c, v, 'inputs');
  reqStr(c, v, 'output');
  return c.errors;
}

function checkDuplicateIds(
  errors: ValidationError[],
  collectionPath: string,
  kind: string,
  items: unknown[],
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isObj(item)) continue;
    if (typeof item.id === 'string') {
      if (seen.has(item.id)) {
        const safeId = sanitizeDiagnosticText(item.id);
        errors.push({
          path: `${collectionPath}[${i}](${safeId}).id`,
          message: `duplicate ${kind} id "${safeId}" — ${kind} ids must be unique; rename one of the copies`,
        });
      }
      seen.add(item.id);
    }
  }
}

export function validateRulesetDefinition(v: unknown, path = 'RulesetDefinition'): ValidationResult {
  if (!isObj(v)) return fail([{ path, message: 'must be an object' }]);
  const c = checker(path);
  reqStr(c, v, 'id');
  reqStr(c, v, 'name');
  reqStr(c, v, 'version');

  if (!Array.isArray(v.stats)) {
    c.errors.push({ path: `${path}.stats`, message: 'required array of StatDefinition' });
  } else {
    c.errors.push(...vArr(`${path}.stats`, v.stats, vStatDefinition));
    checkDuplicateIds(c.errors, `${path}.stats`, 'stat', v.stats);
  }

  if (!Array.isArray(v.resources)) {
    c.errors.push({ path: `${path}.resources`, message: 'required array of ResourceDefinition' });
  } else {
    c.errors.push(...vArr(`${path}.resources`, v.resources, vResourceDefinition));
    checkDuplicateIds(c.errors, `${path}.resources`, 'resource', v.resources);
  }

  if (!Array.isArray(v.verbs)) {
    c.errors.push({ path: `${path}.verbs`, message: 'required array of VerbDefinition' });
  } else {
    c.errors.push(...vArr(`${path}.verbs`, v.verbs, vVerbDefinition));
    checkDuplicateIds(c.errors, `${path}.verbs`, 'verb', v.verbs);
  }

  if (!Array.isArray(v.formulas)) {
    c.errors.push({ path: `${path}.formulas`, message: 'required array of FormulaDeclaration' });
  } else {
    c.errors.push(...vArr(`${path}.formulas`, v.formulas, vFormulaDeclaration));
    checkDuplicateIds(c.errors, `${path}.formulas`, 'formula', v.formulas);
  }

  reqStrArr(c, v, 'defaultModules');
  reqStrArr(c, v, 'progressionModels');

  return { ok: c.errors.length === 0, errors: c.errors };
}

// --- Ability Pack cross-validator ---

/** Minimal ruleset shape for cross-validation (compatible with RulesetDefinition) */
export type AbilityPackRuleset = {
  stats: { id: string }[];
  resources: { id: string }[];
};

/** Implicit resources that every engine provides — no need to declare in ruleset */
const IMPLICIT_RESOURCES = new Set(['hp', 'stamina']);

/**
 * Cross-validates an ability pack against a ruleset.
 *
 * Runs `validateAbilityDefinition()` on each ability, then checks:
 * - Costs reference resources that exist in the ruleset (or implicit: hp, stamina)
 * - Checks reference stats that exist in the ruleset
 * - `stat-modify` effects reference valid stats
 * - `resource-modify` effects reference valid resources (or implicit)
 * - No duplicate ability IDs within the pack
 */
export function validateAbilityPack(
  abilities: unknown[],
  ruleset: AbilityPackRuleset,
  path = 'AbilityPack',
): ValidationResult & { advisories: ValidationError[] } {
  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];

  if (!Array.isArray(abilities)) {
    return { ...fail([{ path, message: 'abilities must be an array' }]), advisories: [] };
  }

  // CA-03: never trust the ruleset shape. A malformed ruleset must produce a structured
  // failure here, not a raw TypeError ("ruleset.stats.map is not a function") deeper down.
  if (!isObj(ruleset)) {
    return {
      ...fail([{ path: `${path}.ruleset`, message: `ruleset must be an object (got ${ruleset === null ? 'null' : Array.isArray(ruleset) ? 'array' : typeof ruleset})` }]),
      advisories: [],
    };
  }
  const rulesetErrors: ValidationError[] = [];
  if (!Array.isArray((ruleset as Record<string, unknown>).stats)) {
    rulesetErrors.push({ path: `${path}.ruleset.stats`, message: 'must be an array of { id }' });
  }
  if (!Array.isArray((ruleset as Record<string, unknown>).resources)) {
    rulesetErrors.push({ path: `${path}.ruleset.resources`, message: 'must be an array of { id }' });
  }
  if (rulesetErrors.length > 0) {
    return { ...fail(rulesetErrors), advisories: [] };
  }

  // Build lookup sets from ruleset (shape now guaranteed). Each entry is read defensively
  // so a non-object element does not throw.
  const statIds = new Set(
    ruleset.stats.filter((s): s is { id: string } => isObj(s) && typeof s.id === 'string').map((s) => s.id),
  );
  const resourceIds = new Set([
    ...ruleset.resources
      .filter((r): r is { id: string } => isObj(r) && typeof r.id === 'string')
      .map((r) => r.id),
    ...IMPLICIT_RESOURCES,
  ]);

  // Duplicate ID detection
  const seenIds = new Set<string>();

  // Track data for pack-level advisories (Map prevents Object.prototype key collisions; F-8313eccc)
  const statusTagCounts = new Map<string, number>();
  let totalApplyStatusAbilities = 0;
  // F-1ba7db23: keyed by the ability's REAL index (not push order). A plain
  // `number[]` filled with `.push()` inside a loop that `continue`s past
  // non-object entries desyncs from `abilities` by one slot per malformed
  // entry that precedes a given index — the high-cost-low-value advisory
  // below re-indexes the original `abilities` array, so that desync silently
  // attributed one ability's cost to a different ability (or read undefined
  // past the shortened array's end). A Map keyed by the true index can never
  // drift out of alignment.
  const abilityCostByIndex = new Map<number, number>();
  const damageAmounts: number[] = [];

  for (let i = 0; i < abilities.length; i++) {
    const ab = abilities[i];
    const abPath = `${path}[${i}]`;

    // Run structural validation first
    const structResult = validateAbilityDefinition(ab, abPath);
    errors.push(...structResult.errors);

    // Skip cross-validation if not an object
    if (!isObj(ab)) continue;

    // Duplicate ID check
    const id = ab.id;
    if (typeof id === 'string') {
      if (seenIds.has(id)) {
        errors.push({
          path: `${abPath}.id`,
          message: `duplicate ability id "${sanitizeDiagnosticText(id)}" — ability ids must be unique; rename one of the copies`,
        });
      }
      seenIds.add(id);
    }

    // Cross-validate costs → resources
    let abCost = 0;
    if (Array.isArray(ab.costs)) {
      for (let j = 0; j < (ab.costs as unknown[]).length; j++) {
        const cost = (ab.costs as unknown[])[j];
        if (isObj(cost) && typeof cost.resourceId === 'string') {
          if (!resourceIds.has(cost.resourceId)) {
            errors.push({
              path: `${abPath}.costs[${j}].resourceId`,
              message: `references unknown resource "${sanitizeDiagnosticText(cost.resourceId)}" (not in ruleset or implicit)`,
            });
          }
          if (typeof cost.amount === 'number' && Number.isFinite(cost.amount)) abCost += cost.amount;
        }
      }
    }
    abilityCostByIndex.set(i, abCost);

    // Cross-validate checks → stats
    if (Array.isArray(ab.checks)) {
      for (let j = 0; j < (ab.checks as unknown[]).length; j++) {
        const check = (ab.checks as unknown[])[j];
        if (isObj(check) && typeof check.stat === 'string') {
          if (!statIds.has(check.stat)) {
            errors.push({
              path: `${abPath}.checks[${j}].stat`,
              message: `references unknown stat "${sanitizeDiagnosticText(check.stat)}" (not in ruleset)`,
            });
          }
        }
      }
    }

    // Cross-validate effects → stats/resources + gather advisory data
    if (Array.isArray(ab.effects)) {
      for (let j = 0; j < (ab.effects as unknown[]).length; j++) {
        const effect = (ab.effects as unknown[])[j];
        if (!isObj(effect)) continue;
        const effectPath = `${abPath}.effects[${j}]`;
        const params = effect.params;
        if (!isObj(params)) continue;

        if (effect.type === 'stat-modify') {
          if (typeof params.stat === 'string' && !statIds.has(params.stat)) {
            errors.push({
              path: `${effectPath}.params.stat`,
              message: `stat-modify references unknown stat "${sanitizeDiagnosticText(params.stat)}" (not in ruleset)`,
            });
          }
        }

        if (effect.type === 'resource-modify') {
          if (typeof params.resource === 'string' && !resourceIds.has(params.resource)) {
            errors.push({
              path: `${effectPath}.params.resource`,
              message: `resource-modify references unknown resource "${sanitizeDiagnosticText(params.resource)}" (not in ruleset or implicit)`,
            });
          }
        }

        // Track apply-status tags for pack-level advisory
        if (effect.type === 'apply-status' && typeof params.statusId === 'string') {
          totalApplyStatusAbilities++;
          statusTagCounts.set(params.statusId, (statusTagCounts.get(params.statusId) ?? 0) + 1);
        }

        // Track damage (guard finite numbers so invalid NaN/Infinity never poisons pack advisories; F-fa0a3d9c)
        if (effect.type === 'damage' && typeof params.amount === 'number' && Number.isFinite(params.amount)) {
          damageAmounts.push(params.amount);
        }
      }
    }

    // Per-ability advisory: zero-cost-zero-cooldown
    const safeAbilityLabel = sanitizeDiagnosticText(typeof ab.name === 'string' ? ab.name : ab.id);
    const cooldown = typeof ab.cooldown === 'number' && Number.isFinite(ab.cooldown) ? ab.cooldown : 0;
    if (abCost === 0 && cooldown === 0) {
      advisories.push({
        path: abPath,
        message: `"${safeAbilityLabel}" has zero cost and zero cooldown — suspicious free+instant ability`,
      });
    }

    // Per-ability advisory: overbroad-cleanse
    if (Array.isArray(ab.effects)) {
      for (const effect of (ab.effects as unknown[])) {
        if (isObj(effect) && effect.type === 'remove-status-by-tag' && isObj(effect.params)) {
          const tags = typeof effect.params.tags === 'string' ? effect.params.tags : '';
          const tagList = tags.split(',').map((s: string) => s.trim()).filter((s: string) => s.length > 0);
          if (tagList.length > 3) {
            advisories.push({
              path: `${abPath}`,
              message: `"${safeAbilityLabel}" cleanse covers ${tagList.length} tags (>3) — may be overbroad`,
            });
          }
        }
      }
    }
  }

  // Pack-level advisory: excessive-duplicate-semantics
  if (totalApplyStatusAbilities > 0 && abilities.length > 1) {
    for (const [statusId, count] of statusTagCounts.entries()) {
      if (count / abilities.length > 0.5) {
        advisories.push({
          path,
          message: `>50% of pack abilities apply "${sanitizeDiagnosticText(statusId)}" — excessive duplicate semantics`,
        });
      }
    }
  }

  // Pack-level advisory: high-cost-low-value
  if (abilityCostByIndex.size > 1 && damageAmounts.length > 0) {
    const costValues = [...abilityCostByIndex.values()];
    const avgCost = costValues.reduce((a, b) => a + b, 0) / costValues.length;
    const minDamage = Math.min(...damageAmounts);
    for (let i = 0; i < abilities.length; i++) {
      const ab = abilities[i];
      if (!isObj(ab)) continue;
      const abCost = abilityCostByIndex.get(i);
      if (abCost === undefined) continue;
      if (abCost > avgCost * 0.6) {
        // Check if this ability has the lowest damage in the pack
        const abDamages: number[] = [];
        if (Array.isArray(ab.effects)) {
          for (const effect of (ab.effects as unknown[])) {
            if (
              isObj(effect) &&
              effect.type === 'damage' &&
              isObj(effect.params) &&
              typeof effect.params.amount === 'number' &&
              Number.isFinite(effect.params.amount)
            ) {
              abDamages.push(effect.params.amount);
            }
          }
        }
        if (abDamages.length > 0 && Math.max(...abDamages) === minDamage && abCost > avgCost * 1.5) {
          advisories.push({
            path: `${path}[${i}]`,
            message: `"${sanitizeDiagnosticText(typeof ab.name === 'string' ? ab.name : ab.id)}" has high cost (${abCost}) but lowest damage in pack (${minDamage})`,
          });
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, advisories };
}

// --- Convenience: format errors as readable string ---

export function formatErrors(result: ValidationResult): string {
  if (result.ok) return 'Valid';
  return result.errors.map((e) => `  ${e.path}: ${e.message}`).join('\n');
}
