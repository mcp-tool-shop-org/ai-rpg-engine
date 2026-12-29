// intake.ts — the content → runtime seam (C1/P1).
//
// C0 measured the gap this file closes: a loaded ContentPack reached a report
// and stopped. `ai-rpg-engine validate` printed a summary and exited; nothing
// routed a pack into a WorldStore; `loadExternalPack` refused a content JSON
// with "must export createGame(seed?) returning an Engine"; and ZoneState
// required a `roomId` that ZoneDefinition has no field for, so no exported pack
// could produce a storable zone even in principle
// (docs/c0-alignment/REPORT.md §3.3, proven four ways).
//
// The boot contract this implements is decided, on evidence, in
// docs/contract-v1/CONTRACT.md §2: a pack stays a FUNCTION. `createGame` remains
// the host for modules, rulesets, closures and event wiring; this seam routes
// declarative content INTO the world that code has already built. It never
// constructs an engine, never registers a module, and never runs pack code.
//
// The one discipline that matters most here is inherited from the audit's
// headline failure: data was not merely lost, it was lost SILENTLY while an
// instrument reported `losslessPercent: 100` on an export that dropped 194
// fields. So every field this converter does not carry is NAMED in the result.
// A silent drop is the bug; a reported drop is a contract.
//
// Layering note (DECOMPOSE_BY_SECRETS): this package sits below
// @ai-rpg-engine/modules, so the seam cannot import district-core,
// progression-core or character-creation to route their channels. It therefore
// owns the two core-only channels (zones, entities) directly and takes the
// module-owned ones as INJECTED handlers — the same structural-typing shape
// `buildNarrationPlan` already uses for its cue vocabulary. What changes with a
// module's state shape lives with that module; the stable wire mechanism lives
// here.

import {
  sanitizeDiagnosticMessage,
  StateDigestError,
  validateJsonState,
  type AIState,
  type Engine,
  type EntityState,
  type ResistanceLevel,
  type ScalarValue,
  type ZoneEntryGate,
  type ZoneState,
} from '@ai-rpg-engine/core';
import type {
  AuthoredFactionMembership,
  ConnectionRecord,
  ContentPack,
  EntityAiState,
  EntityPlacementRecord,
  ItemPlacementRecord,
  PackFactionRecord,
  PackRuleProfile,
} from './refs.js';
import type { ConditionSpec, EntityBlueprint, ZoneDefinition } from './schemas.js';
import type { ValidationError } from './validate.js';
import {
  validateConnectionRecord,
  validateEntityBlueprint,
  validateZoneDefinition,
  validateEntityPlacementRecord,
  validateItemPlacementRecord,
} from './validate.js';
import { runLoadGate, type GateContext, type GateResult } from './gate.js';
import { MAX_DIAGNOSTIC_ID_LENGTH, sanitizeDiagnosticText } from './diagnostic.js';

export { MAX_DIAGNOSTIC_ID_LENGTH, sanitizeDiagnosticText };

/** Plain-object test, used by the passes below to degrade rather than throw. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwnKey(obj: unknown, key: string): boolean {
  return isRecord(obj) && Object.hasOwn(obj, key);
}

// --- Result shapes --------------------------------------------------------

/**
 * One field the converter did not carry into runtime state, named at its source
 * path with the reason.
 *
 * `reason` is a closed vocabulary rather than free text so a consumer can react
 * to a class of drop without string-matching:
 *
 * - `no-runtime-field` — the target state type has no counterpart. The field is
 *   authorable and simply has nowhere to land.
 * - `needs-module-vocabulary` — a runtime counterpart exists but constructing it
 *   requires a module's own vocabulary (a status id resolved against a
 *   registry, an AI intent profile that is a pack closure). C3's work.
 * - `inert-without-pack-code` — carried faithfully, and provably does nothing
 *   unless pack code gives it meaning. See {@link ZONE_HAZARD_NOTE}.
 * - `session-scoped` — real, consumable content that is read at pack-construction
 *   or session-setup time, BEFORE a world exists. Writing it into a booted world
 *   would do nothing. See {@link extractSessionContent}.
 * - `evaluated-not-mapped` — examined, with a recorded rationale, and deliberately
 *   NOT carried. Distinct from the three above because it is a DECISION rather than
 *   a gap: mapping it would add fields with no consumer, or stand a second system
 *   beside one that already exists. See {@link EVALUATED_NOT_MAPPED_KEYS}.
 */
export type DropReason =
  | 'no-runtime-field'
  | 'needs-module-vocabulary'
  | 'inert-without-pack-code'
  | 'session-scoped'
  | 'evaluated-not-mapped';

export type DroppedField = {
  /** Source path, e.g. `entities[2](guard).aiProfile`. */
  path: string;
  reason: DropReason;
  /** Why, in one sentence a content author can act on. */
  detail: string;
};

/** What one injected channel did with its slice of the pack. */
export type ChannelReport = {
  /** How many records the channel ingested. */
  applied: number;
  errors?: ValidationError[];
  dropped?: DroppedField[];
};

/**
 * A pack key routed into a booted engine by a consumer that CAN depend on the
 * owning module. See `createStandardChannels` in @ai-rpg-engine/modules.
 */
export type IntakeChannel = {
  /** The top-level pack key this channel consumes. */
  key: string;
  /** Optional pre-mutation validation hook (F-72ad1409). */
  validate?(engine: Engine, data: unknown): ValidationError[];
  apply(engine: Engine, data: unknown): ChannelReport;
  /** Optional transactional rollback hook invoked on atomic rollback (F-72ad1409). */
  rollback?(engine: Engine): void;
};

/**
 * Named combat brain. Structural subset of modules' IntentProfile — content-schema
 * sits below @ai-rpg-engine/modules, so only `id` is required here. A real
 * IntentProfile is assignable. Closures stay with the cognition module; this
 * seam only needs the name to write EntityState.ai.profileId.
 */
export type IntentProfileRef = {
  id: string;
};

/** Policy when an entity blueprint's `aiProfile` does not resolve against known profiles. */
export type UnresolvedAiProfilePolicy = 'fail' | 'warn';

/** Structured warning emitted when `unresolvedAiProfile` is `'warn'` and an entity's `aiProfile` cannot resolve. */
export type UnresolvedAiProfileWarning = {
  code: 'UNRESOLVED_AI_PROFILE';
  path: string;
  entityId: string;
  profileId: string;
  message: string;
};

/** How applyContentPack turns an authored aiProfile name into EntityState.ai. */
export type AiProfileLookup = {
  profiles?: readonly IntentProfileRef[] | Record<string, EntityAiState>;
  entityAi?: Record<string, EntityAiState>;
  registeredProfiles?: readonly IntentProfileRef[];
};

export type ApplyContentPackOptions = {
  /**
   * Handlers for module-owned pack keys (`districts`, `buildCatalog`,
   * `progressionTrees`). A key present in the pack with no handler is REPORTED
   * as dropped, never silently skipped.
   */
  channels?: IntakeChannel[];
  /**
   * Skip re-validating elements this seam is about to convert. Only set this
   * when the pack came straight out of `loadContentFromFile` (which already
   * validated it) — it is a duplicate-work switch, not a strictness switch.
   */
  prevalidated?: boolean;
  /**
   * Run the four-check load gate before applying anything (C1/P2). When the gate
   * refuses, NOTHING is applied and the result carries the diff report.
   *
   * Opt-in by argument rather than always-on, because this is the boundary where
   * strictness belongs: `loadContent` keeps its permissive structural validation
   * for callers that only want to check a file, and a pack claiming it can be
   * loaded INTO A WORLD is held to the version/module/hash/key contract. That
   * boundary did not exist before this cycle.
   */
  gate?: GateContext;
  /**
   * Named intent profiles (IntentProfile[] or id→AIState). When an entity's
   * `aiProfile` matches, {@link EntityState.ai} is written instead of dropped.
   * By default, unresolved names emit a structured warning; pass
   * `unresolvedAiProfile: 'fail'` to refuse the pack instead.
   */
  profiles?: readonly IntentProfileRef[] | Record<string, EntityAiState>;
  /**
   * Registered intent profiles used to validate `pack.entityAi` and map-form
   * `profiles` entries when `profiles` is a map or omitted. Defaults to the
   * engine's registered cognition profiles when present.
   */
  registeredProfiles?: readonly IntentProfileRef[];
  /**
   * Policy when an entity's `aiProfile` does not resolve against `profiles` or
   * `pack.entityAi`. Defaults to `'warn'`, which drops the profile and emits a
   * structured warning; `'fail'` refuses the pack before any mutation.
   */
  unresolvedAiProfile?: UnresolvedAiProfilePolicy;
  /**
   * Transactional rollback mode (F-72ad1409). Defaults to `true`: if any
   * validation error, unresolved item/placement error, channel error, or digest
   * failure occurs, WorldState and any channel with a `rollback()` hook are
   * restored cleanly so partial state never leaks into the booted world.
   * Pass `atomic: false` to opt into lenient partial application.
   */
  atomic?: boolean;
  /**
   * Top-level pack keys already consumed by the caller (e.g. via
   * `extractSessionContent()`) so `applyContentPack` suppresses false-positive
   * `dropped[]` notices for those keys (F-73ec5bad).
   */
  consumedKeys?: ReadonlySet<string> | readonly string[];
  /**
   * Convenience flag indicating the caller already ran `extractSessionContent()`
   * and wired `SESSION_SCOPED_KEYS` (F-73ec5bad). Suppresses false-positive
   * `dropped[]` entries for `SESSION_SCOPED_KEYS`.
   */
  sessionKeysHandled?: boolean;
};

export type ApplyContentPackResult = {
  /** False if anything was refused. Dropped fields do NOT flip this unless `unresolvedAiProfile` is `'fail'`. */
  ok: boolean;
  /** Present when `options.gate` was supplied. Carries the diff report. */
  gate?: GateResult;
  /** Records ingested, per channel key. */
  applied: Record<string, number>;
  /** Every field the converter did not carry, named. */
  dropped: DroppedField[];
  errors: ValidationError[];
  /** Structured warnings emitted during intake (e.g. unresolved `aiProfile` in `'warn'` mode). */
  warnings: UnresolvedAiProfileWarning[];
  /** Non-fatal observations (unhandled channels, inert-by-construction data). */
  advisories: ValidationError[];
  /**
   * Sorted list of present pack keys acknowledged as already handled by the host
   * via `options.consumedKeys` / `options.sessionKeysHandled` (F-a8f6b8b9).
   * Omitted when empty so legacy results stay unchanged.
   */
  consumedByHost?: string[];
};

// --- Deferred world-spawns ledger types (v4.2.0 §2.2 / F-1c540a80) --------

export type PendingEntitySpawnRecord = {
  id: string;
  entityId: string;
  zoneId: string;
  spawnCondition: { type: string; params?: Record<string, string | number | boolean> };
  spawned: boolean;
};

export type PendingItemSpawnRecord = {
  id: string;
  itemId: string;
  zoneId?: string;
  containerId?: string;
  entityId?: string;
  quantity: number;
  slot?: string;
  hidden?: boolean;
  spawnCondition?: { type: string; params?: Record<string, string | number | boolean> };
  revealed: boolean;
};

export type WorldSpawnsModuleState = {
  pendingEntities: PendingEntitySpawnRecord[];
  pendingItems: PendingItemSpawnRecord[];
};

/**
 * Canonical deduplication key for a deferred `PendingEntitySpawnRecord`.
 * Shared across `applyContentPack` (`intake.ts`), `registerConditionalSpawns`
 * (`world-spawns.ts`), and `bootContentPack` (`host.ts`) so conditional entity
 * placements are never staged twice.
 */
export function pendingEntitySpawnKey(
  rec: Pick<PendingEntitySpawnRecord, 'entityId' | 'zoneId'>,
): string {
  return `${rec.entityId}@${rec.zoneId}`;
}

/**
 * Canonical deduplication key for a deferred `PendingItemSpawnRecord`.
 * Unifies `(itemId, entityId, zoneId, containerId)` across `applyContentPack`
 * (`intake.ts`), `registerConditionalSpawns` (`world-spawns.ts`), and
 * `bootContentPack` (`host.ts`) so revealed hidden/conditional items never
 * enter inventory twice.
 */
export function pendingItemSpawnKey(
  rec: Pick<PendingItemSpawnRecord, 'itemId' | 'entityId' | 'zoneId' | 'containerId'>,
): string {
  return `${rec.itemId}@${rec.entityId ?? ''}:${rec.zoneId ?? ''}:${rec.containerId ?? ''}`;
}

/** Local structural view of ZoneState with optional directed edgeGates (v4.2.0 §1.1 / §2.1). */
type ZoneStateWithEdgeGates = ZoneState & {
  edgeGates?: Record<string, ZoneEntryGate>;
};

function cloneConditionSpec(
  cond: ConditionSpec | { type: string; params?: Record<string, ScalarValue> },
): { type: string; params?: Record<string, ScalarValue> } {
  if (isRecord(cond.params)) {
    const params: Record<string, ScalarValue> = {};
    for (const [k, v] of Object.entries(cond.params)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        params[k] = v;
      }
    }
    return { type: cond.type, params };
  }
  return { type: cond.type };
}

/**
 * Structural equality for compiled edge-gate conditions (`type` + scalar `params`).
 * Treats omitted `params` and empty `{}` `params` as equal so parameterless
 * conditions (`always`, `never`, etc.) never duplicate across dual exit + connection
 * exports.
 */
function conditionsEqual(
  a: { type: string; params?: Record<string, ScalarValue> },
  b: { type: string; params?: Record<string, ScalarValue> },
): boolean {
  if (a.type !== b.type) return false;
  const aParams = isRecord(a.params) ? a.params : undefined;
  const bParams = isRecord(b.params) ? b.params : undefined;
  const aKeys = aParams
    ? Object.keys(aParams).filter((k) => !DANGEROUS_KEYS.has(k) && aParams[k] !== undefined)
    : [];
  const bKeys = bParams
    ? Object.keys(bParams).filter((k) => !DANGEROUS_KEYS.has(k) && bParams[k] !== undefined)
    : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(bParams!, k)) return false;
    if (aParams![k] !== bParams![k]) return false;
  }
  return true;
}

