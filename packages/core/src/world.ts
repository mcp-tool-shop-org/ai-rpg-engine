// World store — state container, entity operations, tick progression

import type {
  WorldState,
  EntityState,
  ZoneState,
  ResolvedEvent,
  PendingEffect,
  GameManifest,
  RulesetDefinition,
  StatDefinition,
  ResourceDefinition,
  ScalarValue,
  EngineModule,
} from './types.js';
import { SeededRNG, deriveDomainSeed } from './rng.js';
import { EventBus, type EventBusListenerErrorHook } from './events.js';
import { validateGameManifest } from './manifest.js';

/** Filters for WorldStore.queryEvents (handbook 34 / sidecar REPLAY). */
export type EventQuery = {
  type?: string;
  typePrefix?: string;
  actorId?: string;
  fromTick?: number;
  toTick?: number;
  limit?: number;
};

/**
 * Host-set policy, not persisted world state. `keep-all` is the default and a
 * no-op; the other modes drop a prefix of eventLog and emit `event.log.compacted`
 * so module cursors can rebase.
 */
export type EventLogRetention =
  | { mode: 'keep-all' }
  | { mode: 'keep-last-ticks'; ticks: number }
  | { mode: 'checkpoint-compact'; sealedThroughTick: number };

export type WorldStoreOptions = {
  manifest: GameManifest;
  seed?: number;
  /**
   * Optional ruleset whose stat/resource min/max declarations the store
   * honors in getStat/modifyResource (v2.5 C7). Code, not state — never
   * serialized; supply it again on deserialize (the Engine threads its own
   * `ruleset` option through both paths).
   */
  ruleset?: RulesetDefinition;
  /** Optional hook to observe consumer-listener failures (see EventBus). */
  onListenerError?: EventBusListenerErrorHook;
  /**
   * Event-log retention. Default `keep-all` so byte-identical replay tests
   * stay green. Compaction runs from compactEventLog (Engine.serialize and
   * Engine.advanceRound); WorldStore.serialize itself never drops events, so
   * preview clones stay side-effect-free.
   */
  eventLogRetention?: EventLogRetention;
};

/**
 * Current save-file format version. Stamped onto every new world's
 * `meta.saveVersion`. `WorldStore.deserialize` checks loaded saves against this
 * and runs the migration chain (see SAVE_MIGRATIONS) up to this version.
 *
 * Compatibility promise — keyed to SAVE_VERSION, NOT to any package version
 * (npm versions of engine packages may move freely without touching save
 * compatibility; only a SAVE_VERSION bump changes what loads):
 *
 * - Saves with the SAME MAJOR save version load. Minor/patch drift within a
 *   major is bridged automatically: the world-level SAVE_MIGRATIONS chain
 *   upgrades the world format, and per-module `migrateState` hooks (see
 *   migrateModuleStates) upgrade each module's namespace slice as needed.
 * - Saves NEWER than this build's SAVE_VERSION are rejected with
 *   SAVE_VERSION_UNSUPPORTED — never a best-effort partial load.
 * - Older saves with no migration path (a missing SAVE_MIGRATIONS step, which
 *   a same-major save never hits) are rejected with SAVE_VERSION_UNSUPPORTED
 *   rather than loaded wrong.
 * - Saves that predate module versioning (no meta.moduleVersions) still load:
 *   each persisted module namespace is treated as authored at the
 *   MODULE_PRE_VERSIONING_SENTINEL and offered to that module's migrateState.
 */
export const SAVE_VERSION = '1.0.0';

/**
 * Ordered migration chain keyed by the save version the migration upgrades
 * FROM. Each entry mutates/returns a state authored at that version so it is
 * valid at the next version. Applied in sequence until the state reaches
 * SAVE_VERSION. Add an entry here whenever SAVE_VERSION is bumped.
 */
export const SAVE_MIGRATIONS: Record<string, (state: WorldState) => WorldState> = {
  // '0.1.0': (state) => { ...; state.meta.saveVersion = '0.2.0'; return state; },
};

/** Compare two dotted numeric version strings. Returns -1 | 0 | 1 (a vs b). */
const STRICT_VERSION_RE = /^\d+(\.\d+)*$/;

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

/** Structured error thrown when a save cannot be loaded. */
export type SaveLoadErrorShape = {
  code: 'SAVE_VERSION_UNSUPPORTED' | 'SAVE_MALFORMED' | 'SAVE_MODULE_MIGRATION_FAILED';
  message: string;
  hint: string;
};

export class SaveLoadError extends Error {
  readonly code: SaveLoadErrorShape['code'];
  readonly hint: string;
  constructor(shape: SaveLoadErrorShape) {
    super(shape.message);
    this.name = 'SaveLoadError';
    this.code = shape.code;
    this.hint = shape.hint;
  }
}

/** Prototype-pollution keys forbidden in world state containers (F-11608dc8 / F-bb57d141). */
const FORBIDDEN_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_CONTAINER_KEYS.has(key);
}

function assertSafeKey(kind: string, key: string): void {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error(
      `Invalid ${kind} key: ${kind} ids must be non-empty strings (got ${describeJsonValue(key)}${key === '' ? ' ""' : ''}).`,
    );
  }
  if (isForbiddenKey(key)) {
    throw new Error(`Invalid ${kind} key "${key}": prototype property names are forbidden.`);
  }
}

function findForbiddenOwnKey(obj: object): string | undefined {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (isForbiddenKey(key)) return key;
  }
  return undefined;
}

/** One-word description of a JSON value for error messages. */
export function describeJsonValue(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined (missing)';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'number' && !Number.isFinite(v)) return 'a non-finite number';
  return `${typeof v}`;
}

/**
 * Validate the meta fields a loaded save feeds back into world construction
 * (gameId/activeRuleset/activeModules → the reconstructed manifest, plus
 * seed/tick → RNG construction and tick progression). Without this, a crafted
 * save with e.g. `activeModules` missing raw-threw the same `[...undefined]`
 * TypeError the manifest validator now guards at the front door (v2.5 C5) —
 * but on the LOAD path it must surface as a SaveLoadError, not a
 * ManifestError, because the bad input is the save file.
 *
 * Runs AFTER the migration chain on both public load paths (WorldStore and
 * Engine deserialize — v2.5 PC-2), so a future SAVE_MIGRATIONS entry may
 * backfill any of these fields for legacy saves before the assert fires.
 */
