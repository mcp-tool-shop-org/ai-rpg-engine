// gate.ts — the load gate (C1/P2). Four checks, hard failures, diff-style reports.
//
// C0 measured what a missing gate costs: a pack stamped `engineVersion: '2.0.0'`
// passed the 3.8.0 validators clean; a pure nonsense key produced a
// BYTE-IDENTICAL load report to `districts`; and nine of eighteen module ids the
// exporter writes into every manifest do not exist in the engine, because
// manifest validation checks that `modules` is an array of strings and never
// resolves an id (docs/c0-alignment/REPORT.md §3.1, §5).
//
// Acceptance is not comprehension. RG-C1 Lane 3 settles the posture across eight
// sources: Factorio computes mod checksums and REFUSES mismatched joins, and its
// `factorio_version` is a gate rather than a comment; Minecraft's single
// dismissible `pack_format` int failed and was replaced by a supported RANGE;
// Paradox hashes only sim-affecting files; RFC 9413 (IETF 2023) states the
// general case — Postel-style tolerance ossifies, so unknown input should fail
// loudly; npm SRI and cargo both fail loudly on unresolvable ids.
//
// Every failure here is HARD and every report is a diff: what was expected, what
// arrived, and what to do about it. A gate that warns is a gate that is ignored.

import { sha256Hex } from '@ai-rpg-engine/core';
import { checkEdgeGateSelfLocks, type ContentPack, type EdgeGateReachabilityOptions } from './refs.js';
import type { ValidationError } from './validate.js';
import { satisfiesRange, isBareVersion, parseVersion, SemVerError } from './semver-range.js';
import { sanitizeDiagnosticText } from './diagnostic.js';

/**
 * A range suggestion for a pack that declares none: from the running engine's
 * release (major.minor.patch, prerelease dropped) up to its next major. Built from
 * parseVersion so a "v" prefix or a prerelease never produces a range the engine
 * itself would fail; an unparseable version gets a generic example instead.
 */
function suggestedRange(engineVersion: string): string {
  try {
    const v = parseVersion(engineVersion);
    return `>=${v.major}.${v.minor}.${v.patch} <${v.major + 1}.0.0`;
  } catch {
    return '>=4.0.0 <5.0.0';
  }
}

// --- Engine capability contract -------------------------------------------

/**
 * Declarative runtime capability contract for `@ai-rpg-engine/content-schema`
 * (engine 4.3.0+).
 *
 * Browser-pure and free of external dependencies so downstream exporters (such
 * as `@world-forge/export-ai-rpg`) can mirror these flags statically in browser
 * code and assert exact parity in Node-side drift-guard tests.
 */
export type EngineCapabilities = {
  /** Minimum engine version guaranteeing these runtime capabilities. */
  readonly engineVersion: string;
  /** Per-edge traversal gates (`ZoneState.edgeGates` / `exits[].condition` / `connections[].condition`). */
  readonly directedEdgeGates: boolean;
  /** Movement-time enforcement of `hazardDefinitions[].passable` (`never` | `flying-only`). */
  readonly hazardPassability: boolean;
  /** Deferred runtime evaluation of `placements[].spawnCondition` via `world-spawns`. */
  readonly conditionalEntitySpawns: boolean;
  /** Deferred runtime reveal of hidden / conditional `itemPlacements[]` via `world-spawns`. */
  readonly hiddenItemSpawns: boolean;
  /** Load-gate advisory handling of `GameManifest.optionalModules` without blocking boot. */
  readonly optionalModules: boolean;
};

export const ENGINE_CAPABILITIES: EngineCapabilities = Object.freeze({
  engineVersion: '4.3.0',
  directedEdgeGates: true,
  hazardPassability: true,
  conditionalEntitySpawns: true,
  hiddenItemSpawns: true,
  optionalModules: true,
});

// --- The allowlist --------------------------------------------------------

/**
 * Every top-level key a `ContentPack` may carry. Anything else is refused.
 *
 * This list IS the contract. It is written out rather than derived from the type
 * because a type cannot be enumerated at runtime, and a gate that guesses its own
 * allowlist is the silent-pass it replaces.
 */