function mergeEdgeGate(
  zone: ZoneStateWithEdgeGates,
  targetZoneId: string,
  condition: ConditionSpec | { type: string; params?: Record<string, ScalarValue> },
  mode: 'hard' | 'soft',
  reason?: string,
): void {
  if (DANGEROUS_KEYS.has(targetZoneId) || targetZoneId.length === 0) return;
  const cloned = cloneConditionSpec(condition);
  if (!zone.edgeGates) {
    zone.edgeGates = {};
  }
  const existing = Object.hasOwn(zone.edgeGates, targetZoneId)
    ? zone.edgeGates[targetZoneId]
    : undefined;
  if (existing) {
    if (!existing.conditions.some((c) => conditionsEqual(c, cloned))) {
      existing.conditions.push(cloned);
    }
    if (mode === 'hard') existing.mode = 'hard';
    if (existing.reason === undefined && typeof reason === 'string') {
      existing.reason = reason;
    }
  } else {
    zone.edgeGates[targetZoneId] = {
      conditions: [cloned],
      mode,
      ...(typeof reason === 'string' ? { reason } : {}),
    };
  }
}

// --- The hazard truth, stated once ----------------------------------------

/**
 * C0's sharpest measurement, and the reason `hazards` is carried but not
 * counted as a win: hazard STRINGS carry no engine semantics. Their meaning is
 * JavaScript the pack ships, invoked at `environment-core.ts:295`.
 *
 * Same field, two mutations, all twelve shipped worlds: adding `'unstable
 * floor'` — which starter-fantasy's closure matches at `setup.ts:137` — moves
 * the simulation in one world. Adding `'loose cobbles'` — which no closure
 * anywhere references — moves nothing, anywhere.
 *
 * So a data-only export ships no closures, and the one rule-bearing zone field
 * the lane transports faithfully still arrives inert. Typed hazards
 * (`HazardDefinition`'s effect union) are the C3 repair; this seam's duty is to
 * carry the strings and SAY SO.
 */
export const ZONE_HAZARD_NOTE =
  'hazard strings are matched by pack-supplied closures, not by engine vocabulary — ' +
  'a hazard no pack closure references is inert (C0 REPORT §3.2)';

// --- Converters -----------------------------------------------------------

/**
 * `ZoneDefinition` → `ZoneState`.
 *
 * The `roomId` decision (CONTRACT.md §2.2): DERIVED as `zone.id`. The store
 * requires the field, the definition has no counterpart, and C0 measured it
 * `stored-inert` — 0 of 12 worlds moved, zero readers. Removing it from
 * `ZoneState` is an engine type change touching every starter for a field no
 * rule reads, filed under engine-hygiene in REPORT §9. Deriving costs one line
 * and keeps the store's invariant true.
 *
 * `stability` is deliberately NOT set. It is alive (4 of 12 worlds move on it,
 * four readers) and unauthorable — `ZoneDefinition` has no such field. Making it
 * authorable is a schema change, not a wire change (REPORT §6.1).
 */
export function zoneDefinitionToState(def: ZoneDefinition, dropped?: DroppedField[], path = ''): ZoneState {
  const p = path || `zones(${def.id})`;

  if (def.description !== undefined) {
    dropped?.push({
      path: `${p}.description`,
      reason: 'no-runtime-field',
      detail: 'ZoneState carries no prose; description is presentation content with no runtime counterpart.',
    });
  }
  if (def.entities !== undefined && def.entities.length > 0) {
    dropped?.push({
      path: `${p}.entities`,
      reason: 'no-runtime-field',
      detail:
        'Zone-side entity lists have no ZoneState counterpart. Placement lives on the entity ' +
        '(EntityState.zoneId), and EntityBlueprint has no location field (REPORT §2).',
    });
  }
  if (def.hazards !== undefined && def.hazards.length > 0) {
    dropped?.push({
      path: `${p}.hazards`,
      reason: 'inert-without-pack-code',
      detail: `carried verbatim, but ${ZONE_HAZARD_NOTE}`,
    });
  }
  // ANDON: zone-container vocabulary does not exist. EntityState.inventory is
  // the only place an item id lives. Authors use entity.inventory or
  // ContentPack.itemPlacements; a hypothetical zone.items field is refused here.
  const zoneItems = (def as unknown as Record<string, unknown>).items;
  if (zoneItems !== undefined) {
    dropped?.push({
      path: `${p}.items`,
      reason: 'evaluated-not-mapped',
      detail:
        'ANDON: the runtime has no zone-container vocabulary. There is no `zone.items`. ' +
        'Place items on EntityState.inventory (entity.inventory / entity.equipment that resolve ' +
        'against pack.items) or ContentPack.itemPlacements: { itemId, entityId }[].',
    });
  }

  // Every array is COPIED, not referenced. `addZone` structuredClones on the way
  // in, so aliasing here would be invisible through the store — which is exactly
  // why it needs its own control: these converters are exported and callable
  // without a store, and a caller that mutated the result would silently corrupt
  // the pack it converted from. (Found by that control, not by review.)
  const state: ZoneStateWithEdgeGates = {
    id: def.id,
    roomId: def.id,
    name: def.name,
    tags: [...(def.tags ?? [])],
    neighbors: [...(def.neighbors ?? [])],
  };
  // F-d45a9c2a: hydrate directed exits[].condition into state.edgeGates[targetZoneId]
  // and ensure exit targets appear in state.neighbors. Leave state.edgeGates omitted
  // (undefined, not {}) whenever no exit has a condition so legacy hashes never drift.
  if (Array.isArray(def.exits)) {
    for (const exit of def.exits) {
      if (!isRecord(exit) || typeof exit.targetZoneId !== 'string' || exit.targetZoneId.length === 0) {
        continue;
      }
      if (DANGEROUS_KEYS.has(exit.targetZoneId)) continue;
      if (!state.neighbors.includes(exit.targetZoneId)) {
        state.neighbors.push(exit.targetZoneId);
      }
      if (isRecord(exit.condition) && typeof exit.condition.type === 'string' && exit.condition.type.length > 0) {
        const mode: 'hard' | 'soft' = exit.mode === 'soft' ? 'soft' : 'hard';
        const reason = typeof exit.reason === 'string' ? exit.reason : undefined;
        mergeEdgeGate(
          state,
          exit.targetZoneId,
          exit.condition as ConditionSpec,
          mode,
          reason,
        );
      }
    }
  }
  if (def.light !== undefined) state.light = def.light;
  if (def.noise !== undefined) state.noise = def.noise;
  if (def.hazards !== undefined) state.hazards = [...def.hazards];
  if (def.interactables !== undefined) state.interactables = [...def.interactables];
  // C3/P2 — the entry gate crosses as rule-bearing state. Conditions are already
  // COMPILED by the exporter (the engine never parses author syntax), so this is
  // a structural copy, deep enough that a caller mutating the result cannot reach
  // back into the pack (the aliasing bug C1's own control caught on `tags`).
  // C3/P3 — the TYPED hazard refs. The legacy `hazards` string list above is
  // carried too and still reported `inert-without-pack-code`: both cross, and only
  // one of them means anything without a closure. Keeping the contrast is the
  // point (see ZONE_HAZARD_NOTE).
  // Guard a non-array: `[...string]` spreads into character ids and those
  // characters then look like hazard ids at intake. Shape refusal belongs to
  // validateZoneDefinition; here we simply do not copy a non-array.
  if (Array.isArray(def.hazardRefs)) state.hazardRefs = [...def.hazardRefs];
  // C3/P4 — the scene descriptor. Copied field-by-field rather than spread, so a
  // future authored key cannot ride across undeclared (the excess-property hole
  // C0 measured on zones, in miniature).
  if (def.scene !== undefined && def.scene !== null && typeof def.scene === 'object' && !Array.isArray(def.scene)) {
    state.scene = {
      ...(def.scene.biome !== undefined ? { biome: def.scene.biome } : {}),
      ...(def.scene.timeOfDay !== undefined ? { timeOfDay: def.scene.timeOfDay } : {}),
      ...(def.scene.dressingDensity !== undefined ? { dressingDensity: def.scene.dressingDensity } : {}),
      ...(Array.isArray(def.scene.variantTags) ? { variantTags: [...def.scene.variantTags] } : {}),
    };
  }
  if (isRecord(def.entryGate)) {
    const rawConditions = Array.isArray(def.entryGate.conditions) ? def.entryGate.conditions : [];
    state.entryGate = {
      conditions: rawConditions
        .filter(isRecord)
        .map((c) => ({
          type: typeof c.type === 'string' ? c.type : '',
          ...(isRecord(c.params) ? { params: { ...c.params } } : {}),
        })),
      mode: def.entryGate.mode,
      ...(def.entryGate.reason !== undefined ? { reason: def.entryGate.reason } : {}),
    };
  }
  return state;
}

function cloneAiState(ai: EntityAiState): AIState {
  return {
    profileId: ai.profileId,
    goals: Array.isArray(ai.goals) ? ai.goals.filter((g): g is string => typeof g === 'string') : [],
    fears: Array.isArray(ai.fears) ? ai.fears.filter((f): f is string => typeof f === 'string') : [],
    alertLevel: typeof ai.alertLevel === 'number' && Number.isFinite(ai.alertLevel) ? ai.alertLevel : 0,
    knowledge: isRecord(ai.knowledge) ? { ...(ai.knowledge as AIState['knowledge']) } : {},
  };
}

function registeredProfileIds(lookup: AiProfileLookup | undefined): Set<string> {
  const source = Array.isArray(lookup?.registeredProfiles)
    ? lookup.registeredProfiles
    : Array.isArray(lookup?.profiles)
      ? lookup.profiles
      : [];
  return new Set(
    source
      .filter((p): p is IntentProfileRef => Boolean(p) && typeof p.id === 'string' && p.id.length > 0)
      .map((p) => p.id),
  );
}

function aiFromProfileList(
  profileId: string,
  profiles: readonly IntentProfileRef[],
  registeredIds: Set<string>,
): AIState | undefined {
  const hit = profiles.find((p) => p && typeof p.id === 'string' && p.id === profileId && registeredIds.has(p.id));
  return hit ? cloneAiState({ profileId: hit.id }) : undefined;
}

function aiFromProfileMap(
  profileId: string,
  profiles: Record<string, EntityAiState>,
  registeredIds: Set<string>,
): { ok: true; ai: AIState } | { ok: false; profileId: string } {
  const hit = Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
  if (!isRecord(hit) || typeof hit.profileId !== 'string' || hit.profileId.length === 0) {
    return { ok: false, profileId };
  }
  if (!registeredIds.has(hit.profileId)) {
    return { ok: false, profileId: hit.profileId };
  }
  return { ok: true, ai: cloneAiState(hit as EntityAiState) };
}

function formatUnresolvedAiProfileMessage(entityId: string, profileId: string): string {
  const safeEntity = sanitizeDiagnosticText(entityId);
  const safeProfile = profileId === '' ? '(empty)' : sanitizeDiagnosticText(profileId);
  return (
    `entity "${safeEntity}" has unresolved aiProfile "${safeProfile}" — ` +
    'every authored aiProfile, ContentPack.entityAi.profileId, and profiles-map profileId ' +
    'must match a registered IntentProfile id (pass ApplyContentPackOptions.profiles / registeredProfiles). ' +
    'An unresolved brain never selects an intent.'
  );
}

function makeUnresolvedAiIssue(
  path: string,
  entityId: string,
  profileId: string,
): UnresolvedAiProfileWarning {
  return {
    code: 'UNRESOLVED_AI_PROFILE',
    path,
    entityId,
    profileId,
    message: formatUnresolvedAiProfileMessage(entityId, profileId),
  };
}

/**
 * Resolve an authored `aiProfile` / `entityAi` overlay into runtime AIState.
 * Returns `undefined` when the entity has no AI to apply.
 */
export function resolveEntityAi(
  bp: EntityBlueprint,
  lookup: AiProfileLookup | undefined,
): { ok: true; ai: AIState } | { ok: false; profileId: string; source?: 'entityAi' | 'aiProfile' } | undefined {
  const registeredIds = registeredProfileIds(lookup);
  const fromEntity =
    typeof bp.id === 'string' && lookup?.entityAi && Object.hasOwn(lookup.entityAi, bp.id)
      ? lookup.entityAi[bp.id]
      : undefined;
  if (fromEntity && isRecord(fromEntity) && typeof fromEntity.profileId === 'string') {
    if (fromEntity.profileId.length > 0 && registeredIds.has(fromEntity.profileId)) {
      return { ok: true, ai: cloneAiState(fromEntity) };
    }
    return { ok: false, profileId: fromEntity.profileId, source: 'entityAi' };
  }
  if (typeof bp.aiProfile !== 'string') return undefined;
  const profiles = lookup?.profiles;
  if (Array.isArray(profiles)) {
    const ai = aiFromProfileList(bp.aiProfile, profiles, registeredIds);
    return ai ? { ok: true, ai } : { ok: false, profileId: bp.aiProfile, source: 'aiProfile' };
  }
  if (profiles && isRecord(profiles)) {
    const mapped = aiFromProfileMap(bp.aiProfile, profiles as Record<string, EntityAiState>, registeredIds);
    return mapped.ok ? mapped : { ok: false, profileId: mapped.profileId, source: 'aiProfile' };
  }
  return { ok: false, profileId: bp.aiProfile, source: 'aiProfile' };
}

/**
 * Scan a content pack for unresolved `aiProfile` and `entityAi` profile ids
 * without mutating any engine state. Checks every entity record even if
 * validation or the load gate would refuse it.
 */