export function assertSaveMetaShape(meta: unknown): void {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save meta must be a plain object, got ${describeJsonValue(meta)}.`,
      hint: 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
    });
  }
  const badMetaKey = findForbiddenOwnKey(meta);
  if (badMetaKey !== undefined) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save meta contains forbidden prototype key "${badMetaKey}".`,
      hint: 'The save file is corrupt or crafted. Restore from a backup.',
    });
  }
  const m = meta as Partial<
    Record<'gameId' | 'activeRuleset' | 'activeModules' | 'seed' | 'tick', unknown>
  >;
  const fail = (field: string, expected: string, got: unknown, hint?: string): never => {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save meta.${field} must be ${expected}, got ${describeJsonValue(got)}.`,
      hint: hint ?? 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
    });
  };
  if (typeof m.gameId !== 'string') fail('gameId', 'a string', m.gameId);
  if (typeof m.activeRuleset !== 'string') fail('activeRuleset', 'a string', m.activeRuleset);
  if (!Array.isArray(m.activeModules)) fail('activeModules', 'an array', m.activeModules);
  for (let i = 0; i < (m.activeModules as unknown[]).length; i++) {
    const entry = (m.activeModules as unknown[])[i];
    if (typeof entry !== 'string') {
      fail(`activeModules[${i}]`, 'a string', entry);
    }
  }
  // seed/tick complete the save-meta validation matrix (v2.5 PC-3), mirroring
  // the rngState guard (C3): engine-produced saves always carry finite numbers
  // here, so a mismatch means a corrupt or foreign save. Unvalidated, a
  // non-numeric tick loads clean and then advanceTick()'s `tick++` produces
  // NaN — which is sticky, so every subsequent event silently carries
  // `tick: NaN`, breaking tick-ordered logic and replay with no signal.
  if (typeof m.seed !== 'number' || !Number.isFinite(m.seed)) {
    fail('seed', 'a finite number', m.seed,
      'Without a numeric seed the RNG cannot be reconstructed deterministically. The save is corrupt or was produced by an incompatible tool. Restore from a backup.');
  }
  if (typeof m.tick !== 'number' || !Number.isFinite(m.tick)) {
    fail('tick', 'a finite number', m.tick,
      'Without a numeric tick, tick progression would silently become NaN for every subsequent event, breaking replay. The save is corrupt or was produced by an incompatible tool. Restore from a backup.');
  }
  // moduleVersions is OPTIONAL (absent marks a pre-seam save and stays valid),
  // but when present it must be a string→string map — migrateModuleStates
  // compares entries against registered module versions and hands them to
  // migrateState hooks as `fromVersion`. A crafted save with a numeric entry
  // would otherwise leak a non-string into every module's migration contract.
  const mv = (m as Record<'moduleVersions', unknown>).moduleVersions;
  if (mv !== undefined) {
    if (typeof mv !== 'object' || mv === null || Array.isArray(mv)) {
      fail('moduleVersions', 'an object mapping module ids to version strings', mv);
    }
    const badMvKey = findForbiddenOwnKey(mv as object);
    if (badMvKey !== undefined) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save meta.moduleVersions contains forbidden prototype key "${badMvKey}".`,
        hint: 'The save file is corrupt or crafted. Restore from a backup.',
      });
    }
    for (const [modId, version] of Object.entries(mv as Record<string, unknown>)) {
      if (typeof version !== 'string') {
        fail(`moduleVersions["${modId}"]`, 'a version string', version);
      }
    }
  }
}

/**
 * Validate the bulk game-state containers a loaded save adopts wholesale
 * (F-71a4c9de). meta, rngState, and saveVersion were each individually guarded
 * with a structured SaveLoadError — but the actual payload (entities, zones,
 * quests, factions, globals, modules, eventLog, pending, playerId, locationId)
 * was adopted via a blind Object.assign with ZERO shape validation, making it
 * the one unguarded boundary in an otherwise consistently-hardened domain.
 *
 * Failure classes this eliminates:
 * - `playerId: 99` (number): JS object keys are strings, so `entities[99]`
 *   silently reads `entities["99"]` — a wrong-player-identity corruption with
 *   no signal if an unrelated entity happens to carry that id.
 * - `entities: null` / `eventLog: "..."`: loads clean, then getEntity() /
 *   recordEvent() raw-throw a bare TypeError far from the actual root cause.
 *
 * Runs AFTER the migration chain (like assertSaveMetaShape — v2.5 PC-2), so a
 * future SAVE_MIGRATIONS entry may backfill containers for legacy saves.
 * Element-level contents are intentionally NOT deep-validated here — this
 * guards the container shapes the engine dereferences unconditionally.
 */
export function assertSaveStateShape(state: WorldState): void {
  const s = state as unknown as Record<string, unknown>;
  const fail = (field: string, expected: string, got: unknown, hint?: string): never => {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save ${field} must be ${expected}, got ${describeJsonValue(got)}.`,
      hint: hint ?? 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
    });
  };
  const badRootKey = findForbiddenOwnKey(s);
  if (badRootKey !== undefined) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save state contains forbidden prototype key "${badRootKey}".`,
      hint: 'The save file is corrupt or crafted. Restore from a backup.',
    });
  }
  for (const field of ['entities', 'zones', 'quests', 'factions', 'globals', 'modules'] as const) {
    const v = s[field];
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      fail(field, 'a plain object', v);
    }
    const badKey = findForbiddenOwnKey(v as object);
    if (badKey !== undefined) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save ${field} contains forbidden prototype key "${badKey}".`,
        hint: 'The save file is corrupt or crafted. Restore from a backup.',
      });
    }
  }
  for (const field of ['eventLog', 'pending'] as const) {
    if (!Array.isArray(s[field])) fail(field, 'an array', s[field]);
  }
  if (typeof s.playerId !== 'string') {
    fail('playerId', 'a string', s.playerId,
      'A non-string playerId can silently resolve to a DIFFERENT entity after load (object keys are strings in JS), corrupting player identity with no signal. The save is corrupt or was produced by an incompatible tool.');
  }
  if (typeof s.locationId !== 'string') fail('locationId', 'a string', s.locationId);
  // A non-empty playerId must resolve to an entity present in this save —
  // otherwise every player lookup silently returns undefined downstream.
  // '' is the pre-player constructor default and stays valid (a fresh store
  // serialized before a player entity exists is a legitimate save).
  if (s.playerId !== '' && !Object.hasOwn(s.entities as Record<string, unknown>, s.playerId as string)) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save playerId "${s.playerId as string}" does not match any entity in the save.`,
      hint: 'The player entity is missing or renamed — the save is corrupt or was edited by hand. Restore from a backup.',
    });
  }
  const zones = s.zones as Record<string, unknown>;
  for (const [zoneId, rawZone] of Object.entries(zones)) {
    if (typeof rawZone !== 'object' || rawZone === null || Array.isArray(rawZone)) continue;
    const zoneRec = rawZone as Record<string, unknown>;
    if (!Object.hasOwn(zoneRec, 'edgeGates') || zoneRec.edgeGates === undefined) continue;
    assertZoneEdgeGatesShape(zoneId, zoneRec.edgeGates);
  }
}