export const ALLOWED_PACK_KEYS = [
  'schemaVersion',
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
  'districts',
  'buildCatalog',
  'progressionTrees',
  // Declared by C3/P1 — the space vocabulary. Each arrives here in the SAME
  // COMMIT as its `ContentPack` field and its shape guard, because a key
  // declared without a guard is C0's silent pass and a guard without a
  // declaration is a refusal nobody can fix.
  'placements',
  'encounterAnchors',
  // C3/P3 — typed hazards. Same-commit rule: declared here, on the ContentPack
  // type, and shape-guarded, together.
  'hazardDefinitions',
  // F-4ed3d82e: items apply onto EntityState.inventory/equipment; itemPlacements
  // is the authored giveItem. entityAi resolves EntityBlueprint.aiProfile.
  // F-53fd73dc: optional pack-authored RulesetDefinition.
  'itemPlacements',
  'entityAi',
  'ruleset',
  // F-0987c369: optional RuleProfile registry (statMapping only), keyed the
  // way factions is keyed by EntityBlueprint.faction. Overlay packs omit
  // this — apply then keeps copy-the-string on EntityState.ruleProfileId.
  // When present, applyContentPack MERGES it onto WorldState.ruleProfiles
  // (never replaces — a host's own rule profiles must survive an overlay
  // pack, same as factions below; F-9930b9b6 — this key used to be a
  // wholesale-replace, the exact overlay-wipe failure mode the factions
  // merge exists to prevent). Not sim-affecting — do not add to
  // SIM_AFFECTING_KEYS (world-forge hasher pin, same as entityAi / meta /
  // manifest).
  'ruleProfiles',
  // F-b2d31aad: optional listing identity. Overlay packs omit both.
  // Not sim-affecting — do not add to SIM_AFFECTING_KEYS (world-forge hasher pin).
  'meta',
  'manifest',
  // F-d54f4d67 / F-749aba8e: optional faction registry
  // (id/name/reputation/disposition), keyed the way ruleProfiles is keyed by
  // ruleProfileId — also the target of districts[].controllingFaction.
  // Overlay packs omit this — apply then keeps copy-the-string on
  // EntityState.faction. When present, applyContentPack MERGES it onto
  // WorldState.factions (never replaces — a host's own factions must survive
  // an overlay pack). controllingFaction pointers are walked whenever they
  // exist, not only when this key is present. Not sim-affecting — do not add
  // to SIM_AFFECTING_KEYS (world-forge hasher pin, same as ruleProfiles /
  // entityAi / meta / manifest).
  'factions',
  // F-5e49ed45: optional non-sim-affecting exporter/authoring debug metadata.
  '_debug',
  // ── C4: KNOWN, EVALUATED, DELIBERATELY NOT CARRIED ────────────────────────
  //
  // ⚠ These 16 keys are here because the gate could not tell "a key nobody has ever
  // heard of" from "a key we examined and decided not to map", and treated both as
  // fatal. The first real forge export to meet a properly wired gate was REFUSED for
  // carrying them — so `export-ai-rpg`'s ordinary output could not boot at all, which
  // is a worse failure than the typo the check exists to catch.
  //
  // Each was evaluated with a recorded reason (C3 REPORT §8):
  //
  //   items              ANDON'd. The authoring side matches entity placement, but the
  //                      runtime has no zone-container vocabulary — there is no
  //                      `zone.items`, and `EntityState.inventory` is the only place an
  //                      item id lives. That is a new world-state shape, not a mapping.
  //   factionPresences   DO NOT MAP. Of factionId/districtIds/influence/alertLevel/
  //                      patrolRoutes, only districtIds has an engine counterpart, and it
  //                      is already carried as `districts[].controllingFaction`.
  //   pressureHotspots   DO NOT MAP, and the sharper refusal: `{zoneId, pressureType,
  //                      baseProbability}` would be a FOURTH parallel spawn system beside
  //                      encounter-spawn, the pressure system and typed hazards.
  //   connections, spawnPoints, playerTemplate, lootTables, landmarks, strata,
  //   stratumLinks, transitions, craftingStations, marketNodes, buildings, hubs,
  //   strongholds        Evaluated world-forge pack keys deliberately not carried in
  //                      runtime intake yet (route E): declaring them here lets a real
  //                      world-forge pack pass the gate while `applyContentPack` names
  //                      each present key in `dropped[]` as `evaluated-not-mapped` and
  //                      keeps unknown typos refused.
  //
  // Declaring them does NOT carry them: they have no intake channel, so
  // `applyContentPack` reports each as dropped. The honesty property is preserved — a
  // reader of the load report still sees exactly what did not arrive. What changes is
  // that a real export loads, while a genuine typo is still refused by name.
  'items',
  'factionPresences',
  'pressureHotspots',
  'connections',
  'spawnPoints',
  'playerTemplate',
  'lootTables',
  'landmarks',
  'strata',
  'stratumLinks',
  'transitions',
  'craftingStations',
  'marketNodes',
  'buildings',
  'hubs',
  'strongholds',
] as const;