export function checkUnresolvedAiProfiles(
  pack: ContentPack,
  lookup?: AiProfileLookup,
): UnresolvedAiProfileWarning[] {
  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) return [];
  const entityAiMap = isRecord(pack.entityAi) ? pack.entityAi : undefined;
  const effectiveLookup: AiProfileLookup = {
    profiles: lookup?.profiles,
    entityAi: lookup?.entityAi ?? entityAiMap,
    registeredProfiles: lookup?.registeredProfiles,
  };
  const registeredIds = registeredProfileIds(effectiveLookup);
  const issues: UnresolvedAiProfileWarning[] = [];
  const seenEntityIds = new Set<string>();

  if (Array.isArray(pack.entities)) {
    for (let i = 0; i < pack.entities.length; i++) {
      const bp = pack.entities[i];
      if (!isRecord(bp)) continue;
      const rawId = typeof bp.id === 'string' && bp.id.length > 0 ? bp.id : '?';
      if (typeof bp.id === 'string' && bp.id.length > 0) seenEntityIds.add(bp.id);
      const label = `entities[${i}](${idOf(bp)})`;
      const ai = resolveEntityAi(bp as unknown as EntityBlueprint, effectiveLookup);
      if (ai?.ok === false) {
        const issuePath =
          ai.source === 'entityAi' && typeof bp.id === 'string' && bp.id.length > 0
            ? `entityAi.${sanitizeDiagnosticText(bp.id)}.profileId`
            : `${label}.aiProfile`;
        issues.push(makeUnresolvedAiIssue(issuePath, rawId, ai.profileId));
      }
    }
  }

  if (effectiveLookup.entityAi) {
    for (const [entityId, ai] of Object.entries(effectiveLookup.entityAi)) {
      if (seenEntityIds.has(entityId)) continue;
      if (!isRecord(ai) || typeof ai.profileId !== 'string') continue;
      if (ai.profileId.length === 0 || !registeredIds.has(ai.profileId)) {
        issues.push(
          makeUnresolvedAiIssue(
            `entityAi.${sanitizeDiagnosticText(entityId)}.profileId`,
            entityId,
            ai.profileId,
          ),
        );
      }
    }
  }

  return issues;
}

/**
 * `EntityBlueprint` → `EntityState`.
 *
 * `blueprintId` is derived from `id` — a blueprint is its own template until an
 * instancing vocabulary exists. Note what CANNOT be carried: the blueprint has
 * no `zoneId`, so an exported pack knows every NPC and where none of them stand
 * (REPORT §2). That is reported per entity, not assumed known.
 *
 * `aiProfile` is resolved against {@link AiProfileLookup} (options.profiles and/or
 * ContentPack.entityAi). A hit writes EntityState.ai; an unresolved name is
 * dropped and either pushed to `errors` (`unresolvedAiProfile: 'fail'`) or
 * emitted as a structured warning in `warnings` (`'warn'`, default).
 */
export function entityBlueprintToState(
  bp: EntityBlueprint,
  dropped?: DroppedField[],
  path = '',
  lookup?: AiProfileLookup,
  errors?: ValidationError[],
  warnings?: UnresolvedAiProfileWarning[],
  unresolvedAiProfile: UnresolvedAiProfilePolicy = 'warn',
): EntityState {
  const safeId = typeof bp.id === 'string' && bp.id.length > 0 ? sanitizeDiagnosticText(bp.id) : '?';
  const rawId = typeof bp.id === 'string' && bp.id.length > 0 ? bp.id : '?';
  const p = path || `entities(${safeId})`;

  if (bp.startingStatuses !== undefined && bp.startingStatuses.length > 0) {
    dropped?.push({
      path: `${p}.startingStatuses`,
      reason: 'needs-module-vocabulary',
      detail:
        'An AppliedStatus needs an instance id and an appliedAtTick minted against a status registry ' +
        'status-core owns. Applying statuses at intake is C3.',
    });
  }
  if (bp.scripts !== undefined && bp.scripts.length > 0) {
    dropped?.push({
      path: `${p}.scripts`,
      reason: 'no-runtime-field',
      detail: 'EntityState has no script hook; behaviour is module-registered, not entity-attached.',
    });
  }

  const state: EntityState = {
    id: bp.id,
    blueprintId: bp.id,
    type: bp.type,
    name: bp.name,
    tags: [...(bp.tags ?? [])],
    stats: { ...(bp.baseStats ?? {}) },
    resources: { ...(bp.baseResources ?? {}) },
    statuses: [],
  };
  if (bp.inventory !== undefined) state.inventory = [...bp.inventory];
  if (bp.equipment !== undefined) state.equipment = { ...bp.equipment };

  // F-cf3fc257: structural copies of live EntityState fields. Unknown
  // resistance names land in dropped[] only — never flip applyContentPack.ok.
  if (bp.relations !== undefined && isRecord(bp.relations)) {
    state.relations = { ...bp.relations };
  }
  if (bp.custom !== undefined && isRecord(bp.custom)) {
    state.custom = { ...bp.custom };
  }
  if (bp.resistances !== undefined && isRecord(bp.resistances)) {
    const copied: NonNullable<EntityState['resistances']> = {};
    for (const [k, v] of Object.entries(bp.resistances)) {
      if (v === 'immune' || v === 'resistant' || v === 'vulnerable') {
        copied[k] = v as ResistanceLevel;
      } else {
        dropped?.push({
          path: `${p}.resistances.${k}`,
          reason: 'needs-module-vocabulary',
          detail:
            `unresolved resistance level ${JSON.stringify(v)} — expected immune|resistant|vulnerable. ` +
            'Dropped, not refused (an unresolved name never flips applyContentPack.ok).',
        });
      }
    }
    if (Object.keys(copied).length > 0) state.resistances = copied;
  }
  if (typeof bp.faction === 'string') state.faction = bp.faction;
  if (typeof bp.ruleProfileId === 'string') state.ruleProfileId = bp.ruleProfileId;

  const ai = resolveEntityAi(bp, lookup);
  if (ai?.ok === true) {
    state.ai = ai.ai;
  } else if (ai?.ok === false) {
    const issuePath =
      ai.source === 'entityAi' && typeof bp.id === 'string' && bp.id.length > 0
        ? `entityAi.${sanitizeDiagnosticText(bp.id)}.profileId`
        : `${p}.aiProfile`;
    const issue = makeUnresolvedAiIssue(issuePath, rawId, ai.profileId);
    dropped?.push({
      path: issue.path,
      reason: 'needs-module-vocabulary',
      detail: issue.message,
    });
    if (unresolvedAiProfile === 'fail') {
      errors?.push(issue);
    } else {
      warnings?.push(issue);
    }
  }
  return state;
}

// --- The seam -------------------------------------------------------------

/**
 * Pack keys this seam routes directly, using core state APIs only.
 *
 * `placements` joins them at C3/P1: it writes `EntityState.zoneId`, a core field,
 * so it needs no module vocabulary and stays on this side of the layering.
 */
export const CORE_INTAKE_KEYS = ['zones', 'connections', 'entities', 'placements', 'items', 'itemPlacements', 'entityAi', 'ruleProfiles', 'factions'] as const;

/**
 * Pack keys that need a module's own vocabulary and can still be routed into an
 * ALREADY-BOOTED world, and therefore arrive as injected {@link IntakeChannel}s.
 *
 * ⚠ CORRECTION TO THE COMMISSIONING BRIEF, measured in this cycle. C0 filed
 * `districts`, `buildCatalog` and `progressionTrees` together as "three cheap
 * wire gaps ... the cheapest thing on this whole list to close" (REPORT §3.1),
 * and the C1 brief carried that forward as three channels to route. The claim is
 * exactly right about SHAPE and wrong about INGESTION, and C1's own definition
 * of "real" — reaches a runtime — is what exposes the difference:
 *
 * - `districts` reads its definitions out of world state
 *   (`district-core.ts:212`, `world.modules['district-core']`), so a post-boot
 *   write lands and the readers see it. **Routable. It is here.**
 * - `progressionTrees` is closure-captured at module construction
 *   (`progression-core.ts:70-72` builds a `Map` the `unlock` verb closes over at
 *   :109) and is NEVER read from world state. A post-boot write cannot reach it.
 * - `buildCatalog` is consumed by character creation before a session runs
 *   (PackInfo → `cli/src/character-builder.ts`), not by any world reader.
 *
 * The last two are not dead and not dropped — they are SESSION-SCOPED, and the
 * seam that serves them is {@link extractSessionContent}, which a pack or host
 * reads BEFORE constructing modules. All three still join the declared key list
 * (that half of C0's finding was correct and is closed by the gate); only one of
 * the three can be handed to a world that is already running.
 *
 * C3/P1 adds `encounterAnchors` here for the same reason `districts` qualifies:
 * `encounter-spawn` keeps its content in a module-side registry keyed by
 * `world.meta.gameId` and reads its per-zone tables from there at tick time, so
 * a registration after boot is seen by every later roll. The channel REGISTERS
 * into that existing system rather than standing a second spawn system beside
 * it — see `encounterAnchorsChannel` in @ai-rpg-engine/modules.
 */
export const MODULE_INTAKE_KEYS = ['districts', 'encounterAnchors', 'hazardDefinitions'] as const;

/**
 * Pack keys carrying real content that is consumed at construction/session-setup
 * time rather than by a world reader. See {@link MODULE_INTAKE_KEYS} for the
 * measurement behind the split.
 */
export const SESSION_SCOPED_KEYS = ['buildCatalog', 'archetypes', 'backgrounds', 'progressionTrees', 'ruleset'] as const;

/**
 * Pack keys the engine KNOWS about and deliberately does not carry, each with the
 * reason a content author needs to hear.
 *
 * The distinction this table exists to draw: a key here is not a gap and not a typo. It
 * was evaluated (C3 REPORT §8) and mapping it was refused on the merits. Without the
 * distinction, the load gate has only two verdicts — carried, or fatal — and an
 * ordinary forge export is fatal.
 */
export const EVALUATED_NOT_MAPPED_KEYS: Record<string, string> = {
  // `items` used to live here (ANDON: no zone-container vocabulary). The catalog
  // now applies: entity.inventory / entity.equipment ids that resolve against
  // pack.items land on EntityState, and ContentPack.itemPlacements is the
  // authored giveItem. The ANDON remains on a hypothetical `zone.items` field
  // (see zoneDefinitionToState).
  factionPresences:
    'EVALUATED, do not map: of factionId/districtIds/influence/alertLevel/patrolRoutes, only '
    + 'districtIds has an engine counterpart and it already arrives as '
    + '`districts[].controllingFaction`. The rest would be fields with no reader. Entity '
    + '`faction:` tags DO cross, so a person keeps who they answer to.',
  pressureHotspots:
    'EVALUATED, do not map: `{zoneId, pressureType, baseProbability}` would be a fourth '
    + 'parallel spawn system beside encounter-spawn, the pressure system and typed hazards. '
    + '`evaluatePressures` is driven by live district state, not by authored hotspots.',
  // `connections` used to live here; promoted to CORE_INTAKE_KEYS in v4.2.0 (F-d45a9c2a),
  // hydrating ZoneState.neighbors and ZoneState.edgeGates[toZoneId].
  spawnPoints:
    'EVALUATED, not mapped into runtime intake: initial player/spawn setup is host-driven rather '
    + 'than ingested into a post-boot `WorldState.spawnPoints` collection.',
  // Session-class content (see SESSION_SCOPED_KEYS at intake.ts:509), filed as evaluated-not-mapped pending a per-key decision.
  playerTemplate:
    'EVALUATED, not mapped into runtime intake: player template metadata is session/chargen-setup '
    + 'content consumed before a world boots, not a post-boot runtime channel.',
  lootTables:
    'EVALUATED, not mapped into runtime intake: weighted loot-table definitions have no engine '
    + 'runtime reader channel yet.',
  landmarks:
    'EVALUATED, not mapped into runtime intake: authoring points-of-interest records have no '
    + 'engine runtime channel yet (`ZoneState.interactables` carries interactable names).',
  strata:
    'EVALUATED, not mapped into runtime intake: vertical stratum metadata has no engine runtime '
    + 'space-model channel yet.',
  stratumLinks:
    'EVALUATED, not mapped into runtime intake: cross-stratum connectors have no engine runtime '
    + 'space-model channel yet.',
  transitions:
    'EVALUATED, not mapped into runtime intake: spatial transition entities have no engine '
    + 'runtime channel yet.',
  craftingStations:
    'EVALUATED, not mapped into runtime intake: authored crafting station placements have no '
    + 'world-state intake channel yet.',
  marketNodes:
    'EVALUATED, not mapped into runtime intake: authored market node configurations have no '
    + 'world-state intake channel yet.',
  buildings:
    'EVALUATED, not mapped into runtime intake: town building footprint records have no engine '
    + 'runtime channel yet.',
  hubs:
    'EVALUATED, not mapped into runtime intake: town service-hub records have no engine runtime '
    + 'channel yet.',
  strongholds:
    'EVALUATED, not mapped into runtime intake: town stronghold records have no engine runtime '
    + 'channel yet.',
};

function readEngineRegisteredProfiles(engine: Engine): IntentProfileRef[] | undefined {
  if (
    engine?.formulas &&
    typeof engine.formulas.has === 'function' &&
    typeof engine.formulas.get === 'function' &&
    engine.formulas.has('cognition-core:profiles')
  ) {
    const value = engine.formulas.get('cognition-core:profiles')();
    if (Array.isArray(value)) return value as IntentProfileRef[];
  }
  return undefined;
}

/**
 * Route a validated {@link ContentPack} into a booted engine's world.
 *
 * Pre-condition: `engine` was built by pack code (`createGame`). This function
 * adds content to the world that code produced; it does not build one.
 *
 * Post-condition: every pack field is either applied, or named in
 * `dropped`/`advisories`. Nothing is silently eaten — that is the whole point.
 */