function assertZoneEdgeGatesShape(zoneId: string, edgeGates: unknown): void {
  const path = `zones["${zoneId}"].edgeGates`;
  const fail = (field: string, expected: string, got: unknown): never => {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save ${field} must be ${expected}, got ${describeJsonValue(got)}.`,
      hint: 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
    });
  };
  if (typeof edgeGates !== 'object' || edgeGates === null || Array.isArray(edgeGates)) {
    fail(path, 'a plain object', edgeGates);
  }
  const badGatesKey = findForbiddenOwnKey(edgeGates as object);
  if (badGatesKey !== undefined) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save ${path} contains forbidden prototype key "${badGatesKey}".`,
      hint: 'The save file is corrupt or crafted. Restore from a backup.',
    });
  }
  for (const [toZoneId, rawGate] of Object.entries(edgeGates as Record<string, unknown>)) {
    const gatePath = `${path}["${toZoneId}"]`;
    if (toZoneId.length === 0) {
      fail(gatePath, 'a non-empty target zone id key', '""');
    }
    if (typeof rawGate !== 'object' || rawGate === null || Array.isArray(rawGate)) {
      fail(gatePath, 'a plain object', rawGate);
    }
    const badGateKey = findForbiddenOwnKey(rawGate as object);
    if (badGateKey !== undefined) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save ${gatePath} contains forbidden prototype key "${badGateKey}".`,
        hint: 'The save file is corrupt or crafted. Restore from a backup.',
      });
    }
    const gate = rawGate as Record<string, unknown>;
    if (gate.mode !== 'hard' && gate.mode !== 'soft') {
      fail(`${gatePath}.mode`, '"hard" or "soft"', gate.mode);
    }
    if (!Array.isArray(gate.conditions)) {
      fail(`${gatePath}.conditions`, 'an array', gate.conditions);
    }
    for (let i = 0; i < (gate.conditions as unknown[]).length; i++) {
      const cond = (gate.conditions as unknown[])[i];
      const condPath = `${gatePath}.conditions[${i}]`;
      if (typeof cond !== 'object' || cond === null || Array.isArray(cond)) {
        fail(condPath, 'a plain object', cond);
      }
      const badCondKey = findForbiddenOwnKey(cond as object);
      if (badCondKey !== undefined) {
        throw new SaveLoadError({
          code: 'SAVE_MALFORMED',
          message: `Save ${condPath} contains forbidden prototype key "${badCondKey}".`,
          hint: 'The save file is corrupt or crafted. Restore from a backup.',
        });
      }
      const condRec = cond as Record<string, unknown>;
      if (typeof condRec.type !== 'string' || condRec.type.length === 0) {
        fail(`${condPath}.type`, 'a non-empty string', condRec.type);
      }
      if (Object.hasOwn(condRec, 'params') && condRec.params !== undefined) {
        if (typeof condRec.params !== 'object' || condRec.params === null || Array.isArray(condRec.params)) {
          fail(`${condPath}.params`, 'a plain object', condRec.params);
        }
        const badParamsKey = findForbiddenOwnKey(condRec.params as object);
        if (badParamsKey !== undefined) {
          throw new SaveLoadError({
            code: 'SAVE_MALFORMED',
            message: `Save ${condPath}.params contains forbidden prototype key "${badParamsKey}".`,
            hint: 'The save file is corrupt or crafted. Restore from a backup.',
          });
        }
      }
    }
    if (Object.hasOwn(gate, 'reason') && gate.reason !== undefined && typeof gate.reason !== 'string') {
      fail(`${gatePath}.reason`, 'a string', gate.reason);
    }
  }
}

/**
 * Run the migration chain to bring a loaded state up to SAVE_VERSION.
 * Throws a structured SaveLoadError if the save is newer than this engine
 * supports, or sits at a version with no migration path forward.
 */
export function migrateSaveState(state: WorldState): WorldState {
  const from = state.meta?.saveVersion ?? '0.0.0';
  // A crafted/corrupt save can carry a non-string saveVersion (number, object,
  // array). compareVersions does `from.split('.')`, which would throw a raw
  // TypeError; surface the documented structured error instead.
  if (typeof from !== 'string') {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save meta.saveVersion must be a string, got ${Array.isArray(from) ? 'array' : typeof from}.`,
      hint: 'The save file is corrupt or was not produced by this engine.',
    });
  }
  if (!STRICT_VERSION_RE.test(from)) {
    throw new SaveLoadError({
      code: 'SAVE_MALFORMED',
      message: `Save meta.saveVersion "${from}" is not a valid dotted numeric version (expected X.Y.Z format, e.g. "${SAVE_VERSION}").`,
      hint: `Expected a dotted numeric version like "${SAVE_VERSION}" with no prefixes or suffixes. The save file is corrupt or was not produced by this engine. Restore from a backup.`,
    });
  }
  const cmp = compareVersions(from, SAVE_VERSION);

  if (cmp === 0) return state;

  if (cmp > 0) {
    throw new SaveLoadError({
      code: 'SAVE_VERSION_UNSUPPORTED',
      message: `Save version ${from} is newer than this engine supports (${SAVE_VERSION}).`,
      hint: `Upgrade @ai-rpg-engine to a build that supports save version ${from} or newer.`,
    });
  }

  // Older save: walk the migration chain forward.
  let current = state;
  let guard = 0;
  while (true) {
    const at = current.meta.saveVersion ?? '0.0.0';
    if (typeof at !== 'string' || !STRICT_VERSION_RE.test(at)) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save meta.saveVersion "${String(at)}" is not a valid dotted numeric version (expected X.Y.Z format, e.g. "${SAVE_VERSION}").`,
        hint: `Expected a dotted numeric version like "${SAVE_VERSION}" with no prefixes or suffixes. The save file is corrupt or a migration wrote an invalid version.`,
      });
    }
    if (compareVersions(at, SAVE_VERSION) >= 0) break;
    const migrate = SAVE_MIGRATIONS[at];
    if (!migrate) {
      throw new SaveLoadError({
        code: 'SAVE_VERSION_UNSUPPORTED',
        message: `No migration path from save version ${at} to ${SAVE_VERSION}.`,
        hint: `This save predates the current format and cannot be auto-migrated. Start a new game or restore from a compatible build.`,
      });
    }
    current = migrate(current);
    if (++guard > 100) {
      throw new SaveLoadError({
        code: 'SAVE_VERSION_UNSUPPORTED',
        message: `Migration chain for save version ${at} did not converge on ${SAVE_VERSION}.`,
        hint: `A SAVE_MIGRATIONS entry is not advancing meta.saveVersion. This is an engine bug.`,
      });
    }
  }
  return current;
}

/**
 * Version a persisted module namespace is treated as authored at when the save
 * carries no meta.moduleVersions entry for it — i.e. the save predates module
 * versioning (pre-ENG-009), or the entry for that specific module is missing.
 * Absent-means-oldest: '0.0.0' sorts below every real module version, so a
 * migrateState hook receiving this sentinel knows it is looking at the
 * pre-versioning shape. A module whose registered version IS '0.0.0' is itself
 * pre-versioning and never migrates such a slice (versions match).
 */
export const MODULE_PRE_VERSIONING_SENTINEL = '0.0.0';

/**
 * Module-level save-migration seam (ENG-009). For each registered module with
 * a PERSISTED namespace slice in `state.modules`, compares the persisted
 * version (`meta.moduleVersions[id]`, absent → MODULE_PRE_VERSIONING_SENTINEL)
 * against the module's registered `version`. On any difference — string
 * inequality; older AND newer both count, the module owns its own drift
 * tolerance — the module's optional `migrateState(slice, fromVersion)` hook is
 * invoked on that module's slice ONLY, and its return value replaces the
 * slice (returning `undefined` discards it, so the Engine's post-swap
 * namespace init re-defaults it). Modules without the hook load their slice
 * as-is (for state shapes stable across versions). Modules whose namespace is
 * ABSENT from the save are skipped entirely — there is nothing to migrate;
 * they get registered defaults from the namespace init instead.
 *
 * After ALL migrations succeed, meta.moduleVersions is re-stamped IN PLACE:
 * registered modules record their current version (existing keys keep their
 * insertion order — byte-stable round-trips), entries for modules NOT
 * registered this run are preserved (their slices are preserved too, so a
 * later re-registration still knows what version that state was written at).
 *
 * Mutates `state`. Engine.deserialize calls this AFTER the world-level chain +
 * shape asserts (so moduleVersions is already shape-validated) and BEFORE the
 * restored store swaps in — a failing module migration rejects the load before
 * any module code can read the state. WorldStore.deserialize does NOT run
 * this: modules are code, and the store-level path has no module knowledge —
 * loading through bare WorldStore leaves slices and moduleVersions untouched.
 *
 * @throws SaveLoadError code SAVE_MODULE_MIGRATION_FAILED when a hook throws —
 *   named module + both versions in the message, never a raw stack.
 */
export function migrateModuleStates(
  state: WorldState,
  modules: readonly EngineModule[],
  moduleNamespaces?: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>,
): void {
  const persisted = state.meta.moduleVersions;
  const resolveKeys = (modId: string): readonly string[] => {
    let registered: readonly string[] | undefined;
    if (moduleNamespaces instanceof Map) {
      registered = moduleNamespaces.get(modId);
    } else if (moduleNamespaces && Object.hasOwn(moduleNamespaces, modId)) {
      registered = (moduleNamespaces as Readonly<Record<string, readonly string[]>>)[modId];
    }
    return registered && registered.length > 0 ? registered : [modId];
  };

  for (const mod of modules) {
    const keys = resolveKeys(mod.id);
    const from =
      persisted && Object.hasOwn(persisted, mod.id)
        ? persisted[mod.id]
        : MODULE_PRE_VERSIONING_SENTINEL;
    if (from === mod.version) continue; // in sync — migrate must NOT fire
    if (!mod.migrateState) continue; // documented: hookless drift loads as-is
    for (const key of keys) {
      if (!Object.hasOwn(state.modules, key)) continue;
      const slice = state.modules[key];
      if (slice === undefined) continue; // nothing persisted — namespace init owns this case
      try {
        const migrated = mod.migrateState(slice, from);
        if (migrated === undefined) {
          delete state.modules[key];
        } else {
          state.modules[key] = migrated;
        }
      } catch (err) {
        throw new SaveLoadError({
          code: 'SAVE_MODULE_MIGRATION_FAILED',
          message: `Module "${mod.id}" failed to migrate its saved state from version ${from} to ${mod.version}: ${err instanceof Error ? err.message : String(err)}`,
          hint: `The "${mod.id}" module's migrateState hook threw while upgrading this save. Update the module to handle saves from version ${from}, or restore from a backup made with a compatible module version.`,
        });
      }
    }
  }
  // Re-stamp only after every migration succeeded (all-or-nothing: a throw
  // above abandons the whole restored store, never a half-stamped state).
  const stamped = (state.meta.moduleVersions ??= {});
  for (const mod of modules) {
    stamped[mod.id] = mod.version;
  }
}