/**
 * The keys whose contents can change what the simulation computes, and therefore
 * the ONLY keys the content hash covers.
 *
 * Paradox's shape: hash what affects the simulation, not the whole file, so a
 * comment or an asset path does not invalidate a pack. The exclusions are part
 * of the contract, not an implementation detail — `schemaVersion` is metadata,
 * and `buildCatalog`/`progressionTrees` are session-scoped (consumed before a
 * world exists; see `SESSION_SCOPED_KEYS` in intake.ts).
 */
export const SIM_AFFECTING_KEYS = [
  'entities',
  'zones',
  'dialogues',
  'quests',
  'abilities',
  'statuses',
  'verbs',
  'itemUseEffects',
  'districts',
  // C3/P1. Both change what the simulation computes, so both are inside the
  // hash: moving one NPC to a different zone changes who the player meets, and
  // an anchor's probability/cooldown changes what spawns. Editing either after
  // export must invalidate the pack — that is the whole job of this list.
  'placements',
  'encounterAnchors',
  // C3/P3 — a hazard changes what the simulation computes, so it is in the hash.
  'hazardDefinitions',
  // items / itemPlacements / entityAi / ruleProfiles / factions are covered by
  // SIM_AFFECTING_KEYS_V2 (`sha256-v2:...`) below so v1 `sha256:...` manifests
  // remain byte-identical with world-forge's cross-repo pin.
] as const;

/**
 * Versioned v2 sim-affecting key set (F-d5714a12). Extends v1
 * {@link SIM_AFFECTING_KEYS} with `items`, `itemPlacements`, `entityAi`,
 * `ruleProfiles`, and `factions` so post-export tampering with item catalogs,
 * granted items, AI overlays, combat stat mappings, or faction reputations
 * invalidates `sha256-v2:...` manifests.
 */
export const SIM_AFFECTING_KEYS_V2 = [
  ...SIM_AFFECTING_KEYS,
  'connections',
  'items',
  'itemPlacements',
  'entityAi',
  'ruleProfiles',
  'factions',
] as const;

// --- Report shapes --------------------------------------------------------

export type GateCheckId = 'engine-version' | 'module-ids' | 'content-hash' | 'key-allowlist' | 'reachability';

/** One check's outcome, in diff shape: expected vs actual vs what to do. */
export type GateCheckResult = {
  check: GateCheckId;
  ok: boolean;
  /** Absent when the check was not applicable (e.g. no hash recorded). */
  skipped?: string;
  expected?: string;
  actual?: string;
  message?: string;
  hint?: string;
};

export type GateResult = {
  ok: boolean;
  checks: GateCheckResult[];
  errors: ValidationError[];
  advisories: ValidationError[];
  /** A human-readable diff report. Empty string when everything passed. */
  report: string;
};

/**
 * What the gate needs to know about the engine it is admitting a pack into.
 *
 * Two fields are optional ON PURPOSE, and their absence is REPORTED rather than
 * treated as a pass. `ai-rpg-engine validate <pack.json>` has no booted engine
 * and, because the forge writes `content-pack.json` and `manifest.json` as
 * separate files, usually no manifest either — so it can genuinely only run the
 * key allowlist. A gate that silently "passes" the three checks it never ran is
 * the failure mode this whole cycle exists to remove.
 */
export type GateContext = {
  /** The running engine's version, e.g. the `version` from package.json. */
  engineVersion: string;
  /**
   * The module ids actually REGISTERED in the booted engine —
   * `engine.moduleManager.getModules().map(m => m.id)`.
   *
   * Resolution happens against reality, not against a static catalog. C0's
   * phantom nine exist precisely because `DEFAULT_MODULES` was a hand-maintained
   * list with a comment asking a human to keep it in sync. A list cannot drift
   * if there is no list; and this also accepts a pack that ships its OWN module
   * (starter-merchant's `contract-core`), which a static engine catalog would
   * wrongly refuse.
   *
   * Omit when no engine is booted — the module check then reports itself
   * unverified instead of passing or failing on nothing.
   */
  registeredModuleIds?: readonly string[];
  /** The manifest the pack claims. Omit when the caller has no manifest to check. */
  manifest?: {
    engineVersion?: unknown;
    modules?: unknown;
    optionalModules?: unknown;
    contentHash?: unknown;
  };
  /**
   * Optional zone reachability & edge-gate self-lock check (F-d45a9c2a).
   * Omitted by default so existing four-check gate callers stay unchanged;
   * pass `{ closedAuthority: true }` to refuse provably closed self-locks.
   */
  reachability?: EdgeGateReachabilityOptions;
};