export function applyContentPack(
  engine: Engine,
  pack: ContentPack,
  options: ApplyContentPackOptions = {},
): ApplyContentPackResult {
  const errors: ValidationError[] = [];
  const advisories: ValidationError[] = [];
  const sliceAdvisories = new Set<ValidationError>();
  const pushSliceAdvisory = (adv: ValidationError): void => {
    sliceAdvisories.add(adv);
    advisories.push(adv);
  };
  const warnings: UnresolvedAiProfileWarning[] = [];
  const rejectedWarnings: UnresolvedAiProfileWarning[] = [];
  const dropped: DroppedField[] = [];
  const applied: Record<string, number> = {};
  const unresolvedAiProfile: UnresolvedAiProfilePolicy = options.unresolvedAiProfile ?? 'warn';

  if (pack === null || typeof pack !== 'object' || Array.isArray(pack)) {
    return {
      ok: false,
      applied,
      dropped,
      errors: [
        {
          path: 'pack',
          message: 'content pack must be a plain object — pass the `pack` from loadContentFromFile.',
        },
      ],
      warnings,
      advisories,
    };
  }

  const aiLookup: AiProfileLookup = {
    profiles: options.profiles,
    entityAi: isRecord(pack.entityAi) ? pack.entityAi : undefined,
    registeredProfiles:
      options.registeredProfiles ??
      (!Array.isArray(options.profiles) ? readEngineRegisteredProfiles(engine) : undefined),
  };
  const profileIssues = checkUnresolvedAiProfiles(pack, aiLookup);

  // --- the load gate, before ANY mutation ---
  // A gate that refuses after half the pack has landed is not a gate: the world
  // would carry content from a pack the engine just said it would not accept.
  let gateResult: GateResult | undefined;
  if (options.gate) {
    gateResult = runLoadGate(pack, options.gate);
    advisories.push(...gateResult.advisories);
    if (!gateResult.ok) {
      if (unresolvedAiProfile === 'fail') {
        errors.push(...gateResult.errors, ...profileIssues);
      } else {
        errors.push(...gateResult.errors);
        warnings.push(...profileIssues);
        for (const issue of profileIssues) {
          dropped.push({ path: issue.path, reason: 'needs-module-vocabulary', detail: issue.message });
        }
      }
      return { ok: false, gate: gateResult, applied, dropped, errors, warnings, advisories };
    }
  }

  // --- unresolved AI profiles (`fail`), before ANY mutation ---
  // Must run before world writes or module channels so a refused pack leaves
  // WorldState and external module registries completely untouched.
  const hasNonStringAiProfile =
    Array.isArray(pack.entities) &&
    pack.entities.some((bp) => isRecord(bp) && bp.aiProfile !== undefined && typeof bp.aiProfile !== 'string');
  if (unresolvedAiProfile === 'fail' && (profileIssues.length > 0 || hasNonStringAiProfile)) {
    if (!options.prevalidated || hasNonStringAiProfile) {
      if (!options.prevalidated) {
        if (pack.zones !== undefined && !Array.isArray(pack.zones)) {
          errors.push({ path: 'pack.zones', message: 'must be an array if provided.' });
        } else if (Array.isArray(pack.zones)) {
          for (let i = 0; i < pack.zones.length; i++) {
            const def = pack.zones[i];
            errors.push(...validateZoneDefinition(def, `zones[${i}](${idOf(def)})`).errors);
          }
        }
      }
      if (pack.entities !== undefined && !Array.isArray(pack.entities)) {
        if (!options.prevalidated) {
          errors.push({ path: 'pack.entities', message: 'must be an array if provided.' });
        }
      } else if (Array.isArray(pack.entities)) {
        for (let i = 0; i < pack.entities.length; i++) {
          const bp = pack.entities[i];
          const bpHasNonStringAi = isRecord(bp) && bp.aiProfile !== undefined && typeof bp.aiProfile !== 'string';
          if (!options.prevalidated || bpHasNonStringAi) {
            errors.push(...validateEntityBlueprint(bp, `entities[${i}](${idOf(bp)})`).errors);
          }
        }
      }
    }
    errors.push(...profileIssues);
    return {
      ok: false,
      ...(gateResult ? { gate: gateResult } : {}),
      applied,
      dropped,
      errors,
      warnings,
      advisories,
    };
  }

  // Snapshot before any mutation so a throwing channel or invalid post-apply
  // JSON state can roll the world back cleanly. If existing world state is not
  // JSON-valid or cannot be cloned, refuse upfront before applying anything.
  let preApply: Record<string, unknown>;
  try {
    validateJsonState(engine.store.state);
    const cloned = structuredClone(engine.store.state);
    if (!isRecord(cloned)) {
      throw new Error('world state snapshot must be an object.');
    }
    preApply = cloned;
  } catch (err) {
    if (err instanceof StateDigestError) {
      return {
        ok: false,
        ...(gateResult ? { gate: gateResult } : {}),
        applied,
        dropped,
        errors: [{ path: err.path, code: err.code, message: err.message }],
        warnings,
        advisories,
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      ...(gateResult ? { gate: gateResult } : {}),
      applied,
      dropped,
      errors: [
        {
          path: '$',
          code: 'UNCLONEABLE_WORLD_STATE',
          message: `engine.store.state could not be cloned before applying content pack (${sanitizeDiagnosticMessage(reason)}). The pack was not applied.`,
        },
      ],
      warnings,
      advisories,
    };
  }

  const rollbackWorldState = (): void => {
    const state = engine.store.state as unknown as Record<string, unknown>;
    const restored = structuredClone(preApply) as Record<string, unknown>;
    for (const key of Object.keys(state)) {
      if (!Object.hasOwn(restored, key)) delete state[key];
    }
    Object.assign(state, restored);
    for (const key of CORE_INTAKE_KEYS) delete applied[key];
    for (const key of MODULE_INTAKE_KEYS) delete applied[key];
  };

  const atomic = options.atomic !== false;
  const consumedKeys: ReadonlySet<string> =
    options.consumedKeys instanceof Set
      ? options.consumedKeys
      : Array.isArray(options.consumedKeys)
        ? new Set(options.consumedKeys)
        : new Set<string>();
  const consumedByHostSet = new Set<string>();
  const stagedPendingEntities: PendingEntitySpawnRecord[] = [];
  const stagedPendingItems: PendingItemSpawnRecord[] = [];

  // --- zones (core-only) ---
  const zones = pack.zones ?? [];
  const explicitExits = new Set<string>();
  if (!Array.isArray(zones)) {
    errors.push({ path: 'pack.zones', message: 'must be an array if provided.' });
  } else {
    let count = 0;
    for (let i = 0; i < zones.length; i++) {
      const def = zones[i];
      const label = `zones[${i}](${idOf(def)})`;
      if (!options.prevalidated) {
        const r = validateZoneDefinition(def, label);
        if (r.errors.length > 0) {
          errors.push(...r.errors);
          continue;
        }
      }
      const zoneDef = def as ZoneDefinition;
      if (Array.isArray(zoneDef.exits)) {
        for (const exit of zoneDef.exits) {
          if (
            isRecord(exit) &&
            typeof exit.targetZoneId === 'string' &&
            exit.targetZoneId.length > 0 &&
            !DANGEROUS_KEYS.has(exit.targetZoneId)
          ) {
            explicitExits.add(`${zoneDef.id}\0${exit.targetZoneId}`);
          }
        }
      }
      engine.store.addZone(zoneDefinitionToState(zoneDef, dropped, label));
      count++;
    }
    if (count > 0) applied.zones = count;
  }

  // --- connections (core-only, F-d45a9c2a) ---
  // Hydrate directed (and bidirectional) edges into ZoneState.neighbors and
  // ZoneState.edgeGates[toZoneId]. Omit edgeGates when no conditioned edge exists.
  const connections = pack.connections ?? [];
  if (!Array.isArray(connections)) {
    errors.push({ path: 'pack.connections', message: 'must be an array if provided.' });
  } else {
    let count = 0;
    for (let i = 0; i < connections.length; i++) {
      const rec = connections[i];
      const label = `connections[${i}](${sanitizeDiagnosticText(isRecord(rec) ? (rec.fromZoneId ?? '?') : '?')}->${sanitizeDiagnosticText(isRecord(rec) ? (rec.toZoneId ?? '?') : '?')})`;
      if (!options.prevalidated) {
        const r = validateConnectionRecord(rec, label);
        if (r.errors.length > 0) {
          errors.push(...r.errors);
          continue;
        }
      }
      const { fromZoneId, toZoneId, bidirectional, condition, mode, reason } = rec as ConnectionRecord;
      if (DANGEROUS_KEYS.has(fromZoneId) || DANGEROUS_KEYS.has(toZoneId)) {
        errors.push({
          path: label,
          message: `connection references disallowed prototype key "${sanitizeDiagnosticText(DANGEROUS_KEYS.has(fromZoneId) ? fromZoneId : toZoneId)}"`,
        });
        continue;
      }
      const fromZone = hasOwnKey(engine.store.state.zones, fromZoneId)
        ? (engine.store.state.zones[fromZoneId] as ZoneStateWithEdgeGates)
        : undefined;
      if (!fromZone) {
        errors.push({
          path: `${label}.fromZoneId`,
          message: `no zone "${sanitizeDiagnosticText(fromZoneId)}" in the booted world`,
        });
        continue;
      }
      const toZone = hasOwnKey(engine.store.state.zones, toZoneId)
        ? (engine.store.state.zones[toZoneId] as ZoneStateWithEdgeGates)
        : undefined;
      if (!toZone) {
        errors.push({
          path: `${label}.toZoneId`,
          message: `no zone "${sanitizeDiagnosticText(toZoneId)}" in the booted world`,
        });
        continue;
      }
      if (!fromZone.neighbors.includes(toZoneId)) {
        fromZone.neighbors.push(toZoneId);
      }
      if (bidirectional === true && !toZone.neighbors.includes(fromZoneId)) {
        toZone.neighbors.push(fromZoneId);
      }
      if (condition !== undefined) {
        const gateMode: 'hard' | 'soft' = mode === 'soft' ? 'soft' : 'hard';
        mergeEdgeGate(fromZone, toZoneId, condition, gateMode, reason);
        if (bidirectional === true && !explicitExits.has(`${toZoneId}\0${fromZoneId}`)) {
          mergeEdgeGate(toZone, fromZoneId, condition, gateMode, reason);
        }
      }
      count++;
    }
    if (count > 0) applied.connections = count;
  }

  // --- entities (core-only) ---
  const itemCatalogIds = itemIdsFromPack(pack);
  const entities = pack.entities ?? [];
  const seenEntityIds = new Set<string>();
  const addedEntityIds: string[] = [];
  if (!Array.isArray(entities)) {
    errors.push({ path: 'pack.entities', message: 'must be an array if provided.' });
  } else {
    let count = 0;
    let aiApplied = 0;
    for (let i = 0; i < entities.length; i++) {
      const bp = entities[i];
      if (isRecord(bp) && typeof bp.id === 'string' && bp.id.length > 0) seenEntityIds.add(bp.id);
      const label = `entities[${i}](${idOf(bp)})`;
      const bpHasNonStringAi = isRecord(bp) && bp.aiProfile !== undefined && typeof bp.aiProfile !== 'string';
      if (!options.prevalidated || bpHasNonStringAi) {
        const r = validateEntityBlueprint(bp, label);
        if (r.errors.length > 0) {
          errors.push(...r.errors);
          if (isRecord(bp)) {
            const ai = resolveEntityAi(bp as unknown as EntityBlueprint, aiLookup);
            if (ai?.ok === false) {
              const rawId = typeof bp.id === 'string' && bp.id.length > 0 ? bp.id : '?';
              const issuePath =
                ai.source === 'entityAi' && typeof bp.id === 'string' && bp.id.length > 0
                  ? `entityAi.${sanitizeDiagnosticText(bp.id)}.profileId`
                  : `${label}.aiProfile`;
              const issue = makeUnresolvedAiIssue(issuePath, rawId, ai.profileId);
              dropped.push({ path: issue.path, reason: 'needs-module-vocabulary', detail: issue.message });
              warnings.push(issue);
              rejectedWarnings.push(issue);
            }
          }
          continue;
        }
      }
      const state = entityBlueprintToState(
        bp as EntityBlueprint,
        dropped,
        label,
        aiLookup,
        errors,
        warnings,
        unresolvedAiProfile,
      );
      const errorsBeforeItems = errors.length;
      retainResolvedItems(state, bp as EntityBlueprint, itemCatalogIds, errors, label);
      if (errors.length > errorsBeforeItems) {
        continue;
      }
      engine.store.addEntity(state);
      if (typeof state.id === 'string' && state.id.length > 0) {
        addedEntityIds.push(state.id);
      }
      if (state.ai) aiApplied++;
      count++;
    }
    if (count > 0) {
      applied.entities = count;
      if (aiApplied > 0) applied.entityAi = aiApplied;
    }
  }
  if (aiLookup.entityAi) {
    const registeredIds = registeredProfileIds(aiLookup);
    for (const [entityId, ai] of Object.entries(aiLookup.entityAi)) {
      if (seenEntityIds.has(entityId)) continue;
      if (!isRecord(ai) || typeof ai.profileId !== 'string') continue;
      if (ai.profileId.length === 0 || !registeredIds.has(ai.profileId)) {
        const issue = makeUnresolvedAiIssue(
          `entityAi.${sanitizeDiagnosticText(entityId)}.profileId`,
          entityId,
          ai.profileId,
        );
        dropped.push({ path: issue.path, reason: 'needs-module-vocabulary', detail: issue.message });
        warnings.push(issue);
      }
    }
  }

  // --- placements (core-only) ---
  // WHERE the entities stand. Runs AFTER entities so the referent exists in the
  // store — a placement is a write to an EntityState the previous pass created,
  // not a second way to create one. Unconditional placements write target.zoneId
  // immediately; conditional placements (spawnCondition present) leave the entity
  // unplaced at tick 0 and stage a PendingEntitySpawnRecord onto
  // world.modules['world-spawns'] (v4.2.0 §2.2 / F-1c540a80).
  const placements = pack.placements ?? [];
  const placedOrStagedEntityIds = new Set<string>();
  if (!Array.isArray(placements)) {
    errors.push({ path: 'pack.placements', message: 'must be an array if provided.' });
  } else {
    let count = 0;
    for (let i = 0; i < placements.length; i++) {
      const rec = placements[i];
      const label = `placements[${i}](${sanitizeDiagnosticText(isRecord(rec) ? (rec.entityId ?? '?') : '?')})`;
      if (!options.prevalidated) {
        const r = validateEntityPlacementRecord(rec, label);
        if (r.errors.length > 0) {
          errors.push(...r.errors);
          continue;
        }
      }
      const { entityId, zoneId, spawnCondition } = rec as EntityPlacementRecord;

      const target = hasOwnKey(engine.store.state.entities, entityId)
        ? engine.store.state.entities[entityId]
        : undefined;
      if (!target) {
        errors.push({
          path: `${label}.entityId`,
          message:
            `no entity "${sanitizeDiagnosticText(entityId)}" in the booted world — a placement writes to an existing EntityState. ` +
            'Check the entity is in this pack\'s entities[] (or was registered by pack code).',
        });
        continue;
      }
      if (!hasOwnKey(engine.store.state.zones, zoneId)) {
        errors.push({
          path: `${label}.zoneId`,
          message:
            `no zone "${sanitizeDiagnosticText(zoneId)}" in the booted world — the entity would be placed nowhere, ` +
            'which is the exact gap placements exist to close.',
        });
        continue;
      }

      if (spawnCondition !== undefined) {
        stagedPendingEntities.push({
          id: `spawn:entity:${entityId}@${zoneId}`,
          entityId,
          zoneId,
          spawnCondition: cloneConditionSpec(spawnCondition),
          spawned: false,
        });
      } else {
        target.zoneId = zoneId;
      }
      placedOrStagedEntityIds.add(entityId);
      count++;
    }
    if (count > 0) applied.placements = count;
  }
  // Entities with no placement (neither immediately placed nor conditionally staged)
  // are named ONCE, with the count.
  if (addedEntityIds.length > 0) {
    const unplaced = addedEntityIds.filter(
      (id) => hasOwnKey(engine.store.state.entities, id) && !placedOrStagedEntityIds.has(id),
    );
    if (unplaced.length > 0) {
      const displayIds = unplaced.slice(0, 8).map((id) => sanitizeDiagnosticText(id)).join(', ');
      pushSliceAdvisory({
        path: 'pack.placements',
        message:
          `${unplaced.length} of ${addedEntityIds.length} converted entit${unplaced.length === 1 ? 'y has' : 'ies have'} no placement ` +
          `and stand${unplaced.length === 1 ? 's' : ''} nowhere: ${displayIds}` +
          `${unplaced.length > 8 ? `, +${unplaced.length - 8} more` : ''}. ` +
          'Add a `placements` entry per entity that should be somewhere.',
      });
    }
  }

  // --- identity stamp (F-67786a6c) ---
  // WHO the player is. Without this, `state.playerId` keeps WorldStore's
  // untouched default ('') and every player action hits engine.ts's ghost-actor
  // refusal ("unknown actor: state.playerId is not set") until a host hand-
  // stamps `engine.store.state.playerId` (and `locationId`) after this call
  // returns — which every starter today does, every time.
  //
  // Guarded to the exact unambiguous case, run AFTER the placements pass so a
  // placed player's EntityState.zoneId is already written (line ~718 above):
  // only fires on the store's untouched default (a host that already set its
  // own playerId before calling applyContentPack keeps it), and only when this
  // pack's just-applied entities contain EXACTLY one `type: 'player'` record.
  // Two or more is a genuine ambiguity — advised, never guessed, never flips
  // `ok`. Zero is not an ambiguity to report: most packs are overlays that
  // author no player at all, and an advisory that fires when there is nothing
  // to report is noise (the same reasoning the placements remainder advisory
  // above already applies) — so it stays silent, identical to today's
  // behavior. locationId is set only when the placements pass actually wrote a
  // zoneId for that entity; an unplaced player leaves locationId untouched
  // rather than guessing a zone.
  if (engine.store.state.playerId === '' && Array.isArray(entities)) {
    const playerBps = entities
      .filter(isRecord)
      .filter((e) => (e as EntityBlueprint).type === 'player') as EntityBlueprint[];
    if (playerBps.length === 1) {
      const playerId = playerBps[0].id;
      const stored = hasOwnKey(engine.store.state.entities, playerId)
        ? engine.store.state.entities[playerId]
        : undefined;
      // stored is undefined only if this blueprint failed validation above and
      // was never added — in that case `errors` already carries the reason;
      // nothing to stamp onto a world that never got the entity.
      if (stored) {
        engine.store.state.playerId = playerId;
        if (stored.zoneId !== undefined) {
          engine.store.state.locationId = stored.zoneId;
        }
      }
    } else if (playerBps.length > 1) {
      pushSliceAdvisory({
        path: 'pack.playerId',
        message:
          `${playerBps.length} entities declare type: 'player' (${playerBps.map((e) => sanitizeDiagnosticText(e.id)).join(', ')}) — ` +
          'cannot infer world.playerId from an ambiguous pack. Set engine.store.state.playerId explicitly.',
      });
    }
  }

  // --- items (core catalog + entity inventory already copied) ---
  // pack.items is no longer evaluated-not-mapped: inventory/equipment ids that
  // resolve against it already sit on EntityState (entityBlueprintToState +
  // retainResolvedItems). Count the catalog only when registration actually
  // wrote to state.modules (F-ff9b3c65).
  if (Array.isArray(pack.items) && pack.items.length > 0) {
    const registeredItems = registerItemCatalog(engine, pack.items, errors);
    if (registeredItems > 0) {
      applied.items = registeredItems;
    }
  }

  // --- itemPlacements (authored giveItem; F-1c540a80 deferred hidden/conditional staging) ---
  const itemPlacements = pack.itemPlacements ?? [];
  if (!Array.isArray(itemPlacements)) {
    errors.push({ path: 'pack.itemPlacements', message: 'must be an array if provided.' });
  } else {
    let count = 0;
    const itemSpawnIdCounts = new Map<string, number>();
    for (let i = 0; i < itemPlacements.length; i++) {
      const rec = itemPlacements[i];
      const label = `itemPlacements[${i}](${sanitizeDiagnosticText(isRecord(rec) ? (rec.itemId ?? '?') : '?')})`;
      if (!options.prevalidated) {
        const r = validateItemPlacementRecord(rec, label);
        if (r.errors.length > 0) {
          errors.push(...r.errors);
          continue;
        }
      }
      const {
        itemId,
        entityId,
        zoneId,
        containerId,
        quantity,
        slot,
        hidden,
        spawnCondition,
      } = rec as ItemPlacementRecord;
      if (itemCatalogIds.size > 0 && !itemCatalogIds.has(itemId)) {
        errors.push({
          path: `${label}.itemId`,
          message: `item "${sanitizeDiagnosticText(itemId)}" is not in pack.items — itemPlacements resolve against this pack's item catalog`,
        });
        continue;
      }
      const holder = hasOwnKey(engine.store.state.entities, entityId)
        ? engine.store.state.entities[entityId]
        : undefined;
      if (!holder) {
        errors.push({
          path: `${label}.entityId`,
          message:
            `no entity "${sanitizeDiagnosticText(entityId)}" in the booted world — itemPlacements give an item to an existing EntityState`,
        });
        continue;
      }
      if (hidden === true || spawnCondition !== undefined) {
        const normZoneId = typeof zoneId === 'string' && zoneId.length > 0 ? zoneId : undefined;
        const normContainerId = typeof containerId === 'string' && containerId.length > 0 ? containerId : undefined;
        const normSlot = typeof slot === 'string' && slot.length > 0 ? slot : undefined;
        const normQuantity =
          typeof quantity === 'number' && Number.isFinite(quantity) && quantity > 0
            ? Math.floor(quantity)
            : 1;
        const baseId = `spawn:item:${entityId}:${itemId}`;
        const occ = (itemSpawnIdCounts.get(baseId) ?? 0) + 1;
        itemSpawnIdCounts.set(baseId, occ);
        const spawnId = occ === 1 ? baseId : `${baseId}#${occ}`;
        stagedPendingItems.push({
          id: spawnId,
          itemId,
          ...(normZoneId !== undefined ? { zoneId: normZoneId } : {}),
          ...(normContainerId !== undefined ? { containerId: normContainerId } : {}),
          entityId,
          quantity: normQuantity,
          ...(normSlot !== undefined ? { slot: normSlot } : {}),
          ...(hidden === true ? { hidden: true } : {}),
          ...(spawnCondition !== undefined ? { spawnCondition: cloneConditionSpec(spawnCondition) } : {}),
          revealed: false,
        });
      } else {
        const inv = holder.inventory ?? [];
        if (!inv.includes(itemId)) {
          holder.inventory = [...inv, itemId];
        }
      }
      count++;
    }
    if (count > 0) applied.itemPlacements = count;
  }

  // Persist staged conditional entity & hidden/conditional item spawns into
  // world.modules['world-spawns'] ONLY when at least one deferred record exists
  // (omitted completely when empty so legacy pack hashes stay byte-identical).
  if (stagedPendingEntities.length > 0 || stagedPendingItems.length > 0) {
    mergeWorldSpawnsLedger(engine, stagedPendingEntities, stagedPendingItems);
  }

  // --- ruleProfiles (core WorldState, F-0987c369; merge semantics F-9930b9b6) ---
  // Overlay packs that omit the key keep copy-the-string (entityBlueprintToState
  // already wrote EntityState.ruleProfileId). When the map is present, MERGE it
  // onto the store — never replace, same as factions below (F-9930b9b6 — this
  // block used to wipe the store wholesale, the exact overlay-wipe failure mode
  // the factions fix beside it was written this wave to prevent) — so an
  // overlay pack layers over rule profiles a host already registered
  // (createGame code, or an earlier pack) rather than deleting them. A missing
  // id is dropped[] only — never flips ok. The unresolved check reads the
  // store AFTER the merge, so an entity's ruleProfileId resolves against
  // host-registered profiles too, not just the ones this specific pack
  // declared — the whole point of merging.
  if (pack.ruleProfiles !== undefined) {
    const cloned = cloneRuleProfiles(pack.ruleProfiles, dropped);
    if (cloned !== undefined) {
      const merged = { ...(isRecord(engine.store.state.ruleProfiles) ? engine.store.state.ruleProfiles : {}), ...cloned };
      engine.store.state.ruleProfiles = merged;
      applied.ruleProfiles = Object.keys(cloned).length;
      if (Array.isArray(entities)) {
        for (let i = 0; i < entities.length; i++) {
          const bp = entities[i];
          if (!isRecord(bp) || typeof bp.ruleProfileId !== 'string') continue;
          if (!Object.hasOwn(merged, bp.ruleProfileId)) {
            dropped.push({
              path: `entities[${i}](${idOf(bp)}).ruleProfileId`,
              reason: 'needs-module-vocabulary',
              detail:
                `unresolved ruleProfileId "${sanitizeDiagnosticText(bp.ruleProfileId)}" — pack.ruleProfiles (merged with any ` +
                'host-registered ruleProfiles) has no entry for this id. The pointer is copied; the registry ' +
                'is not. Dropped, not refused (does not flip applyContentPack.ok).',
            });
          }
        }
      }
    }
  }

  if (pack.factions !== undefined) {
    const cloned = cloneFactions(pack.factions, dropped);
    if (cloned !== undefined) {
      const existingFactions = isRecord(engine.store.state.factions) ? engine.store.state.factions : {};
      engine.store.state.factions = { ...existingFactions, ...cloned };
      applied.factions = Object.keys(cloned).length;
      if (Array.isArray(entities)) {
        for (let i = 0; i < entities.length; i++) {
          const bp = entities[i];
          if (!isRecord(bp) || typeof bp.faction !== 'string') continue;
          if (!hasOwnKey(engine.store.state.factions, bp.faction)) {
            dropped.push({
              path: `entities[${i}](${idOf(bp)}).faction`,
              reason: 'needs-module-vocabulary',
              detail:
                `unresolved faction "${sanitizeDiagnosticText(bp.faction)}" — pack.factions (merged with any host-registered ` +
                'factions) has no entry for this id. The pointer is copied; the registry is not. ' +
                'Dropped, not refused (does not flip applyContentPack.ok).',
            });
          }
        }
      }
    }
  }

  const districts = pack.districts;
  if (Array.isArray(districts)) {
    for (let i = 0; i < districts.length; i++) {
      const d = districts[i] as unknown;
      if (!isRecord(d) || typeof d.controllingFaction !== 'string') continue;
      if (!hasOwnKey(engine.store.state.factions, d.controllingFaction)) {
        dropped.push({
          path: `districts[${i}](${idOf(d)}).controllingFaction`,
          reason: 'needs-module-vocabulary',
          detail:
            `unresolved faction "${sanitizeDiagnosticText(d.controllingFaction)}" — pack.factions (merged with any host-registered ` +
            'factions) has no entry for this id. The pointer is copied; the registry is not. ' +
            'Dropped, not refused (does not flip applyContentPack.ok).',
        });
      }
    }
  }

  // --- module-owned channels (injected) ---
  // First-wins on duplicate keys, with an advisory — last-wins silently
  // dropped the first handler (F-f7358f53).
  const byKey = new Map<string, IntakeChannel>();
  for (const ch of options.channels ?? []) {
    if (byKey.has(ch.key)) {
      const safeKey = sanitizeDiagnosticText(ch.key);
      advisories.push({
        path: `channels.${safeKey}`,
        message:
          `duplicate intake channel key "${safeKey}" — channel keys must be unique; ` +
          'the first channel for this key is used and later copies are ignored. ' +
          'Rename one of the copies or drop the duplicate.',
      });
      continue;
    }
    byKey.set(ch.key, ch);
  }

  const raw = pack as unknown as Record<string, unknown>;
  let channelThrew = false;
  const appliedChannels: IntakeChannel[] = [];

  // Optional dry-run channel validation before mutating external module registries (F-72ad1409, F-98e0793d).
  const failedChannelKeys = new Set<string>();
  for (const key of MODULE_INTAKE_KEYS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    const channel = byKey.get(key);
    if (!channel || typeof channel.validate !== 'function') continue;
    try {
      const validationErrors = channel.validate(engine, raw[key]);
      if (validationErrors.length > 0) {
        errors.push(...validationErrors);
        failedChannelKeys.add(key);
      }
    } catch (err) {
      channelThrew = true;
      const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 200);
      errors.push({
        path: `pack.${key}`,
        message:
          `intake channel "${key}" validate() threw: ${reason} — wrap channel.validate so garbage in this collection ` +
          'becomes a structured error, not a raw throw. The pack was not applied (rolled back).',
      });
      break;
    }
  }

  // Skip running mutating module channels if atomic mode already recorded errors,
  // and always skip any channel whose own validate() returned blocking errors (F-98e0793d).
  const skipChannelsForAtomicRollback = atomic && (errors.length > 0 || failedChannelKeys.size > 0);
  if (!channelThrew && !skipChannelsForAtomicRollback) {
    for (const key of MODULE_INTAKE_KEYS) {
      if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
      if (failedChannelKeys.has(key)) continue;
      const channel = byKey.get(key);
      if (!channel) {
        if (consumedKeys.has(key)) {
          consumedByHostSet.add(key);
          continue;
        }
        pushSliceAdvisory({
          path: `pack.${key}`,
          message:
            `no intake channel supplied for "${key}" — the data was NOT applied. ` +
            `Pass createStandardChannels() from @ai-rpg-engine/modules, or a channel with key "${key}".`,
        });
        continue;
      }
      let report: ChannelReport;
      try {
        report = channel.apply(engine, raw[key]);
      } catch (err) {
        channelThrew = true;
        const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 200);
        errors.push({
          path: `pack.${key}`,
          message:
            `intake channel "${key}" threw: ${reason} — wrap channel.apply so garbage in this collection ` +
            'becomes a structured error, not a raw throw. The pack was not applied (rolled back).',
        });
        break;
      }
      appliedChannels.push(channel);
      if (report.errors?.length) errors.push(...report.errors);
      if (report.dropped?.length) dropped.push(...report.dropped);
      if (report.applied > 0) applied[key] = report.applied;
    }
  }

  const rollbackChannels = (): boolean => {
    let failed = false;
    for (let i = appliedChannels.length - 1; i >= 0; i--) {
      const ch = appliedChannels[i];
      try {
        ch.rollback?.(engine);
      } catch (err) {
        failed = true;
        const safeKey = sanitizeDiagnosticText(ch.key);
        const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 200);
        errors.push({
          path: `pack.${safeKey}`,
          code: 'channel_rollback_failed',
          message:
            `intake channel "${safeKey}" rollback() threw: ${reason} — external module registry may remain partially mutated`,
        });
      }
    }
    return failed;
  };

  let digestRefused = false;
  if (!channelThrew) {
    try {
      validateJsonState(engine.store.state);
    } catch (err) {
      if (err instanceof StateDigestError) {
        digestRefused = true;
        errors.push({
          path: err.path,
          code: err.code,
          message: err.message,
        });
      } else {
        rollbackChannels();
        rollbackWorldState();
        throw err;
      }
    }
  }

  const didRollback = channelThrew || digestRefused || (atomic && errors.length > 0);
  if (didRollback) {
    const channelRollbackFailed = rollbackChannels();
    rollbackWorldState();
    dropped.length = 0;
    warnings.length = 0;
    if (rejectedWarnings.length > 0) {
      warnings.push(...rejectedWarnings);
    }
    if (sliceAdvisories.size > 0) {
      const kept = advisories.filter((a) => !sliceAdvisories.has(a));
      advisories.length = 0;
      advisories.push(...kept);
    }
    advisories.push({
      path: 'pack',
      code: 'ATOMIC_ROLLBACK',
      message: channelRollbackFailed
        ? 'atomic rollback reverted world state mutations, but one or more external intake channel rollbacks failed ' +
          '(external module registries may remain partially mutated); ' +
          'dropped entries, warnings, and slice advisories from reverted slices were cleared. ' +
          'Inspect the channel_rollback_failed error(s) above and fix the reported errors or pass { atomic: false } to allow partial application.'
        : 'atomic rollback reverted all world mutations (no state was persisted); ' +
          'dropped entries, warnings, and slice advisories from reverted slices were cleared. ' +
          'Fix the reported errors or pass { atomic: false } to allow partial application.',
    });
  }

  // Any channel supplied for a key the pack does not carry is worth saying —
  // silence there is how a consumer discovers a typo six hours later.
  for (const ch of options.channels ?? []) {
    if (!(MODULE_INTAKE_KEYS as readonly string[]).includes(ch.key)) {
      const safeKey = sanitizeDiagnosticText(ch.key);
      advisories.push({
        path: `channels.${safeKey}`,
        message:
          `channel key "${safeKey}" is not a recognised module-intake key ` +
          `(${MODULE_INTAKE_KEYS.join(', ')}) — it will never be consulted.`,
      });
    }
  }

  if (!didRollback) {
    // --- keys examined and deliberately not carried ---
    //
    // ⚠ These are DECLARED in `ALLOWED_PACK_KEYS` so a real forge export loads, and they
    // must therefore be REPORTED, or declaring them would have converted a loud refusal
    // into a silent acceptance — the exact silent-pass the gate replaced. C4 made both
    // mistakes in order: first the gate refused an ordinary export, then declaring the keys
    // swallowed them without a word.
    for (const [key, detail] of Object.entries(EVALUATED_NOT_MAPPED_KEYS)) {
      if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
      if (consumedKeys.has(key)) {
        consumedByHostSet.add(key);
        continue;
      }
      dropped.push({ path: `pack.${key}`, reason: 'evaluated-not-mapped', detail });
    }

    // --- session-scoped keys ---
    // Real content, correctly shaped, and NOT applicable to a running world.
    // Reported unless the caller explicitly acknowledged them via
    // `sessionKeysHandled` or `consumedKeys` (F-73ec5bad).
    for (const key of SESSION_SCOPED_KEYS) {
      if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
      if (options.sessionKeysHandled === true || consumedKeys.has(key)) {
        consumedByHostSet.add(key);
        continue;
      }
      dropped.push({
        path: `pack.${key}`,
        reason: 'session-scoped',
        detail:
          key === 'progressionTrees'
            ? 'progression-core closure-captures its tree Map at construction (progression-core.ts:70-72) and never ' +
              'reads trees from world state — a post-boot write cannot reach it. Read it with extractSessionContent() ' +
              'and pass it to createProgressionCore({ trees }).'
            : key === 'buildCatalog'
              ? 'the build catalog is consumed by character creation before a session runs, not by any world reader. ' +
                'Read it with extractSessionContent() and hand it to the character builder.'
              : key === 'ruleset'
                ? 'the pack ruleset is bound at Engine construction (and by loadContent against abilities/statuses). ' +
                  'A post-boot write cannot swap the host ruleset. Read it with extractSessionContent() / PackEntry.ruleset.'
                : 'chargen archetypes/backgrounds belong with the build catalog — consumed by character creation before a session runs, not by any world reader. ' +
                  'Read them with extractSessionContent() and hand them to the character builder.',
      });
    }

    // --- keys this seam knowingly does not route ---
    // Declared by ContentPack, real content, and with no runtime route today.
    // Named unless the caller already wired them and passed `consumedKeys` (F-73ec5bad).
    for (const [key, detail] of UNROUTED_DECLARED_KEYS) {
      if (!Object.hasOwn(raw, key)) continue;
      const v = raw[key];
      if (v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      if (consumedKeys.has(key)) {
        consumedByHostSet.add(key);
        continue;
      }
      dropped.push({ path: `pack.${key}`, reason: 'needs-module-vocabulary', detail });
    }
  }

  const consumedByHost = !didRollback ? [...consumedByHostSet].sort() : [];

  return {
    ok: errors.length === 0,
    ...(gateResult ? { gate: gateResult } : {}),
    applied,
    dropped,
    errors,
    warnings,
    advisories,
    ...(consumedByHost.length > 0 ? { consumedByHost } : {}),
  };
}