function assertValidEventLogRetention(retention: EventLogRetention): void {
  const mode = (retention as { mode?: unknown })?.mode;
  if (mode === 'keep-all' || mode === 'keep-last-ticks' || mode === 'checkpoint-compact') {
    return;
  }
  const hint =
    mode === 'keep-last'
      ? ' Did you mean to pass this policy to actionLogRetention instead of eventLogRetention?'
      : '';
  throw new Error(
    `Invalid eventLogRetention mode "${String(mode)}". Expected one of: keep-all, keep-last-ticks, checkpoint-compact.${hint}`,
  );
}

export class WorldStore {
  readonly state: WorldState;
  readonly rng: SeededRNG;
  readonly events: EventBus;
  /** Lazily created domain-partitioned RNG sub-streams keyed by domain name. */
  private readonly domainRngs = new Map<string, SeededRNG>();
  /** Ruleset-declared bounds honored by getStat/modifyResource (C7). Derived
   *  from code (the ruleset option), so never serialized — like modules, the
   *  caller supplies the ruleset again on deserialize. */
  private readonly statBounds: ReadonlyMap<string, StatDefinition>;
  private readonly resourceBounds: ReadonlyMap<string, ResourceDefinition>;
  private eventLogRetention: EventLogRetention;

  constructor(options: WorldStoreOptions) {
    // Fail loud + structured on a malformed manifest before any field is
    // consumed (v2.5 C5) — previously `[...options.manifest.modules]` below
    // raw-threw a bare TypeError for a manifest missing `modules`.
    validateGameManifest(options.manifest);

    const seed = options.seed ?? 0;
    this.rng = new SeededRNG(seed);
    this.events = new EventBus({ onListenerError: options.onListenerError });
    this.statBounds = new Map((options.ruleset?.stats ?? []).map((s) => [s.id, s]));
    this.resourceBounds = new Map((options.ruleset?.resources ?? []).map((r) => [r.id, r]));
    if (options.eventLogRetention !== undefined) {
      assertValidEventLogRetention(options.eventLogRetention);
    }
    this.eventLogRetention = options.eventLogRetention ?? { mode: 'keep-all' };

    this.state = {
      meta: {
        // Deterministic per-instance id generation. idCounter is set first so
        // genId() can mint worldId from the same per-instance sequence.
        worldId: '',
        gameId: options.manifest.id,
        saveVersion: SAVE_VERSION,
        tick: 0,
        seed,
        activeRuleset: options.manifest.ruleset,
        activeModules: [...options.manifest.modules],
        // Always present on new worlds (ENG-009): the Engine fills one entry
        // per registered module right after registration, so every serialize
        // carries module save-format versions. Only PRE-seam saves lack the
        // field entirely. Positioned in this literal (not appended later) so
        // fresh-vs-loaded serializes keep identical meta key order — the
        // byte-identical determinism pins depend on stable key ordering.
        moduleVersions: {},
        idCounter: 0,
      },
      playerId: '',
      locationId: '',
      entities: {},
      zones: {},
      quests: {},
      factions: {},
      globals: {},
      modules: {},
      eventLog: [],
      pending: [],
    };

    this.state.meta.worldId = this.genId('world');
  }