// --- Canonical hashing ----------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function describeGateValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

const CONTENT_HASH_RE = /^sha256(-v2)?:[a-f0-9]{64}$/;

/** Closest allowlisted top-level ContentPack key by Levenshtein distance (F-d093d84b). */
function suggestPackKey(unknown: string): string | undefined {
  const lower = unknown.toLowerCase();
  let best: string | undefined;
  let bestScore = Infinity;
  for (const candidate of ALLOWED_PACK_KEYS) {
    const d = editDistance(lower, candidate.toLowerCase());
    if (d < bestScore) {
      bestScore = d;
      best = candidate;
    }
  }
  const threshold = Math.max(2, Math.ceil(unknown.length / 3));
  return bestScore <= threshold ? best : undefined;
}

/**
 * Deterministic JSON: object keys sorted at every depth, array order preserved.
 *
 * Array order is content, not formatting — reordering zones can change which
 * zone a fallback picks — so it is inside the hash on purpose.
 * Throws on circular references (F-50cbc1e4) while still allowing shared DAG
 * references.
 */
export function canonicalize(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (seen.has(value)) {
    throw new Error('canonicalize: circular reference detected');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalize(item, seen)).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    // ⚠ `undefined`-valued keys are SKIPPED, matching JSON.stringify. Without this
    // the hash is useless for the only job it has: an in-memory `{ label:
    // undefined }` hashed as `{"label":null}`, while the same object written to
    // disk and read back hashed as `{}` — so the exporter's hash could never match
    // the loader's. Found by the cross-repo equivalence test, which is the reason
    // that test exists.
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function hashSubset(pack: ContentPack, keys: readonly string[], prefix: string): string {
  const raw = pack as unknown as Record<string, unknown>;
  const subset: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) subset[key] = raw[key];
  }
  return `${prefix}:${sha256Hex(canonicalize(subset))}`;
}

/**
 * SHA-256 over the pack's v1 sim-affecting subset (`sha256:<hex>`). Absent keys
 * are omitted (not hashed as `undefined`), so adding an empty `quests: []` does
 * change the hash — an empty declaration is a claim, and the gate treats it as one.
 */
export function computeContentHash(pack: ContentPack): string {
  return hashSubset(pack, SIM_AFFECTING_KEYS, 'sha256');
}

/**
 * SHA-256 over the pack's v2 sim-affecting subset (`sha256-v2:<hex>`), covering
 * {@link SIM_AFFECTING_KEYS_V2} (includes `items`, `itemPlacements`, `entityAi`,
 * `ruleProfiles`, and `factions`; F-d5714a12).
 */
export function computeContentHashV2(pack: ContentPack): string {
  return hashSubset(pack, SIM_AFFECTING_KEYS_V2, 'sha256-v2');
}

// --- Suggestion (a courtesy, never a fallback) ----------------------------

/**
 * Closest registered id to an unknown one, by shared stem then edit distance.
 *
 * ⚠ STATED CEILING, because the alternative is a hardcoded alias table that
 * would rot: this recovers `rumor-core → rumor-propagation` (shared `rumor`
 * stem) and does NOT recover `movement-core → traversal-core` or
 * `npc-ai-core → cognition-core`, which share no surface at all. Those two are
 * fixed at the source in world-forge rather than guessed at here. A suggestion
 * is a courtesy; the refusal is the contract.
 */
export function suggestModuleId(unknown: string, candidates: readonly string[]): string | undefined {
  if (candidates.length === 0) return undefined;
  const stem = unknown.split('-')[0];
  const stemMatches = candidates.filter((c) => c.split('-')[0] === stem);
  const pool = stemMatches.length > 0 ? stemMatches : candidates;

  let best: string | undefined;
  let bestScore = Infinity;
  for (const c of pool) {
    const d = editDistance(unknown, c);
    if (d < bestScore) {
      bestScore = d;
      best = c;
    }
  }
  // A suggestion only helps if it is actually close. Past a third of the length
  // it is noise, and noise in an error message is worse than silence.
  if (stemMatches.length === 0 && bestScore > Math.ceil(unknown.length / 3)) return undefined;
  return best;
}