// --- The session-scoped seam ----------------------------------------------

/**
 * Content a pack or host consumes BEFORE a world exists — the honest home for
 * the two keys {@link MODULE_INTAKE_KEYS} could not take.
 *
 * `applyContentPack` writes into a booted world. These two are read at
 * construction time and handed to the things that close over them:
 *
 * JSON-pack boot recipe (F-82b17cb3 / F-5b62643f / F-c9309691): extractSessionContent →
 * construct modules from the bag → applyContentPack({ profiles, channels }).
 * applyContentPack stays UNROUTED for dialogues/quests/abilities/statuses
 * (those modules freeze their registries at construction). items also live
 * here so a host can hand them to createEquipmentCore; apply still resolves
 * entity inventory/equipment against pack.items. districts / encounterAnchors
 * / hazardDefinitions are construction-time slices AND module-intake keys —
 * inject createStandardChannels() so apply still routes encounterAnchors /
 * hazardDefinitions via channels (do not auto-inject; do not import
 * @ai-rpg-engine/modules into this package). `manifest` (F-df51e0bf) is
 * lifted here too and belongs in the `new Engine()` call below —
 * `EngineOptions.manifest` is REQUIRED with no default, so a recipe that
 * omits it is missing a required constructor argument, not just skipping an
 * optional one.
 *
 * ⚠ F-c9309691 — the recipe below does NOT call `buildWorldStack()`. The
 * documented recipe used to (`...buildWorldStack({ quests: session.quests ??
 * [], districts: session.districts ?? [] }).modules`) and could not
 * construct, two independent ways: (1) `WorldStackConfig.quests` is a
 * {@link QuestCoreConfig}-shaped object (`{ gameId, quests }`), never a bare
 * array — `session.quests ?? []` is truthy even when empty (`[]` is truthy in
 * JS), so `buildWorldStack`'s own `if (config.quests)` guard always fired and
 * handed a bare array straight to `createQuestCore`, which reads
 * `config.quests` off it (`undefined`) and throws iterating it, quest content
 * or not; (2) `buildWorldStack`'s faction-cognition / rumor-propagation /
 * belief-provenance modules require `cognition-core` and `perception-filter`
 * registered BEFORE the stack (world-stack.ts's own file-header contract),
 * and this seam has no host UI to wire perception through. The list below
 * mirrors `@ai-rpg-engine/ollama`'s `loadPlayableModules` instead — the
 * engine's own tested minimal playable stack — proven end-to-end in
 * packages/starter-fantasy/src/json-boot-recipe.test.ts:
 *
 * ```ts
 * import {
 *   traversalCore, statusCore, combatCore, inventoryCore,
 *   createCognitionCore, createEnvironmentCore, createDistrictCore,
 *   createEncounterSpawn, createQuestCore, createDialogueCore,
 *   createAbilityCore, createProgressionCore, createWorldTick,
 *   createStandardChannels, registerStatusDefinitions, applyStatus, removeStatus,
 * } from '@ai-rpg-engine/modules';
 * import { createEquipmentCore } from '@ai-rpg-engine/equipment';
 *
 * const session = extractSessionContent(pack);
 * const gameId = (session.manifest as { id?: string } | undefined)?.id ?? hostManifest.id;
 * registerStatusDefinitions(session.statuses ?? []);
 * const engine = new Engine({
 *   manifest: session.manifest ?? hostManifest,
 *   ruleset: session.ruleset ?? hostRuleset,
 *   modules: [
 *     traversalCore,
 *     statusCore,
 *     // Presence-gated, NOT length-gated (contrast quests below): an
 *     // authored `abilities: []` still constructs the module — matches
 *     // loadPlayableModules's own Array.isArray guard.
 *     ...(session.abilities ? [createAbilityCore({ abilities: session.abilities })] : []),
 *     combatCore,
 *     inventoryCore,
 *     createCognitionCore(),
 *     createEnvironmentCore(),
 *     createDistrictCore({ districts: session.districts ?? [] }),
 *     createEncounterSpawn({ gameId, encounters: [], entityTemplates: [], zoneTables: {} }),
 *     // Length-gated, NOT presence-gated: QuestCoreConfig is { gameId,
 *     // quests }, never a bare array, and an empty array must not construct
 *     // the module (see the ⚠ note above — this guard IS the fix).
 *     ...(session.quests && session.quests.length > 0
 *       ? [createQuestCore({ gameId, quests: session.quests })]
 *       : []),
 *     ...(session.dialogues && session.dialogues.length > 0
 *       ? [createDialogueCore(session.dialogues)]
 *       : []),
 *     createProgressionCore({ trees: session.progressionTrees ?? [] }),
 *     createWorldTick(),
 *     // Optional: only when the pack authors an item catalog.
 *     // EquipmentCoreConfig REQUIRES both `catalog` AND `statuses` (neither
 *     // is `?` — equipment-core.ts:746-751, EquipmentStatusOps); `statuses`
 *     // is the same { registerDefinitions, apply, remove } triple every
 *     // starter wires from this engine build's own module ops (see e.g.
 *     // starter-fantasy/src/setup.ts).
 *     ...(session.items
 *       ? [createEquipmentCore({
 *           catalog: { items: session.items },
 *           statuses: { registerDefinitions: registerStatusDefinitions, apply: applyStatus, remove: removeStatus },
 *         })]
 *       : []),
 *   ],
 * });
 * applyContentPack(engine, pack, {
 *   profiles,
 *   channels: createStandardChannels(),
 *   consumedKeys: consumedKeysFromSession(session),
 * });
 * ```
 *
 * `applyContentPack` in that last line also stamps `world.playerId` (and
 * `world.locationId`, when placed) the moment the pack's own `entities[]`
 * contains EXACTLY one `type: 'player'` record and the store still carries
 * WorldStore's untouched default (F-67786a6c — see the identity-stamp block
 * right after the placements pass, above). This recipe needs no separate
 * `engine.store.state.playerId = ...` line for the common one-player pack; a
 * host that already set its own playerId, or a pack declaring zero or several
 * `type: 'player'` entities, is left untouched (the ambiguous case is an
 * advisory, never a guess).
 *
 * Deliberately untyped beyond `unknown[]`/`unknown`: `BuildCatalog` lives in
 * @ai-rpg-engine/character-creation and `ProgressionTreeDefinition` in this
 * package's own schema surface, but validating either here would drag
 * construction-time policy into a wire-shaped module. The caller owns the cast
 * and the validation (`validateBuildCatalog` is exported alongside this).
 */