  /**
   * Mint a deterministic id from this world's per-instance counter.
   * The counter lives in serialized state, so two engines with the same seed
   * and action sequence produce byte-identical ids, and a save/load resumes the
   * sequence without colliding with ids already in the eventLog.
   */
  genId(prefix: string): string {
    return `${prefix}_${(++this.state.meta.idCounter).toString(36)}`;
  }

  /**
   * Obtain a domain-partitioned deterministic RNG sub-stream derived from
   * `(state.meta.seed, domain)` without touching `this.rng`. Lazily cached and
   * omitted from {@link serialize} whenever unused so legacy saves remain
   * byte-identical.
   */
  rngFor(domain: string): SeededRNG {
    assertSafeKey('rngDomain', domain);
    let sub = this.domainRngs.get(domain);
    if (!sub) {
      sub = new SeededRNG(deriveDomainSeed(this.state.meta.seed, domain));
      this.domainRngs.set(domain, sub);
    }
    return sub;
  }

  // --- Entity operations ---

  /**
   * Ingest an entity. The store owns its state: the argument is detached
   * (structuredClone) at ingestion, so mutating the argument after the call
   * never reaches the store, and store mutations never reach the caller's
   * object. Root-cause fix for the F-71ec5dcd cross-instance bleed class —
   * content constants fed to multiple stores no longer alias nested state.
   * Re-adding an id still replaces (last definition wins).
   */
  addEntity(entity: EntityState): void {
    assertSafeKey('entity', entity.id);
    this.state.entities[entity.id] = structuredClone(entity);
  }

  getEntity(id: string): EntityState | undefined {
    return Object.hasOwn(this.state.entities, id) ? this.state.entities[id] : undefined;
  }

  removeEntity(id: string): void {
    if (Object.hasOwn(this.state.entities, id)) {
      delete this.state.entities[id];
    }
  }

  /** Get all entities in a zone */
  entitiesInZone(zoneId: string): EntityState[] {
    return Object.values(this.state.entities).filter(e => e?.zoneId === zoneId);
  }

  /** Get all entities matching a tag */
  entitiesByTag(tag: string): EntityState[] {
    return Object.values(this.state.entities).filter(e => (e?.tags ?? []).includes(tag));
  }

  // --- Zone operations ---

  /**
   * Ingest a zone. Same ownership contract as addEntity: the argument is
   * detached (structuredClone) at ingestion — neither side sees the other's
   * later mutations (F-71ec5dcd). Re-adding an id still replaces.
   */
  addZone(zone: ZoneState): void {
    assertSafeKey('zone', zone.id);
    this.state.zones[zone.id] = structuredClone(zone);
  }

  getZone(id: string): ZoneState | undefined {
    return Object.hasOwn(this.state.zones, id) ? this.state.zones[id] : undefined;
  }

  // --- Resource operations ---

  getResource(entityId: string, resourceId: string): number {
    const entity = this.getEntity(entityId);
    if (!entity?.resources || !Object.hasOwn(entity.resources, resourceId)) return 0;
    return entity.resources[resourceId] ?? 0;
  }