/** Iterative Levenshtein over two rows — O(n·m) time, O(m) space, no recursion. */
function editDistance(a: string, b: string): number {
  const m = b.length;
  let prev = Array.from({ length: m + 1 }, (_, i) => i);
  let curr = new Array<number>(m + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[m];
}

// --- The four checks ------------------------------------------------------

function checkKeyAllowlist(pack: ContentPack): GateCheckResult {
  if (!isPlainObject(pack)) {
    return {
      check: 'key-allowlist',
      ok: false,
      expected: 'a plain ContentPack object',
      actual: pack === null ? 'null' : Array.isArray(pack) ? 'array' : typeof pack,
      message: 'Content pack must be a plain object.',
      hint: 'Pass a ContentPack object such as { zones: [...], entities: [...] }.',
    };
  }
  const raw = pack as unknown as Record<string, unknown>;
  const rawUnknown = Object.keys(raw).filter(
    (k) => !(ALLOWED_PACK_KEYS as readonly string[]).includes(k),
  );
  if (rawUnknown.length === 0) return { check: 'key-allowlist', ok: true };
  const formattedUnknown = rawUnknown.map((k) => {
    const safeKey = sanitizeDiagnosticText(k);
    const suggestion = suggestPackKey(k);
    return suggestion ? `${safeKey} (did you mean "${suggestion}"?)` : safeKey;
  });
  return {
    check: 'key-allowlist',
    ok: false,
    expected: `only these top-level keys: ${ALLOWED_PACK_KEYS.join(', ')}`,
    actual: `unknown key${rawUnknown.length > 1 ? 's' : ''}: ${formattedUnknown.join(', ')}`,
    message: `Content pack carries ${rawUnknown.length} key${rawUnknown.length > 1 ? 's' : ''} the engine does not declare.`,
    hint:
      'Remove the key, fix the typo, or add it to the engine\'s ContentPack type AND to ALLOWED_PACK_KEYS. ' +
      'Silently preserving unknown keys is what made a typo indistinguishable from real content (C0 REPORT §3.1).',
  };
}

function checkEngineVersion(ctx: GateContext): GateCheckResult {
  if (!isPlainObject(ctx)) {
    return {
      check: 'engine-version',
      ok: false,
      expected: 'a plain GateContext object',
      actual: describeGateValue(ctx),
      message: 'GateContext must be a plain object.',
      hint: 'Pass { engineVersion: "4.1.1", manifest?, registeredModuleIds? }.',
    };
  }
  if (ctx.manifest === undefined) {
    return { check: 'engine-version', ok: true, skipped: 'no manifest supplied to check against' };
  }
  if (!isPlainObject(ctx.manifest)) {
    return {
      check: 'engine-version',
      ok: false,
      expected: 'a plain manifest object (or undefined)',
      actual: describeGateValue(ctx.manifest),
      message: 'ctx.manifest must be a plain object when provided.',
      hint: 'Pass a manifest object such as { engineVersion: ">=4.0.0 <5.0.0", modules: [] }, or omit manifest.',
    };
  }
  const claimed = ctx.manifest.engineVersion;
  if (claimed === undefined) {
    return {
      check: 'engine-version',
      ok: false,
      expected: `a semver range satisfied by ${ctx.engineVersion}`,
      actual: 'no engineVersion in the manifest',
      message: 'Content pack does not declare which engine versions it supports.',
      hint: `Set manifest.engineVersion to a range, e.g. "${suggestedRange(ctx.engineVersion)}".`,
    };
  }
  if (typeof claimed !== 'string') {
    return {
      check: 'engine-version',
      ok: false,
      expected: 'a semver range string',
      actual: `${typeof claimed}`,
      message: 'manifest.engineVersion must be a string.',
      hint: 'Write a range like ">=4.0.0 <5.0.0".',
    };
  }

  const safeClaimed = sanitizeDiagnosticText(claimed);
  try {
    if (satisfiesRange(ctx.engineVersion, claimed)) return { check: 'engine-version', ok: true };
    return {
      check: 'engine-version',
      ok: false,
      expected: `a range satisfied by engine ${ctx.engineVersion}`,
      actual: `engineVersion: "${safeClaimed}"`,
      message: `This pack targets "${safeClaimed}"; the running engine is ${ctx.engineVersion}.`,
      hint:
        `Re-export the pack against ${ctx.engineVersion}, or widen the range if it is genuinely compatible. ` +
        'A version claim nothing checks is how eight minor releases of drift went unnoticed (C0 REPORT §5).',
    };
  } catch (err) {
    const e = err as SemVerError;
    return {
      check: 'engine-version',
      ok: false,
      expected: 'a parseable semver range',
      actual: `engineVersion: "${safeClaimed}"`,
      message: sanitizeDiagnosticText(e.message, 512),
      hint: e.hint,
    };
  }
}

function checkModuleIds(ctx: GateContext, advisories: ValidationError[]): GateCheckResult {
  if (!isPlainObject(ctx)) {
    return {
      check: 'module-ids',
      ok: false,
      expected: 'a plain GateContext object',
      actual: describeGateValue(ctx),
      message: 'GateContext must be a plain object.',
      hint: 'Pass { engineVersion: "4.1.1", manifest?, registeredModuleIds? }.',
    };
  }
  if (ctx.manifest === undefined) {
    return { check: 'module-ids', ok: true, skipped: 'no manifest supplied to check against' };
  }
  if (!isPlainObject(ctx.manifest)) {
    return {
      check: 'module-ids',
      ok: false,
      expected: 'a plain manifest object (or undefined)',
      actual: describeGateValue(ctx.manifest),
      message: 'ctx.manifest must be a plain object when provided.',
      hint: 'Pass a manifest object such as { engineVersion: ">=4.0.0 <5.0.0", modules: [] }, or omit manifest.',
    };
  }
  if (ctx.registeredModuleIds === undefined) {
    // The check resolves against a BOOTED engine's ModuleManager. Without one
    // there is nothing to resolve against, and saying so beats inventing a
    // static catalog that would drift exactly the way DEFAULT_MODULES did.
    return { check: 'module-ids', ok: true, skipped: 'requires a booted engine to resolve ids against' };
  }
  const modules = ctx.manifest.modules;
  const optionalModules = ctx.manifest.optionalModules;
  if (modules === undefined && optionalModules === undefined) {
    return { check: 'module-ids', ok: true, skipped: 'manifest declares no modules' };
  }

  const registered: readonly string[] = ctx.registeredModuleIds;
  const requiredSet = new Set<string>();
  const unresolved: string[] = [];

  if (modules !== undefined) {
    if (!Array.isArray(modules)) {
      return {
        check: 'module-ids',
        ok: false,
        expected: 'an array of module id strings',
        actual: typeof modules,
        message: 'manifest.modules must be an array.',
        hint: 'Set manifest.modules to the ids this pack activates (an empty array is valid).',
      };
    }

    for (const id of modules) {
      if (typeof id !== 'string') {
        return {
          check: 'module-ids',
          ok: false,
          expected: 'only strings in manifest.modules',
          actual: `found ${typeof id}`,
          message: 'manifest.modules must contain only module id strings.',
          hint: 'Each entry is an id like "combat-core".',
        };
      }
      requiredSet.add(id);
      if (!registered.includes(id)) unresolved.push(id);
    }
  }

  if (optionalModules !== undefined) {
    if (!Array.isArray(optionalModules)) {
      return {
        check: 'module-ids',
        ok: false,
        expected: 'an array of optional module id strings',
        actual: typeof optionalModules,
        message: 'manifest.optionalModules must be an array when provided.',
        hint: 'Set manifest.optionalModules to an array of optional module ids (e.g. ["equipment-core"]), or omit it.',
      };
    }
    const seenOptional = new Set<string>();
    for (const id of optionalModules) {
      if (typeof id !== 'string') {
        return {
          check: 'module-ids',
          ok: false,
          expected: 'only strings in manifest.optionalModules',
          actual: `found ${typeof id}`,
          message: 'manifest.optionalModules must contain only module id strings.',
          hint: 'Each entry is an optional module id like "equipment-core".',
        };
      }
      if (seenOptional.has(id) || requiredSet.has(id) || registered.includes(id)) continue;
      seenOptional.add(id);
      const s = suggestModuleId(id, registered);
      const safeId = sanitizeDiagnosticText(id);
      advisories.push({
        path: 'gate.module-ids',
        code: 'OPTIONAL_MODULE_UNREGISTERED',
        message:
          `optional module "${safeId}" is not registered in this engine — continuing without it.` +
          (s ? ` (did you mean "${s}"?)` : '') +
          ' Register it via bootContentPack({ moduleRegistry }) or createGame() to enable its features.',
      });
    }
  }

  if (unresolved.length === 0) return { check: 'module-ids', ok: true };

  const lines = unresolved.map((id) => {
    const s = suggestModuleId(id, registered);
    const safeId = sanitizeDiagnosticText(id);
    return s ? `${safeId}  — did you mean "${s}"?` : safeId;
  });
  return {
    check: 'module-ids',
    ok: false,
    expected: `module ids registered in this engine: ${[...registered].sort().join(', ')}`,
    actual: `${unresolved.length} unresolved:\n${lines.join('\n')}`,
    message: `manifest.modules names ${unresolved.length} module id${unresolved.length > 1 ? 's' : ''} this engine did not register.`,
    hint:
      'Fix the manifest, or register the module in the pack\'s createGame. Manifest validation used to check only ' +
      'that modules was an array of strings, which is how nine phantom ids rode along in every export (C0 REPORT §5).',
  };
}

function checkContentHash(pack: ContentPack, ctx: GateContext): GateCheckResult {
  if (!isPlainObject(ctx)) {
    return {
      check: 'content-hash',
      ok: false,
      expected: 'a plain GateContext object',
      actual: describeGateValue(ctx),
      message: 'GateContext must be a plain object.',
      hint: 'Pass { engineVersion: "4.1.1", manifest?, registeredModuleIds? }.',
    };
  }
  if (ctx.manifest === undefined) {
    return { check: 'content-hash', ok: true, skipped: 'no manifest supplied to check against' };
  }
  if (!isPlainObject(ctx.manifest)) {
    return {
      check: 'content-hash',
      ok: false,
      expected: 'a plain manifest object (or undefined)',
      actual: describeGateValue(ctx.manifest),
      message: 'ctx.manifest must be a plain object when provided.',
      hint: 'Pass a manifest object such as { engineVersion: ">=4.0.0 <5.0.0", contentHash: "sha256:..." }, or omit manifest.',
    };
  }
  const claimed = ctx.manifest.contentHash;
  if (claimed === undefined) {
    // Not a failure: packs predating the hash are legitimate. It IS reported, so
    // "no hash" never reads as "hash verified".
    return { check: 'content-hash', ok: true, skipped: 'manifest records no contentHash' };
  }
  if (typeof claimed !== 'string') {
    return {
      check: 'content-hash',
      ok: false,
      expected: 'a "sha256:..." or "sha256-v2:..." string',
      actual: typeof claimed,
      message: 'manifest.contentHash must be a string.',
      hint: 'Let the exporter compute it; do not hand-write this field.',
    };
  }
  const safeClaimed = sanitizeDiagnosticText(claimed, 128);
  if (!CONTENT_HASH_RE.test(claimed)) {
    return {
      check: 'content-hash',
      ok: false,
      expected: 'a "sha256:<64-char lowercase hex>" or "sha256-v2:<64-char lowercase hex>" string',
      actual: `malformed contentHash: "${safeClaimed}"`,
      message: 'manifest.contentHash has an invalid format — expected prefix "sha256:" or "sha256-v2:" followed by 64 lowercase hex characters.',
      hint: 'Let computeContentHash() / computeContentHashV2() (or the exporter) compute this field; accepted prefixes are "sha256:" and "sha256-v2:".',
    };
  }
  if (!isPlainObject(pack)) {
    return {
      check: 'content-hash',
      ok: false,
      expected: safeClaimed,
      actual: pack === null ? 'null' : Array.isArray(pack) ? 'array' : typeof pack,
      message: 'Content hash cannot be computed — content pack is not a plain object.',
      hint: 'Pass a plain ContentPack object.',
    };
  }
  const isV2 = claimed.startsWith('sha256-v2:');
  let actual: string;
  try {
    actual = isV2 ? computeContentHashV2(pack) : computeContentHash(pack);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      check: 'content-hash',
      ok: false,
      expected: safeClaimed,
      actual: `hash error: ${sanitizeDiagnosticText(reason)}`,
      message: 'Content hash could not be computed.',
      hint: 'Ensure the content pack is a finite, acyclic JSON-compatible object.',
    };
  }
  if (actual === claimed) return { check: 'content-hash', ok: true };
  const coveredKeys = isV2 ? SIM_AFFECTING_KEYS_V2 : SIM_AFFECTING_KEYS;
  return {
    check: 'content-hash',
    ok: false,
    expected: safeClaimed,
    actual,
    message: 'Content hash mismatch — the pack does not match the hash its manifest records.',
    hint:
      `The hash covers ${coveredKeys.join(', ')}. Either the content was edited after export, or the ` +
      'manifest is stale. Re-export rather than updating the hash by hand.',
  };
}