export type SessionContent = {
  /** Present only if the pack carried the key. */
  buildCatalog?: unknown;
  /** Present only if the pack carried the key. */
  progressionTrees?: unknown[];
  /** Chargen kits — same session as buildCatalog. Present only if the pack carried the key. */
  archetypes?: unknown[];
  /** Chargen kits — same session as buildCatalog. Present only if the pack carried the key. */
  backgrounds?: unknown[];
  /**
   * Pack-authored GameManifest (F-df51e0bf). Present only if the pack carried
   * the key. `EngineOptions.manifest` is REQUIRED with no default — bind this
   * at Engine construction (`manifest: session.manifest ?? hostManifest`), the
   * same way `ruleset` binds below.
   */
  manifest?: unknown;
  /**
   * Pack-authored RulesetDefinition. Present only if the pack carried the key.
   * Bind it at Engine construction; loadContent already validated it.
   */
  ruleset?: unknown;
  /** Dialogue trees for createDialogueCore. Present only if the pack carried the key. */
  dialogues?: unknown[];
  /** Quest definitions for buildWorldStack({ quests }). Present only if the pack carried the key. */
  quests?: unknown[];
  /** Ability definitions for createAbilityCore. Present only if the pack carried the key. */
  abilities?: unknown[];
  /** Status definitions for registerStatusDefinitions. Present only if the pack carried the key. */
  statuses?: unknown[];
  /** Item catalog for createEquipmentCore({ catalog: { items } }). Present only if the pack carried the key. */
  items?: unknown[];
  /**
   * District topology for buildWorldStack({ districts }). Present only if the
   * pack carried the key. applyContentPack still routes this via an injected
   * channel — extract here so a JSON host can construct district-core without
   * importing the pack's named `districts` export.
   */
  districts?: unknown[];
  /**
   * Per-zone spawn sets. Present only if the pack carried the key. Construction
   * bag for hosts that seed encounter-spawn; apply still needs a channel.
   */
  encounterAnchors?: unknown[];
  /**
   * Typed hazard records. Present only if the pack carried the key. Construction
   * bag for hosts that seed the interpreter; apply still needs a channel.
   */
  hazardDefinitions?: unknown[];
  /**
   * Session/chargen player template metadata (F-a8f6b8b9). Present only if the
   * pack carried the key as a plain object.
   */
  playerTemplate?: Record<string, unknown>;
  /**
   * Initial spawn point records for host/session setup (F-a8f6b8b9). Present
   * only if the pack carried the key as an array.
   */
  spawnPoints?: unknown[];
  /** Keys found but unusable, with the reason — never silently omitted. */
  advisories: ValidationError[];
};