  modifyResource(entityId: string, resourceId: string, delta: number): number {
    assertSafeKey('resource', resourceId);
    const entity = this.getEntity(entityId);
    if (!entity) {
      this.emitEvent('resource.modify.missed', {
        entityId,
        resourceId,
        delta,
        reason: `No entity "${entityId}" in world state. Add the entity before modifying "${resourceId}", or check the id for a typo.`,
      });
      return 0;
    }
    if (!entity.resources || typeof entity.resources !== 'object' || Array.isArray(entity.resources)) {
      entity.resources = {};
    }
    const rawCurrent = Object.hasOwn(entity.resources, resourceId) ? (entity.resources[resourceId] ?? 0) : 0;
    const current = typeof rawCurrent === 'number' && Number.isFinite(rawCurrent) ? rawCurrent : 0;
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      this.emitEvent('resource.modify.missed', {
        entityId,
        resourceId,
        delta: typeof delta === 'number' ? String(delta) : delta,
        reason: `Invalid non-finite delta (${String(delta)}) for resource "${resourceId}" on entity "${entityId}". Resource value was left unchanged; check the caller's formula or stat lookup for NaN/Infinity.`,
      });
      return current;
    }
    // Clamp into the ruleset-declared range when this store was built with a
    // ruleset that bounds the resource (v2.5 C7 — there was no upper clamp).
    // Without a ruleset, or for a resource the ruleset does not declare, the
    // legacy contract is preserved exactly: floor at 0, open ceiling.
    const def = this.resourceBounds.get(resourceId);
    const min = def?.min ?? 0;
    const max = def?.max ?? Number.POSITIVE_INFINITY;
    // Clamp bounds to finite extremes so unbounded `current + delta` cannot
    // overflow IEEE-754 doubles to +/-Infinity (which would corrupt JSON saves).
    const clampedMin = Number.isFinite(min) ? min : -Number.MAX_VALUE;
    const clampedMax = Number.isFinite(max) ? max : Number.MAX_VALUE;
    const newValue = Math.min(clampedMax, Math.max(clampedMin, current + delta));
    entity.resources[resourceId] = newValue;
    return newValue;
  }

  // --- Stat operations ---

  getStat(entityId: string, statId: string): number {
    const entity = this.getEntity(entityId);
    if (!entity) return 0;
    const value = entity.stats && Object.hasOwn(entity.stats, statId) ? (entity.stats[statId] ?? 0) : 0;
    // Honor ruleset stat bounds when declared (v2.5 C7 — bounds were ignored
    // and `value` was a dead intermediate). Undeclared stats, declared stats
    // without min/max, and stores built without a ruleset return the raw
    // value unchanged.
    const def = this.statBounds.get(statId);
    if (!def) return value;
    const min = def.min ?? Number.NEGATIVE_INFINITY;
    const max = def.max ?? Number.POSITIVE_INFINITY;
    return Math.min(max, Math.max(min, value));
  }

  // --- Global state ---

  getGlobal(key: string): ScalarValue | undefined {
    return Object.hasOwn(this.state.globals, key) ? this.state.globals[key] : undefined;
  }

  setGlobal(key: string, value: ScalarValue): void {
    assertSafeKey('global', key);
    this.state.globals[key] = value;
  }

  // --- Module state ---

  getModuleState<T = unknown>(moduleId: string): T | undefined {
    return Object.hasOwn(this.state.modules, moduleId)
      ? (this.state.modules[moduleId] as T)
      : undefined;
  }

  setModuleState(moduleId: string, state: unknown): void {
    assertSafeKey('module', moduleId);
    this.state.modules[moduleId] = state;
  }

  // --- Event operations ---

  recordEvent(event: ResolvedEvent): ResolvedEvent {
    // Frozen/sealed/non-extensible handler (or effect) events still have a
    // valid type, so isEventObject admits them; then `event.id =` TypeError
    // ("object is not extensible") aborted the tick declared-only
    // (F-208d62e4). Copy to a plain object before stamping; never mutate the
    // caller's frozen value. Extensible events still alias the log:
    // combat/defeat/engagement narration patch description + presentation on
    // the same reference during emit. Presentation filters clone per channel
    // in `present()` (F-4bcdd095). Cloning extensible events here (or in
    // EventBus.emit) made those patches write a throwaway and left every
    // shipped narrator line undefined.
    const recorded: ResolvedEvent = Object.isExtensible(event) ? event : { ...event };
    if (!recorded.id) recorded.id = this.genId('evt');
    this.state.eventLog.push(recorded);
    this.events.emit(recorded, this.state);
    return recorded;
  }

  /**
   * Filter the event log. Combinators are AND. Results are in log order
   * (oldest first). Does not copy event objects — same aliasing as eventLog.
   */
  queryEvents(query: EventQuery = {}): ResolvedEvent[] {
    const { type, typePrefix, actorId, fromTick, toTick, limit } = query;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) {
      return [];
    }
    const maxResults = limit !== undefined ? Math.floor(limit) : undefined;
    if (maxResults !== undefined && maxResults <= 0) return [];
    const out: ResolvedEvent[] = [];
    for (const event of this.state.eventLog) {
      if (maxResults !== undefined && out.length >= maxResults) break;
      if (!event || typeof event !== 'object') continue;
      if (type !== undefined && event.type !== type) continue;
      if (typePrefix !== undefined) {
        if (typeof event.type !== 'string' || !event.type.startsWith(typePrefix)) continue;
      }
      if (actorId !== undefined && event.actorId !== actorId) continue;
      if (fromTick !== undefined && event.tick < fromTick) continue;
      if (toTick !== undefined && event.tick > toTick) continue;
      out.push(event);
      if (maxResults !== undefined && out.length >= maxResults) break;
    }
    return out;
  }

  setEventLogRetention(retention: EventLogRetention): void {
    assertValidEventLogRetention(retention);
    this.eventLogRetention = retention;
  }

  getEventLogRetention(): EventLogRetention {
    return this.eventLogRetention;
  }

  /**
   * Apply the current retention policy. Default keep-all is a no-op (no event
   * emitted). When events are dropped, records `event.log.compacted` so
   * eventLog-cursor modules can rebase.
   */
  compactEventLog(): ResolvedEvent | undefined {
    return applyEventLogCompaction(this.state, this.eventLogRetention, (payload) =>
      this.emitEvent('event.log.compacted', payload),
    );
  }

  /** Create and record an event */
  emitEvent(
    type: string,
    payload: Record<string, unknown>,
    options?: Partial<Pick<ResolvedEvent, 'actorId' | 'targetIds' | 'tags' | 'visibility' | 'presentation' | 'causedBy'>>
  ): ResolvedEvent {
    const event: ResolvedEvent = {
      id: this.genId('evt'),
      tick: this.state.meta.tick,
      type,
      payload,
      ...options,
    };
    return this.recordEvent(event);
  }

  // --- Pending effects ---

  addPending(effect: Omit<PendingEffect, 'id'>): PendingEffect {
    if (typeof effect.type !== 'string' || effect.type.length === 0) {
      throw new Error(
        `Pending effect type must be a non-empty string, got ${describeJsonValue(effect.type)}. ` +
          `Pass a string type so the effect can be emitted when it comes due.`,
      );
    }
    if (typeof effect.executeAtTick !== 'number' || !Number.isFinite(effect.executeAtTick)) {
      throw new Error(
        `Pending effect executeAtTick must be a finite number, got ${describeJsonValue(effect.executeAtTick)}. ` +
          `A non-finite tick is neither due nor kept by processPending and would be dropped.`,
      );
    }
    const pending: PendingEffect = { id: this.genId('pend'), ...effect };
    this.state.pending.push(pending);
    return pending;
  }

  /** Process all pending effects due at or before current tick.
   *  Non-object entries and non-finite executeAtTick are dropped with a
   *  structured pending.skipped event rather than throwing (F-0a03d557). */
  processPending(): PendingEffect[] {
    const tick = this.state.meta.tick;
    const due: PendingEffect[] = [];
    const kept: PendingEffect[] = [];
    const skipped: { index: number; reason: string }[] = [];
    for (let i = 0; i < this.state.pending.length; i++) {
      const p = this.state.pending[i];
      if (!isPendingObject(p)) {
        skipped.push({
          index: i,
          reason: `pending[${i}] is not an object (${describeJsonValue(p)}). The entry was dropped so later actions can proceed.`,
        });
        continue;
      }
      if (typeof p.type !== 'string' || p.type.length === 0) {
        skipped.push({
          index: i,
          reason: `pending[${i}] type must be a non-empty string, got ${describeJsonValue(p.type)}. The entry was dropped so later actions can proceed.`,
        });
        continue;
      }
      if (typeof p.executeAtTick !== 'number' || !Number.isFinite(p.executeAtTick)) {
        skipped.push({
          index: i,
          reason: `pending[${i}] executeAtTick must be a finite number, got ${describeJsonValue(p.executeAtTick)}. The entry was dropped so later actions can proceed.`,
        });
        continue;
      }
      if (p.executeAtTick <= tick) due.push(p);
      else kept.push(p);
    }
    this.state.pending = kept;
    for (const skip of skipped) {
      this.emitEvent('pending.skipped', skip);
    }
    return due;
  }

  // --- Tick ---

  advanceTick(): number {
    this.state.meta.tick++;
    return this.state.meta.tick;
  }

  get tick(): number {
    return this.state.meta.tick;
  }

  // --- Player location ---

  get playerLocation(): string {
    return this.state.locationId;
  }

  setPlayerLocation(zoneId: string): void {
    this.state.locationId = zoneId;
    const entity = this.getEntity(this.state.playerId);
    if (entity) {
      entity.zoneId = zoneId;
    }
  }

  // --- Serialization ---

  /**
   * Build the plain serializable snapshot object without stringifying.
   * Callers that mutate the returned `state` (e.g. event-log compaction) must
   * shallow-copy the mutated fields first so live `this.state` is never modified.
   */
  toSnapshot(): { state: WorldState; rngState: number; rngDomains?: Record<string, number> } {
    if (this.domainRngs.size === 0) {
      return {
        state: this.state,
        rngState: this.rng.getState(),
      };
    }
    const rngDomains: Record<string, number> = {};
    for (const domain of [...this.domainRngs.keys()].sort()) {
      rngDomains[domain] = this.domainRngs.get(domain)!.getState();
    }
    return {
      state: this.state,
      rngState: this.rng.getState(),
      rngDomains,
    };
  }

  serialize(): string {
    return JSON.stringify(this.toSnapshot());
  }

  static deserialize(json: string, eventBus?: EventBus, ruleset?: RulesetDefinition): WorldStore {
    let data: unknown;
    try {
      data = JSON.parse(json) as unknown;
    } catch {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: 'Save file is not valid JSON.',
        hint: 'The save may be truncated or corrupted. Restore from a backup.',
      });
    }
    return WorldStore.deserializeObject(data, eventBus, ruleset);
  }

  /**
   * Reconstruct a WorldStore from an already-parsed save object, avoiding a
   * redundant `JSON.stringify` → `JSON.parse` round-trip when the caller
   * already parsed an outer envelope (e.g. `Engine.deserialize`, CLI restore).
   */
  static deserializeObject(
    rawData: unknown,
    eventBus?: EventBus,
    ruleset?: RulesetDefinition,
  ): WorldStore {
    const data = rawData as { state: WorldState; rngState: number; rngDomains?: unknown };
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save file root must be a plain object, got ${describeJsonValue(data)}.`,
        hint: 'Expected an object with { state: { meta, ... }, rngState }.',
      });
    }
    if (
      !Object.hasOwn(data, 'state') ||
      typeof data.state !== 'object' ||
      data.state === null ||
      Array.isArray(data.state)
    ) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save file is missing required world state (state must be a plain object, got ${describeJsonValue(data.state)}).`,
        hint: 'Expected an object with { state: { meta, ... }, rngState }.',
      });
    }
    if (
      !Object.hasOwn(data.state, 'meta') ||
      typeof data.state.meta !== 'object' ||
      data.state.meta === null ||
      Array.isArray(data.state.meta)
    ) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save file is missing required world state.meta (state.meta must be a plain object, got ${describeJsonValue(data.state.meta)}).`,
        hint: 'Expected an object with { state: { meta, ... }, rngState }.',
      });
    }

    // A malformed/foreign save with a missing or non-numeric rngState would
    // otherwise slip through setState() and silently coerce the RNG stream to
    // the seed-0 position on the first draw (`undefined | 0 === 0`) — a
    // determinism corruption with no signal (v2.5 C3). Engine-produced saves
    // always carry a finite number here.
    if (typeof data.rngState !== 'number' || !Number.isFinite(data.rngState)) {
      throw new SaveLoadError({
        code: 'SAVE_MALFORMED',
        message: `Save rngState must be a finite number, got ${describeJsonValue(data.rngState)}.`,
        hint: 'Without a valid rngState the RNG would silently restart from the seed position, breaking replay determinism. The save is corrupt or was produced by an incompatible tool.',
      });
    }

    if (Object.hasOwn(data, 'rngDomains') && data.rngDomains !== undefined) {
      if (
        typeof data.rngDomains !== 'object' ||
        data.rngDomains === null ||
        Array.isArray(data.rngDomains)
      ) {
        throw new SaveLoadError({
          code: 'SAVE_MALFORMED',
          message: `Save rngDomains must be a plain object, got ${describeJsonValue(data.rngDomains)}.`,
          hint: 'The save file is corrupt or was not produced by this engine. Restore from a backup.',
        });
      }
      const badDomainKey = findForbiddenOwnKey(data.rngDomains as object);
      if (badDomainKey !== undefined) {
        throw new SaveLoadError({
          code: 'SAVE_MALFORMED',
          message: `Save rngDomains contains forbidden prototype key "${badDomainKey}".`,
          hint: 'The save file is corrupt or crafted. Restore from a backup.',
        });
      }
      for (const [domain, stateVal] of Object.entries(data.rngDomains as Record<string, unknown>)) {
        if (domain.length === 0) {
          throw new SaveLoadError({
            code: 'SAVE_MALFORMED',
            message: 'Save rngDomains contains an empty domain key "".',
            hint: 'Each RNG domain key must be a non-empty string. The save file is corrupt or crafted.',
          });
        }
        if (typeof stateVal !== 'number' || !Number.isFinite(stateVal)) {
          throw new SaveLoadError({
            code: 'SAVE_MALFORMED',
            message: `Save rngDomains["${domain}"] must be a finite number, got ${describeJsonValue(stateVal)}.`,
            hint: 'Without a finite numeric state the domain RNG stream cannot be reconstructed deterministically. Restore from a backup.',
          });
        }
      }
    }

    // Honor the save-version contract: check + migrate before adopting state.
    const migratedState = migrateSaveState(data.state);

    // Guard the meta fields fed back into construction AFTER migration, so a
    // future migration may backfill them for legacy saves (v2.5 C5 family).
    assertSaveMetaShape(migratedState.meta);

    // Guard the bulk state containers adopted below via Object.assign
    // (F-71a4c9de) — same post-migration placement, same structured
    // SaveLoadError contract as the meta guard above.
    assertSaveStateShape(migratedState);

    const manifest: GameManifest = {
      id: migratedState.meta.gameId,
      title: '',
      version: '',
      engineVersion: '0.1.0',
      ruleset: migratedState.meta.activeRuleset,
      modules: migratedState.meta.activeModules,
      contentPacks: [],
    };
    const store = new WorldStore({ manifest, seed: migratedState.meta.seed, ruleset });
    // Copy only allowlisted WorldState fields in canonical key order instead
    // of blind Object.assign, preventing own '__proto__' keys or unknown
    // properties from mutating the prototype or leaking onto store.state (F-bb57d141).
    store.state.meta = migratedState.meta;
    store.state.playerId = migratedState.playerId;
    store.state.locationId = migratedState.locationId;
    store.state.entities = migratedState.entities;
    store.state.zones = migratedState.zones;
    store.state.quests = migratedState.quests;
    store.state.factions = migratedState.factions;
    store.state.globals = migratedState.globals;
    store.state.modules = migratedState.modules;
    store.state.eventLog = migratedState.eventLog;
    store.state.pending = migratedState.pending;
    if (migratedState.narrator !== undefined) {
      store.state.narrator = migratedState.narrator;
    }
    if (migratedState.ruleProfiles !== undefined) {
      store.state.ruleProfiles = migratedState.ruleProfiles;
    }

    // idCounter rides along in meta via the Object.assign above. Back-compat:
    // a legacy save predating the field would resume at 0 and collide with ids
    // already in the eventLog — backfill from the highest counter seen.
    // Number.isFinite guards this identically to the seed/tick checks in
    // assertSaveMetaShape (F-28b5d9ed): a value that is typeof 'number' but
    // non-finite would otherwise defeat the backfill, and genId()'s
    // `(++counter).toString(36)` would mint the same degenerate id forever.
    if (typeof store.state.meta.idCounter !== 'number' || !Number.isFinite(store.state.meta.idCounter)) {
      store.state.meta.idCounter = highestIdCounter(store.state);
    }

    store.rng.setState(data.rngState);
    if (Object.hasOwn(data, 'rngDomains') && data.rngDomains !== undefined) {
      for (const [domain, stateVal] of Object.entries(data.rngDomains as Record<string, number>)) {
        store.domainRngs.set(domain, new SeededRNG(stateVal));
      }
    }
    if (eventBus) {
      (store as { events: EventBus }).events = eventBus;
    }
    return store;
  }
}

/**
 * Recover the highest counter value embedded in existing ids (format
 * `${prefix}_${base36}`). Used only to backfill meta.idCounter for legacy saves
 * that predate the field, so a reloaded game never re-mints a colliding id.
 */
function highestIdCounter(state: WorldState): number {
  let max = 0;
  const consider = (id: string | undefined): void => {
    if (!id) return;
    const underscore = id.lastIndexOf('_');
    if (underscore === -1) return;
    const n = parseInt(id.slice(underscore + 1), 36);
    if (Number.isFinite(n) && n > max) max = n;
  };
  consider(state.meta.worldId);
  for (const e of state.eventLog) {
    if (e && typeof e === 'object' && typeof e.id === 'string') consider(e.id);
  }
  for (const p of state.pending) {
    if (p && typeof p === 'object' && typeof p.id === 'string') consider(p.id);
  }
  for (const id of Object.keys(state.entities)) consider(id);
  return max;
}

function isPendingObject(value: unknown): value is PendingEffect {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function applyEventLogCompaction(
  state: WorldState,
  policy: EventLogRetention | undefined,
  emit: (payload: Record<string, unknown>) => ResolvedEvent,
): ResolvedEvent | undefined {
  if (!policy) return undefined;
  assertValidEventLogRetention(policy);
  if (policy.mode === 'keep-all') return undefined;

  const log = state.eventLog;
  const before = log.length;
  let kept: ResolvedEvent[];
  let minKeptTick: number | undefined;

  if (policy.mode === 'keep-last-ticks') {
    if (typeof policy.ticks !== 'number' || !Number.isFinite(policy.ticks) || policy.ticks < 0) {
      return undefined;
    }
    const ticks = Math.floor(policy.ticks);
    const minTick = state.meta.tick - ticks + (ticks > 0 ? 1 : 0);
    kept = log.filter((e) => e && typeof e.tick === 'number' && e.tick >= minTick);
    minKeptTick = minTick;
  } else if (policy.mode === 'checkpoint-compact') {
    const sealed = policy.sealedThroughTick;
    if (typeof sealed !== 'number' || !Number.isFinite(sealed)) {
      return undefined;
    }
    kept = log.filter((e) => e && typeof e.tick === 'number' && e.tick > sealed);
    minKeptTick = sealed + 1;
  } else {
    assertValidEventLogRetention(policy);
    return undefined;
  }

  const droppedCount = before - kept.length;
  if (droppedCount <= 0) return undefined;

  state.eventLog = kept;
  const payload: Record<string, unknown> = {
    mode: policy.mode,
    droppedCount,
    keptCount: kept.length,
  };
  if (minKeptTick !== undefined) payload.minKeptTick = minKeptTick;
  if (policy.mode === 'checkpoint-compact') {
    payload.sealedThroughTick = policy.sealedThroughTick;
  }
  return emit(payload);
}

/**
 * Compact a detached WorldState snapshot's eventLog in place without running
 * EventBus listeners or full SaveLoadError validation (F-9acb4693). Used by
 * Engine.serialize() so non-'keep-all' retention works consistently even when
 * state.playerId references a removed entity.
 */
export function compactEventLogState(
  state: WorldState,
  policy: EventLogRetention,
): ResolvedEvent | undefined {
  return applyEventLogCompaction(state, policy, (payload) => {
    if (typeof state.meta.idCounter !== 'number' || !Number.isFinite(state.meta.idCounter)) {
      state.meta.idCounter = highestIdCounter(state);
    }
    const event: ResolvedEvent = {
      id: `evt_${(++state.meta.idCounter).toString(36)}`,
      tick: state.meta.tick,
      type: 'event.log.compacted',
      payload,
    };
    state.eventLog.push(event);
    return event;
  });
}