// --- The gate -------------------------------------------------------------

/**
 * Run all four checks and produce a diff-style report.
 *
 * Every check runs even after one fails: an author fixing a version range should
 * find out about the phantom module id in the same pass, not on the next one.
 */
export function runLoadGate(pack: ContentPack, ctx: GateContext): GateResult {
  const moduleAdvisories: ValidationError[] = [];
  const checks: GateCheckResult[] = [
    checkEngineVersion(ctx),
    checkModuleIds(ctx, moduleAdvisories),
    checkContentHash(pack, ctx),
    checkKeyAllowlist(pack),
  ];

  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];

  for (const c of checks) {
    if (!c.ok) {
      errors.push({ path: `gate.${c.check}`, message: `${c.message ?? 'check failed'} ${c.hint ?? ''}`.trim() });
    } else if (c.skipped) {
      advisories.push({ path: `gate.${c.check}`, message: `not verified — ${c.skipped}.` });
    }
  }
  advisories.push(...moduleAdvisories);

  // A bare version is accepted as an exact-match range and CALLED OUT. C0's skew
  // hid behind exactly this: `engineVersion: '2.0.0'` that nothing read.
  const claimedVersion = isPlainObject(ctx) && isPlainObject(ctx.manifest) ? ctx.manifest.engineVersion : undefined;
  if (typeof claimedVersion === 'string' && isBareVersion(claimedVersion)) {
    advisories.push({
      path: 'gate.engine-version',
      message:
        `engineVersion "${sanitizeDiagnosticText(claimedVersion)}" is a bare version, treated as an exact match. ` +
        'Prefer an explicit range (">=4.0.0 <5.0.0") so compatibility is a claim the gate can check.',
    });
  }

  const ok = checks.every((c) => c.ok);
  if (isPlainObject(ctx) && ctx.reachability !== undefined) {
    const reach = checkEdgeGateSelfLocks(pack, ctx.reachability);
    advisories.push(...reach.advisories);
    if (!reach.ok) {
      checks.push({
        check: 'reachability',
        ok: false,
        expected: 'no provably closed edge-gate self-locks',
        actual: reach.errors.map((e) => e.message).join('\n'),
        message: `Content pack has ${reach.errors.length} provably closed edge-gate self-lock${reach.errors.length === 1 ? '' : 's'}.`,
        hint: 'Provide an alternate path, place the key before the gate, or supply initialItems/startingInventory.',
      });
      errors.push(...reach.errors);
      return { ok: false, checks, errors, advisories, report: formatGateReport(checks) };
    }
    checks.push({ check: 'reachability', ok: true });
  }
  return { ok, checks, errors, advisories, report: ok ? '' : formatGateReport(checks) };
}