/**
 * Structural GameManifest check (F-2f4bfcdf), mirrored from pack-registry's
 * discover.ts `isManifest()` (id/title/version/engineVersion/ruleset all
 * present as the right primitive type — id additionally non-empty — and
 * modules an array) so a structurally incomplete session.manifest degrades
 * to an advisory here the same way it already does on the catalog/listing
 * path, instead of being handed straight into `new Engine({ manifest:
 * session.manifest, ... })` below — EngineOptions.manifest is REQUIRED, and
 * WorldStore's constructor does `gameId: options.manifest.id` with no
 * validation of its own (packages/core/src/world.ts), silently producing
 * `world.meta.gameId = undefined` threaded through every gameId-keyed
 * registry otherwise.
 *
 * content-schema must not import @ai-rpg-engine/pack-registry (this package
 * sits BELOW it in the layering), so the check is duplicated here rather than
 * imported. Diff against pack-registry/src/discover.ts's isManifest() when
 * either changes — same fields, same rules, kept in lockstep by this comment
 * on both sides.
 */
function isManifestShape(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v.id === 'string' && v.id.length > 0 &&
    typeof v.title === 'string' && v.title.trim().length > 0 &&
    typeof v.version === 'string' &&
    typeof v.engineVersion === 'string' &&
    typeof v.ruleset === 'string' &&
    Array.isArray(v.modules)
  );
}

export function extractSessionContent(pack: ContentPack): SessionContent {
  if (!isRecord(pack)) {
    return {
      advisories: [
        {
          path: 'pack',
          message: 'content pack must be a plain object',
        },
      ],
    };
  }
  const raw = pack as unknown as Record<string, unknown>;
  const advisories: ValidationError[] = [];
  const out: SessionContent = { advisories };

  if (raw.buildCatalog !== undefined) {
    if (raw.buildCatalog === null || typeof raw.buildCatalog !== 'object' || Array.isArray(raw.buildCatalog)) {
      advisories.push({
        path: 'pack.buildCatalog',
        message: 'must be an object ({ archetypes, backgrounds, ... }) — skipped.',
      });
    } else {
      out.buildCatalog = raw.buildCatalog;
    }
  }

  if (raw.progressionTrees !== undefined) {
    if (!Array.isArray(raw.progressionTrees)) {
      advisories.push({
        path: 'pack.progressionTrees',
        message: 'must be an array of ProgressionTreeDefinition — skipped.',
      });
    } else {
      out.progressionTrees = raw.progressionTrees;
    }
  }

  if (raw.archetypes !== undefined) {
    if (!Array.isArray(raw.archetypes)) {
      advisories.push({
        path: 'pack.archetypes',
        message: 'must be an array of chargen archetypes — skipped.',
      });
    } else {
      out.archetypes = raw.archetypes;
    }
  }

  if (raw.backgrounds !== undefined) {
    if (!Array.isArray(raw.backgrounds)) {
      advisories.push({
        path: 'pack.backgrounds',
        message: 'must be an array of chargen backgrounds — skipped.',
      });
    } else {
      out.backgrounds = raw.backgrounds;
    }
  }

  if (raw.ruleset !== undefined) {
    if (raw.ruleset === null || typeof raw.ruleset !== 'object' || Array.isArray(raw.ruleset)) {
      advisories.push({
        path: 'pack.ruleset',
        message: 'must be a RulesetDefinition object — skipped.',
      });
    } else {
      out.ruleset = raw.ruleset;
    }
  }

  // F-df51e0bf: EngineOptions.manifest is REQUIRED with no default. Lifted the
  // identical advisory-skip shape as ruleset just above.
  //
  // F-2f4bfcdf: the shape check is the full GameManifest structural check
  // (isManifestShape, mirroring pack-registry's isManifest()), not merely
  // isRecord — every OTHER branch in this function enforces its own shape
  // (buildCatalog/progressionTrees/archetypes/backgrounds/ruleset above) and
  // manifest guards a REQUIRED Engine constructor argument, so it must be at
  // least as strict, not the shallowest check in the group.
  if (raw.manifest !== undefined) {
    if (!isManifestShape(raw.manifest)) {
      advisories.push({
        path: 'pack.manifest',
        message: 'must be a GameManifest object — skipped.',
      });
    } else {
      out.manifest = raw.manifest;
    }
  }

  liftSessionArray(raw, 'dialogues', 'must be an array of DialogueDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'quests', 'must be an array of QuestDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'abilities', 'must be an array of AbilityDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'statuses', 'must be an array of StatusDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'items', 'must be an array of ItemDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'districts', 'must be an array of DistrictDefinition — skipped.', out, advisories);
  liftSessionArray(raw, 'encounterAnchors', 'must be an array of EncounterAnchorRecord — skipped.', out, advisories);
  liftSessionArray(raw, 'hazardDefinitions', 'must be an array of HazardSpec — skipped.', out, advisories);

  // F-a8f6b8b9: lift session-scoped playerTemplate and spawnPoints so hosts
  // (e.g. bootContentPack) can wire them and pass consumedKeysFromSession(session).
  if (raw.playerTemplate !== undefined) {
    if (!isRecord(raw.playerTemplate)) {
      advisories.push({
        path: 'pack.playerTemplate',
        message: 'must be a plain object — skipped.',
      });
    } else {
      out.playerTemplate = raw.playerTemplate;
    }
  }
  liftSessionArray(raw, 'spawnPoints', 'must be an array of spawn points — skipped.', out, advisories);

  return out;
}

/**
 * Collect the set of content keys extracted into a {@link SessionContent} bag,
 * ready to pass as `ApplyContentPackOptions.consumedKeys` so `applyContentPack`
 * does not emit false-positive `dropped[]` notices for keys the host already
 * wired at construction time (F-73ec5bad).
 */
export function consumedKeysFromSession(session: SessionContent): Set<string> {
  const keys = new Set<string>();
  for (const [k, v] of Object.entries(session)) {
    if (k === 'advisories' || v === undefined) continue;
    keys.add(k);
  }
  return keys;
}

type SessionArrayKey =
  | 'dialogues'
  | 'quests'
  | 'abilities'
  | 'statuses'
  | 'items'
  | 'districts'
  | 'encounterAnchors'
  | 'hazardDefinitions'
  | 'spawnPoints';

function liftSessionArray(
  raw: Record<string, unknown>,
  key: SessionArrayKey,
  message: string,
  out: SessionContent,
  advisories: ValidationError[],
): void {
  if (raw[key] === undefined) return;
  if (!Array.isArray(raw[key])) {
    advisories.push({ path: `pack.${key}`, message });
    return;
  }
  out[key] = raw[key] as unknown[];
}

/**
 * `ContentPack` keys that are genuinely declared and validated, carry real
 * content, and still have no route into a world at this rung. Each is named in
 * the result so an author is never told "applied" about a pack half of which
 * went nowhere.
 */
export const UNROUTED_DECLARED_KEYS: ReadonlyArray<readonly [string, string]> = [
  [
    'dialogues',
    'dialogue trees are registered when constructing dialogue-core rather than via post-boot world state. ' +
      'Read session.dialogues with extractSessionContent(pack), pass them to createDialogueCore(session.dialogues), ' +
      'and pass consumedKeys: consumedKeysFromSession(session) to applyContentPack() to suppress this notice.',
  ],
  [
    'quests',
    'quest definitions are registered when constructing quest-core rather than via post-boot world state. ' +
      'Read session.quests with extractSessionContent(pack), pass them to createQuestCore({ gameId, quests: session.quests }), ' +
      'and pass consumedKeys: consumedKeysFromSession(session) to applyContentPack() to suppress this notice.',
  ],
  [
    'abilities',
    'ability definitions are registered when constructing ability-core rather than via post-boot world state. ' +
      'Read session.abilities with extractSessionContent(pack), pass them to createAbilityCore({ abilities: session.abilities }), ' +
      'and pass consumedKeys: consumedKeysFromSession(session) to applyContentPack() to suppress this notice.',
  ],
  [
    'statuses',
    'status definitions are registered via registerStatusDefinitions() before combat/status evaluation rather than via post-boot world state. ' +
      'Read session.statuses with extractSessionContent(pack), pass them to registerStatusDefinitions(session.statuses), ' +
      'and pass consumedKeys: consumedKeysFromSession(session) to applyContentPack() to suppress this notice.',
  ],
  [
    'verbs',
    'verb definitions are declared on the pack RulesetDefinition and wired by engine modules at startup rather than via post-boot world state. ' +
      'Read session.ruleset with extractSessionContent(pack) for Engine construction, or pass consumedKeys if your host already handles pack.verbs.',
  ],
  [
    'itemUseEffects',
    'item use effects carry executable `use` callbacks (code, not JSON data) and must be wired during host/module setup rather than post-boot world state. ' +
      'Register item use handlers in createGame(), or pass consumedKeys if your host already handles pack.itemUseEffects.',
  ],
];

function idOf(v: unknown): string {
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const id = (v as Record<string, unknown>).id;
    if (typeof id === 'string') return sanitizeDiagnosticText(id);
  }
  return '?';
}

function itemIdsFromPack(pack: ContentPack): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(pack.items)) return ids;
  for (const item of pack.items) {
    if (isRecord(item) && typeof item.id === 'string') ids.add(item.id);
  }
  return ids;
}

/**
 * Clone pack.ruleProfiles onto a WorldState-shaped map. Malformed entries
 * land in dropped[] — never throw, never flip applyContentPack.ok. Only
 * statMapping is copied (formulaOverrides reserved).
 */
function cloneRuleProfiles(
  raw: unknown,
  dropped: DroppedField[],
): Record<string, PackRuleProfile> | undefined {
  if (!isRecord(raw)) {
    dropped.push({
      path: 'pack.ruleProfiles',
      reason: 'needs-module-vocabulary',
      detail:
        'must be a Record of { statMapping: { attack, precision, resolve } } — skipped. ' +
        'Dropped, not refused (does not flip applyContentPack.ok).',
    });
    return undefined;
  }
  const out: Record<string, PackRuleProfile> = {};
  for (const [id, rec] of Object.entries(raw)) {
    if (DANGEROUS_KEYS.has(id)) {
      dropped.push({
        path: `pack.ruleProfiles.${sanitizeDiagnosticText(id)}`,
        reason: 'needs-module-vocabulary',
        detail: `refused disallowed prototype key "${sanitizeDiagnosticText(id)}" in pack.ruleProfiles.`,
      });
      continue;
    }
    const mapping = isRecord(rec) ? rec.statMapping : undefined;
    if (
      !isRecord(mapping) ||
      typeof mapping.attack !== 'string' || mapping.attack.length === 0 ||
      typeof mapping.precision !== 'string' || mapping.precision.length === 0 ||
      typeof mapping.resolve !== 'string' || mapping.resolve.length === 0
    ) {
      const safeId = sanitizeDiagnosticText(id);
      dropped.push({
        path: `pack.ruleProfiles.${safeId}`,
        reason: 'needs-module-vocabulary',
        detail:
          `unresolved ruleProfile "${safeId}" — expected { statMapping: { attack, precision, resolve } }. ` +
          'Dropped, not refused (does not flip applyContentPack.ok).',
      });
      continue;
    }
    out[id] = {
      statMapping: {
        attack: mapping.attack,
        precision: mapping.precision,
        resolve: mapping.resolve,
      },
    };
  }
  return out;
}

/**
 * Clone pack.factions onto a WorldState-shaped map. Malformed entries land in
 * dropped[] — never throw, never flip applyContentPack.ok. Mirrors
 * cloneRuleProfiles exactly: an authoring mistake here degrades to "this one
 * faction did not resolve", never to a refused pack.
 */
function cloneFactions(
  raw: unknown,
  dropped: DroppedField[],
): Record<string, PackFactionRecord> | undefined {
  if (!isRecord(raw)) {
    dropped.push({
      path: 'pack.factions',
      reason: 'needs-module-vocabulary',
      detail:
        'must be a Record of { id, name, reputation, disposition } — skipped. ' +
        'Dropped, not refused (does not flip applyContentPack.ok).',
    });
    return undefined;
  }
  const out: Record<string, PackFactionRecord> = {};
  for (const [id, rec] of Object.entries(raw)) {
    if (DANGEROUS_KEYS.has(id)) {
      dropped.push({
        path: `pack.factions.${sanitizeDiagnosticText(id)}`,
        reason: 'needs-module-vocabulary',
        detail: `refused disallowed prototype key "${sanitizeDiagnosticText(id)}" in pack.factions.`,
      });
      continue;
    }
    if (
      !isRecord(rec) ||
      typeof rec.id !== 'string' || rec.id.length === 0 ||
      typeof rec.name !== 'string' || rec.name.length === 0 ||
      typeof rec.reputation !== 'number' || !Number.isFinite(rec.reputation) ||
      typeof rec.disposition !== 'string' || rec.disposition.length === 0
    ) {
      const safeId = sanitizeDiagnosticText(id);
      dropped.push({
        path: `pack.factions.${safeId}`,
        reason: 'needs-module-vocabulary',
        detail:
          `unresolved faction "${safeId}" — expected { id, name, reputation (finite), disposition }. ` +
          'Dropped, not refused (does not flip applyContentPack.ok).',
      });
      continue;
    }
    if (rec.id !== id) {
      const safeKey = sanitizeDiagnosticText(id);
      const safeRecId = sanitizeDiagnosticText(rec.id);
      dropped.push({
        path: `pack.factions.${safeKey}.id`,
        reason: 'needs-module-vocabulary',
        detail:
          `faction record id "${safeRecId}" does not match map key "${safeKey}". ` +
          'Dropped, not refused (does not flip applyContentPack.ok).',
      });
      continue;
    }
    out[id] = {
      id: rec.id,
      name: rec.name,
      reputation: rec.reputation,
      disposition: rec.disposition,
    };
  }
  return out;
}

/**
 * Content-owned seed of WorldState.factions from an authored FactionMembership
 * roster (F-749aba8e). Same list that feeds faction-cognition / defeat-fallout
 * — not a third list. First-wins: a host-registered or pack.factions record
 * is left alone. Defaults when the row omits the optional fields: name=
 * factionId, reputation=0, disposition='neutral'.
 *
 * Call this from createGame after Engine construction (and after
 * applyContentPack when the pack also authors pack.factions) so the registry
 * fills even if modules has not yet hydrated membership onto WorldState.
 */
export function seedWorldFactionsFromMembership(
  world: { factions: Record<string, PackFactionRecord> },
  rows: readonly Pick<AuthoredFactionMembership, 'factionId' | 'name' | 'reputation' | 'disposition'>[],
): void {
  if (!isRecord(world) || !isRecord(world.factions) || !Array.isArray(rows)) return;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (typeof row.factionId !== 'string' || row.factionId.length === 0) continue;
    if (DANGEROUS_KEYS.has(row.factionId)) continue;
    if (Object.hasOwn(world.factions, row.factionId)) continue;
    world.factions[row.factionId] = {
      id: row.factionId,
      name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.factionId,
      reputation:
        typeof row.reputation === 'number' && Number.isFinite(row.reputation) ? row.reputation : 0,
      disposition:
        typeof row.disposition === 'string' && row.disposition.length > 0
          ? row.disposition
          : 'neutral',
    };
  }
}

/**
 * Keep inventory/equipment ids that resolve against pack.items. When the pack
 * has no catalog, ids stay as copied (they may be granted by pack code).
 * Unresolved names against a present catalog are structured errors.
 */
function retainResolvedItems(
  state: EntityState,
  bp: EntityBlueprint,
  catalog: Set<string>,
  errors: ValidationError[],
  label: string,
): void {
  if (catalog.size === 0) return;
  if (Array.isArray(bp.inventory)) {
    const kept: string[] = [];
    for (const id of bp.inventory) {
      if (catalog.has(id)) kept.push(id);
      else {
        errors.push({
          path: `${label}.inventory`,
          message: `item "${sanitizeDiagnosticText(id)}" is not in pack.items — inventory ids must resolve against the pack catalog`,
        });
      }
    }
    state.inventory = kept;
  }
  if (bp.equipment !== undefined && isRecord(bp.equipment)) {
    const kept: Record<string, string | null> = {};
    for (const [slot, item] of Object.entries(bp.equipment)) {
      if (DANGEROUS_KEYS.has(slot)) continue;
      if (typeof item !== 'string') continue;
      if (catalog.has(item)) kept[slot] = item;
      else {
        errors.push({
          path: `${label}.equipment.${sanitizeDiagnosticText(slot)}`,
          message: `item "${sanitizeDiagnosticText(item)}" is not in pack.items — equipment ids must resolve against the pack catalog`,
        });
      }
    }
    state.equipment = kept;
  }
}

class CyclicItemValueError extends Error {
  readonly itemPath: string;
  constructor(itemPath: string) {
    super(
      `circular reference detected in item catalog at ${itemPath} — item definitions must be acyclic JSON-compatible values`,
    );
    this.name = 'CyclicItemValueError';
    this.itemPath = itemPath;
  }
}

function deepCloneItemValue<T>(
  v: T,
  seen: WeakSet<object> = new WeakSet(),
  itemPath = 'pack.items',
): T {
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v as object)) {
    throw new CyclicItemValueError(itemPath);
  }
  seen.add(v as object);
  try {
    if (Array.isArray(v)) {
      return v.map((el, idx) => deepCloneItemValue(el, seen, `${itemPath}[${idx}]`)) as unknown as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      out[k] = deepCloneItemValue(val, seen, `${itemPath}.${sanitizeDiagnosticText(k)}`);
    }
    return out as T;
  } finally {
    seen.delete(v as object);
  }
}

/**
 * Stash the item catalog on world.modules so later hosts can read it without a parallel type.
 * Deep-clones item records and merges onto existing items by id (overlay semantics; F-ff9b3c65).
 * Returns the number of valid pack items actually written (0 when state.modules is unavailable
 * or a cyclic item record fails cloning).
 */
function registerItemCatalog(
  engine: Engine,
  items: NonNullable<ContentPack['items']>,
  errors: ValidationError[],
): number {
  const modules = engine.store.state.modules;
  if (!isRecord(modules)) return 0;

  const existingRaw = Array.isArray(modules['content-pack-items'])
    ? (modules['content-pack-items'] as unknown[])
    : [];
  const merged: Array<Record<string, unknown>> = [];
  const indexById = new Map<string, number>();

  for (let i = 0; i < existingRaw.length; i++) {
    const prev = existingRaw[i];
    if (!isRecord(prev) || typeof prev.id !== 'string') continue;
    let cloned: Record<string, unknown>;
    try {
      cloned = deepCloneItemValue(prev, new WeakSet(), `modules.content-pack-items[${i}](${sanitizeDiagnosticText(prev.id)})`);
    } catch (err) {
      if (err instanceof CyclicItemValueError) {
        errors.push({ path: err.itemPath, code: 'CYCLIC_ITEM_VALUE', message: err.message });
        return 0;
      }
      throw err;
    }
    const existingIdx = indexById.get(prev.id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = cloned;
    } else {
      indexById.set(prev.id, merged.length);
      merged.push(cloned);
    }
  }

  const incomingIds = new Set<string>();
  let hadCycleError = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    let cloned: Record<string, unknown>;
    try {
      cloned = deepCloneItemValue(item, new WeakSet(), `pack.items[${i}](${sanitizeDiagnosticText(item.id)})`);
    } catch (err) {
      if (err instanceof CyclicItemValueError) {
        errors.push({ path: err.itemPath, code: 'CYCLIC_ITEM_VALUE', message: err.message });
        hadCycleError = true;
        continue;
      }
      throw err;
    }
    incomingIds.add(item.id);
    const existingIdx = indexById.get(item.id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = cloned;
    } else {
      indexById.set(item.id, merged.length);
      merged.push(cloned);
    }
  }

  if (hadCycleError) return 0;
  modules['content-pack-items'] = merged;
  return incomingIds.size;
}

/**
 * Merge staged conditional entity placements and hidden/conditional item placements
 * onto `engine.store.state.modules['world-spawns']` with overlay-merge semantics
 * (keyed by deterministic `id`), matching {@link registerItemCatalog}.
 * Callers only invoke this when at least one deferred record is staged so legacy
 * packs never materialize an empty `world-spawns` slice.
 */
function mergeWorldSpawnsLedger(
  engine: Engine,
  incomingEntities: readonly PendingEntitySpawnRecord[],
  incomingItems: readonly PendingItemSpawnRecord[],
): void {
  const modules = engine.store.state.modules;
  if (!isRecord(modules)) return;

  const existingSlice = isRecord(modules['world-spawns'])
    ? (modules['world-spawns'] as Partial<WorldSpawnsModuleState>)
    : undefined;

  const mergedEntities: PendingEntitySpawnRecord[] = [];
  const entityIndexById = new Map<string, number>();
  const entityIndexByKey = new Map<string, number>();
  if (Array.isArray(existingSlice?.pendingEntities)) {
    for (const prev of existingSlice.pendingEntities) {
      if (!isRecord(prev) || typeof prev.id !== 'string') continue;
      const cloned: PendingEntitySpawnRecord = {
        id: prev.id,
        entityId: typeof prev.entityId === 'string' ? prev.entityId : '',
        zoneId: typeof prev.zoneId === 'string' ? prev.zoneId : '',
        spawnCondition: isRecord(prev.spawnCondition) && typeof prev.spawnCondition.type === 'string'
          ? cloneConditionSpec(prev.spawnCondition as ConditionSpec)
          : { type: 'never' },
        spawned: Boolean(prev.spawned),
      };
      const key = pendingEntitySpawnKey(cloned);
      const idx = entityIndexById.get(cloned.id) ?? entityIndexByKey.get(key);
      if (idx !== undefined) {
        mergedEntities[idx] = cloned;
        entityIndexById.set(cloned.id, idx);
        entityIndexByKey.set(key, idx);
      } else {
        const nextIdx = mergedEntities.length;
        entityIndexById.set(cloned.id, nextIdx);
        entityIndexByKey.set(key, nextIdx);
        mergedEntities.push(cloned);
      }
    }
  }
  for (const rec of incomingEntities) {
    const cloned: PendingEntitySpawnRecord = {
      id: rec.id,
      entityId: rec.entityId,
      zoneId: rec.zoneId,
      spawnCondition: cloneConditionSpec(rec.spawnCondition),
      spawned: rec.spawned,
    };
    const key = pendingEntitySpawnKey(cloned);
    const idx = entityIndexById.get(cloned.id) ?? entityIndexByKey.get(key);
    if (idx !== undefined) {
      mergedEntities[idx] = cloned;
      entityIndexById.set(cloned.id, idx);
      entityIndexByKey.set(key, idx);
    } else {
      const nextIdx = mergedEntities.length;
      entityIndexById.set(cloned.id, nextIdx);
      entityIndexByKey.set(key, nextIdx);
      mergedEntities.push(cloned);
    }
  }

  const mergedItems: PendingItemSpawnRecord[] = [];
  const itemIndexById = new Map<string, number>();
  const itemIndexByKey = new Map<string, number>();
  if (Array.isArray(existingSlice?.pendingItems)) {
    for (const prev of existingSlice.pendingItems) {
      if (!isRecord(prev) || typeof prev.id !== 'string') continue;
      const cloned: PendingItemSpawnRecord = {
        id: prev.id,
        itemId: typeof prev.itemId === 'string' ? prev.itemId : '',
        ...(typeof prev.zoneId === 'string' && prev.zoneId.length > 0 ? { zoneId: prev.zoneId } : {}),
        ...(typeof prev.containerId === 'string' && prev.containerId.length > 0 ? { containerId: prev.containerId } : {}),
        ...(typeof prev.entityId === 'string' && prev.entityId.length > 0 ? { entityId: prev.entityId } : {}),
        quantity: typeof prev.quantity === 'number' && Number.isFinite(prev.quantity) ? prev.quantity : 1,
        ...(typeof prev.slot === 'string' && prev.slot.length > 0 ? { slot: prev.slot } : {}),
        ...(prev.hidden === true ? { hidden: true } : {}),
        ...(isRecord(prev.spawnCondition) && typeof prev.spawnCondition.type === 'string'
          ? { spawnCondition: cloneConditionSpec(prev.spawnCondition as ConditionSpec) }
          : {}),
        revealed: Boolean(prev.revealed),
      };
      const key = pendingItemSpawnKey(cloned);
      const idx = itemIndexById.get(cloned.id) ?? itemIndexByKey.get(key);
      if (idx !== undefined) {
        mergedItems[idx] = cloned;
        itemIndexById.set(cloned.id, idx);
        itemIndexByKey.set(key, idx);
      } else {
        const nextIdx = mergedItems.length;
        itemIndexById.set(cloned.id, nextIdx);
        itemIndexByKey.set(key, nextIdx);
        mergedItems.push(cloned);
      }
    }
  }
  for (const rec of incomingItems) {
    const cloned: PendingItemSpawnRecord = {
      id: rec.id,
      itemId: rec.itemId,
      ...(rec.zoneId !== undefined ? { zoneId: rec.zoneId } : {}),
      ...(rec.containerId !== undefined ? { containerId: rec.containerId } : {}),
      ...(rec.entityId !== undefined ? { entityId: rec.entityId } : {}),
      quantity: rec.quantity,
      ...(rec.slot !== undefined ? { slot: rec.slot } : {}),
      ...(rec.hidden === true ? { hidden: true } : {}),
      ...(rec.spawnCondition !== undefined ? { spawnCondition: cloneConditionSpec(rec.spawnCondition) } : {}),
      revealed: rec.revealed,
    };
    const key = pendingItemSpawnKey(cloned);
    const idx = itemIndexById.get(cloned.id) ?? itemIndexByKey.get(key);
    if (idx !== undefined) {
      mergedItems[idx] = cloned;
      itemIndexById.set(cloned.id, idx);
      itemIndexByKey.set(key, idx);
    } else {
      const nextIdx = mergedItems.length;
      itemIndexById.set(cloned.id, nextIdx);
      itemIndexByKey.set(key, nextIdx);
      mergedItems.push(cloned);
    }
  }

  const state: WorldSpawnsModuleState = {
    pendingEntities: mergedEntities,
    pendingItems: mergedItems,
  };
  modules['world-spawns'] = state;
}