/** The diff-style report. Failures first, each as expected / actual / fix. */
export function formatGateReport(checks: readonly GateCheckResult[]): string {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) return '';

  const lines: string[] = [
    `Content pack REFUSED — ${failed.length} of ${checks.length} load-gate checks failed.`,
    '',
  ];
  const indentMultiline = (value: string): string => value.replace(/\n/g, '\n            ');
  for (const c of failed) {
    lines.push(`✗ ${c.check}`);
    if (c.message) lines.push(`  ${c.message}`);
    if (c.expected !== undefined) lines.push(`  expected: ${indentMultiline(c.expected)}`);
    if (c.actual !== undefined) lines.push(`  actual:   ${indentMultiline(c.actual)}`);
    if (c.hint) lines.push(`  fix:      ${indentMultiline(c.hint)}`);
    lines.push('');
  }
  // Verified and unverified are listed SEPARATELY. Printing "✓ passed:
  // engine-version (not verified)" puts a tick next to a check that never ran,
  // which is the same class of claim as losslessPercent: 100 computed from zero
  // observations (C0 REPORT §1). A check that did not run has no verdict.
  const passed = checks.filter((c) => c.ok && !c.skipped);
  const unverified = checks.filter((c) => c.ok && c.skipped);
  if (passed.length > 0) lines.push(`✓ passed: ${passed.map((c) => c.check).join(', ')}`);
  for (const c of unverified) lines.push(`⚠ NOT VERIFIED — ${c.check}: ${c.skipped}`);
  return lines.join('\n');
}
