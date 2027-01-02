// Save-load hardening — dogfood v2.5 findings PC-2, PC-3, PC-6.
//
// PC-2: `Engine.deserialize` asserted the save meta BEFORE the migration chain
// ran, while `WorldStore.deserialize` asserts AFTER — so the two public load
// paths disagreed, and the Engine path foreclosed exactly the legacy-backfill
// migrations the post-migration assert exists to allow. These tests pin that a
// migration may backfill a missing meta field and BOTH load paths accept the
// legacy save — without weakening the same-version guards.
//
// PC-3: `meta.seed`/`meta.tick` were never type-validated on deserialize (only
// rngState/gameId/activeRuleset/activeModules were). A non-numeric tick loads
// clean and then `advanceTick()`'s `tick++` yields NaN — which is sticky, so
// every subsequent event carries `tick: NaN` with zero signal. These pin the
// structured SAVE_MALFORMED rejection, mirroring the rngState guard (C3).
//
// PC-6: the `migrateSaveState` forward-walk loop (sequential apply, per-step
// saveVersion advance, 100-iteration convergence guard) had NO test running a
// SUCCESSFUL migration — only the two rejection branches were covered. The
// first real SAVE_MIGRATIONS entry would have run through a completely
// unexercised mechanism. Fixture migrations are injected per-test and removed
// in afterEach — nothing fake ships in production code.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { Engine } from './engine.js';
import {
  WorldStore,
  SAVE_VERSION,
  SAVE_MIGRATIONS,
  SaveLoadError,
  migrateSaveState,
} from './world.js';
import { stateHash, canonicalStateHash } from './state-hash.js';
import type { EngineModule, ActionIntent, ResolvedEvent, WorldState, ZoneEntryGate } from './types.js';

const testManifest = {
  id: 'save-hardening-game',
  title: 'Save Hardening',
  version: '0.1.0',
  engineVersion: '0.1.0',
  ruleset: 'test',
  modules: ['echo'],
  contentPacks: [],
};

function echoModule(): EngineModule {
  return {
    id: 'echo',
    version: '0.1.0',
    register(ctx) {
      ctx.actions.registerVerb('echo', (action: ActionIntent): ResolvedEvent[] => [
        { id: '', tick: action.issuedAtTick, type: 'test.echo', actorId: action.actorId, payload: {} },
      ]);
    },
  };
}

function savedGame(seed: number): string {
  const engine = new Engine({ manifest: testManifest, seed, modules: [echoModule()] });
  engine.store.addEntity({
    id: 'hero', blueprintId: 'bp', type: 'player', name: 'Hero',
    tags: [], stats: {}, resources: {}, statuses: [],
  });
  engine.store.state.playerId = 'hero';
  engine.submitAction('echo');
  return engine.serialize();
}

// Fixture-migration bookkeeping: SAVE_MIGRATIONS is a mutable module-level
// registry, so every key a test injects is recorded and removed afterEach —
// a leaked fixture migration must never bleed into other tests (or ship).
const injectedVersions: string[] = [];
function injectMigration(fromVersion: string, migrate: (state: WorldState) => WorldState): void {
  SAVE_MIGRATIONS[fromVersion] = migrate;
  injectedVersions.push(fromVersion);
}
afterEach(() => {
  for (const v of injectedVersions.splice(0)) {
    delete SAVE_MIGRATIONS[v];
  }
});

describe('pc2 — both load paths assert meta AFTER migration (legacy backfill works)', () => {
  it('pc2-001: Engine.deserialize accepts a legacy save whose migration backfills a missing meta field', () => {
    const parsed = JSON.parse(savedGame(11));
    // A legacy save predating the activeModules field, at an older version.
    delete parsed.world.state.meta.activeModules;
    parsed.world.state.meta.saveVersion = '0.900.0';

    injectMigration('0.900.0', (state) => {
      state.meta.activeModules = state.meta.activeModules ?? ['echo'];
      state.meta.saveVersion = SAVE_VERSION;
      return state;
    });

    // At HEAD this threw SAVE_MALFORMED: the Engine path asserted the
    // PRE-migration meta, so the backfill migration never got the chance.
    const loaded = Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] });
    expect(loaded.world.meta.activeModules).toEqual(['echo']);
    expect(loaded.world.meta.saveVersion).toBe(SAVE_VERSION);

    // The loaded engine is fully wired: the backfilled save keeps playing.
    const events = loaded.submitAction('echo');
    expect(events.some((e) => e.type === 'test.echo')).toBe(true);
  });

  it('pc2-002: WorldStore.deserialize accepts the same legacy save (path parity)', () => {
    const parsed = JSON.parse(savedGame(11));
    delete parsed.world.state.meta.activeModules;
    parsed.world.state.meta.saveVersion = '0.900.0';

    injectMigration('0.900.0', (state) => {
      state.meta.activeModules = state.meta.activeModules ?? ['echo'];
      state.meta.saveVersion = SAVE_VERSION;
      return state;
    });

    const restored = WorldStore.deserialize(JSON.stringify(parsed.world));
    expect(restored.state.meta.activeModules).toEqual(['echo']);
    expect(restored.state.meta.saveVersion).toBe(SAVE_VERSION);
  });

  it('pc2-003: guard NOT weakened — a same-version save missing activeModules still fails both paths', () => {
    // No migration can run (already at SAVE_VERSION), so the post-migration
    // assert must still reject — deferring the assert is not disabling it.
    const engineSave = JSON.parse(savedGame(12));
    delete engineSave.world.state.meta.activeModules;
    try {
      Engine.deserialize(JSON.stringify(engineSave), { modules: [echoModule()] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('activeModules');
    }

    try {
      WorldStore.deserialize(JSON.stringify(engineSave.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('activeModules');
    }
  });
});

describe('pc3 — meta.seed / meta.tick are type-validated on deserialize', () => {
  it('pc3-001: WorldStore.deserialize rejects a non-numeric meta.tick (string) with SAVE_MALFORMED naming the field', () => {
    const parsed = JSON.parse(savedGame(13));
    parsed.world.state.meta.tick = 'abc';
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('tick');
      expect((e as SaveLoadError).hint).toBeTruthy();
    }
  });

  it('pc3-002: Engine.deserialize rejects a non-numeric meta.tick (the sticky-NaN path)', () => {
    const parsed = JSON.parse(savedGame(13));
    parsed.world.state.meta.tick = 'abc';
    expect(() => Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] }))
      .toThrow(SaveLoadError);
  });

  it('pc3-003: WorldStore.deserialize rejects a null meta.tick', () => {
    const parsed = JSON.parse(savedGame(13));
    parsed.world.state.meta.tick = null;
    expect(() => WorldStore.deserialize(JSON.stringify(parsed.world))).toThrow(SaveLoadError);
  });

  it('pc3-004: WorldStore.deserialize rejects a non-numeric meta.seed (object) with SAVE_MALFORMED naming the field', () => {
    const parsed = JSON.parse(savedGame(13));
    parsed.world.state.meta.seed = {};
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('seed');
    }
  });

  it('pc3-005: Engine.deserialize rejects a non-numeric meta.seed (string)', () => {
    const parsed = JSON.parse(savedGame(13));
    parsed.world.state.meta.seed = 'not-a-seed';
    expect(() => Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] }))
      .toThrow(SaveLoadError);
  });

  it('pc3-006: control — a valid engine-produced save still round-trips byte-identically', () => {
    const saved = savedGame(14);
    const loaded = Engine.deserialize(saved, { modules: [echoModule()] });
    expect(loaded.serialize()).toBe(saved);
  });
});

// F-28b5d9ed: the idCounter backfill guard checked only `typeof !== 'number'`,
// unlike the sibling seed/tick guards above which additionally require
// Number.isFinite. A value that is typeof 'number' but non-finite (e.g.
// Infinity) would defeat the backfill and stick genId() on a degenerate id
// forever. Unlike seed/tick this guard does not throw — it backfills — so the
// test pins that the backfill runs instead of leaving a non-finite value in
// place.
//
// A live JS Infinity/NaN cannot reach this guard through a real save:
// JSON.stringify(Infinity) serializes to `null`, which the pre-existing
// typeof check already caught. `1e400` is valid JSON number syntax that
// overflows to Infinity once JS parses the double — typeof 'number', not
// finite — the exact shape only the new Number.isFinite half of the guard
// catches, so the fixture is built via text substitution, not
// JSON.stringify(parsed).
describe('F-28b5d9ed — meta.idCounter backfill guard also checks Number.isFinite', () => {
  it('WorldStore.deserialize backfills an idCounter that is typeof "number" but non-finite (1e400 overflow)', () => {
    const parsed = JSON.parse(savedGame(15));
    const worldJson = JSON.stringify(parsed.world).replace(/"idCounter":\d+/, '"idCounter":1e400');

    // Sanity: the substitution landed and parses to a non-finite number, or
    // this test is not exercising what it claims to.
    const sanity = JSON.parse(worldJson) as { state: { meta: { idCounter: number } } };
    expect(sanity.state.meta.idCounter).toBe(Infinity);

    const restored = WorldStore.deserialize(worldJson);

    // RED without the fix: typeof Infinity === 'number' passed the old
    // typeof-only guard unchanged, so idCounter stayed Infinity here.
    expect(Number.isFinite(restored.state.meta.idCounter)).toBe(true);
  });

  it('control — a valid finite idCounter is left untouched (no spurious backfill)', () => {
    const parsed = JSON.parse(savedGame(16));
    const original = parsed.world.state.meta.idCounter as number;
    expect(Number.isFinite(original)).toBe(true);

    const restored = WorldStore.deserialize(JSON.stringify(parsed.world));
    expect(restored.state.meta.idCounter).toBe(original);
  });
});

describe('pc6 — migrateSaveState success path (the loop itself, not just its rejections)', () => {
  it('pc6-001: a registered forward migration runs and upgrades the state through WorldStore.deserialize', () => {
    const store = new WorldStore({ manifest: testManifest, seed: 5 });
    store.setGlobal('progress', 3);
    const parsed = JSON.parse(store.serialize());
    parsed.state.meta.saveVersion = '0.901.0';

    injectMigration('0.901.0', (state) => {
      // A realistic shape migration: rename a global.
      state.globals.progressPoints = state.globals.progress ?? 0;
      delete state.globals.progress;
      state.meta.saveVersion = SAVE_VERSION;
      return state;
    });

    const restored = WorldStore.deserialize(JSON.stringify(parsed));
    expect(restored.getGlobal('progressPoints')).toBe(3);
    expect(restored.getGlobal('progress')).toBeUndefined();
    expect(restored.state.meta.saveVersion).toBe(SAVE_VERSION);
  });

  it('pc6-002: a multi-step chain applies migrations in order, advancing saveVersion step by step', () => {
    const store = new WorldStore({ manifest: testManifest, seed: 6 });
    store.state.meta.saveVersion = '0.902.0';

    // Each fixture records the version it OBSERVED on entry, proving the loop
    // hands each migration a state at exactly the version its key names.
    const observed: string[] = [];
    injectMigration('0.902.0', (state) => {
      observed.push(state.meta.saveVersion);
      state.meta.saveVersion = '0.903.0';
      return state;
    });
    injectMigration('0.903.0', (state) => {
      observed.push(state.meta.saveVersion);
      state.meta.saveVersion = SAVE_VERSION;
      return state;
    });

    const migrated = migrateSaveState(store.state);
    expect(observed).toEqual(['0.902.0', '0.903.0']);
    expect(migrated.meta.saveVersion).toBe(SAVE_VERSION);
  });

  it('pc6-003: the convergence guard fires with a structured error when a migration fails to advance saveVersion', () => {
    const store = new WorldStore({ manifest: testManifest, seed: 7 });
    store.state.meta.saveVersion = '0.904.0';

    // A buggy migration that never advances meta.saveVersion — the loop must
    // halt via the 100-iteration guard, not spin forever.
    injectMigration('0.904.0', (state) => state);

    try {
      migrateSaveState(store.state);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_VERSION_UNSUPPORTED');
      expect((e as SaveLoadError).message).toContain('did not converge');
      expect((e as SaveLoadError).message).toContain('0.904.0');
      expect((e as SaveLoadError).hint).toBeTruthy();
    }
  });

  it('pc6-004: no fixture migration leaks — SAVE_MIGRATIONS is empty between tests', () => {
    // Meta-test for the fixture discipline itself: afterEach must have removed
    // every injected key, so production SAVE_MIGRATIONS stays exactly as
    // shipped (empty at v1.0.0).
    expect(Object.keys(SAVE_MIGRATIONS)).toEqual([]);
  });
});

// dogfood/v2.6 core-spine amend, F-e53d5e91: Engine.deserialize read
// `data.actionLog` with an `as`-cast and no runtime check, then did
// `engine.actionLog = data.actionLog ? [...data.actionLog] : [];`. Every
// OTHER field this method reads from a save is validated with a structured
// SaveLoadError before use (assertSaveMetaShape, the rngState guard); this
// pins the same treatment for actionLog: a non-iterable truthy value
// (number/boolean/plain object) must raise SAVE_MALFORMED instead of a raw
// TypeError, and a JSON STRING must be rejected instead of silently spreading
// into an array of single characters.
describe('core-spine — Engine.deserialize validates actionLog shape (F-e53d5e91)', () => {
  it('rejects a non-array actionLog (plain object) with SAVE_MALFORMED naming the field', () => {
    const parsed = JSON.parse(savedGame(21));
    parsed.actionLog = { not: 'an array' };
    try {
      Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('actionLog');
      expect((e as SaveLoadError).hint).toBeTruthy();
    }
  });

  it('rejects a non-array actionLog (number) instead of raw-throwing a TypeError out of the spread', () => {
    const parsed = JSON.parse(savedGame(21));
    parsed.actionLog = 42;
    expect(() => Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] }))
      .toThrow(SaveLoadError);
  });

  it('rejects a non-array actionLog (boolean)', () => {
    const parsed = JSON.parse(savedGame(21));
    parsed.actionLog = true;
    expect(() => Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] }))
      .toThrow(SaveLoadError);
  });

  it('rejects a STRING actionLog instead of silently spreading into an array of single characters', () => {
    const parsed = JSON.parse(savedGame(21));
    parsed.actionLog = 'not-an-array-but-iterable';
    try {
      Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
    }
  });

  it('accepts a missing actionLog (defaults to [])', () => {
    const parsed = JSON.parse(savedGame(21));
    delete parsed.actionLog;
    const loaded = Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] });
    expect(loaded.getActionLog()).toEqual([]);
  });

  it('rejects a null actionLog with SAVE_MALFORMED (F-ae62e975)', () => {
    const parsed = JSON.parse(savedGame(21));
    parsed.actionLog = null;
    try {
      Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('actionLog');
    }
  });

  it('control — a valid actionLog array still round-trips through deserialize', () => {
    const saved = savedGame(22);
    const parsed = JSON.parse(saved);
    expect(Array.isArray(parsed.actionLog)).toBe(true);
    expect(parsed.actionLog.length).toBeGreaterThan(0);
    const loaded = Engine.deserialize(saved, { modules: [echoModule()] });
    expect(loaded.getActionLog()).toEqual(parsed.actionLog);
  });
});

// dogfood/v2.6 core-spine amend, F-71a4c9de: WorldStore.deserialize validated
// rngState, saveVersion, and every reconstruction-critical meta field with a
// structured SaveLoadError — then adopted the ACTUAL game-state payload
// (entities/zones/quests/factions/globals/modules/eventLog/pending/playerId/
// locationId) via a blind `Object.assign(store.state, migratedState)` with
// ZERO shape validation. Reproduced failure classes:
//   (1) `playerId: 99` (number) loads clean, and `entities[99]` silently
//       reads `entities["99"]` (JS object keys are strings) — a WRONG-entity
//       identity corruption with no signal.
//   (2) `entities: null` loads clean, then getEntity() raw-throws a
//       TypeError far downstream; `eventLog: "some string"` loads clean, then
//       recordEvent() raw-throws `push is not a function`.
// These pin the same structured SAVE_MALFORMED treatment every sibling field
// already gets: fail loud + named-field at the load boundary.
describe('core-spine — WorldStore.deserialize validates bulk state shape (F-71a4c9de)', () => {
  it('rejects a numeric playerId instead of silently resolving a WRONG entity', () => {
    const parsed = JSON.parse(savedGame(31));
    // An unrelated entity whose id happens to be the string "99" — the exact
    // silent-misresolution target from the finding.
    parsed.world.state.entities['99'] = {
      ...parsed.world.state.entities.hero, id: '99', name: 'Impostor',
    };
    parsed.world.state.playerId = 99;
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('playerId');
      expect((e as SaveLoadError).hint).toBeTruthy();
    }
  });

  it('rejects a playerId that does not resolve to any entity in the save', () => {
    const parsed = JSON.parse(savedGame(31));
    parsed.world.state.playerId = 'ghost-of-a-renamed-entity';
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('playerId');
    }
  });

  it('accepts the empty-string playerId of a pre-player save (constructor default)', () => {
    // A fresh store serialized before any player entity exists carries
    // playerId '' and entities {} — that is a legitimate engine-produced
    // save (the pc6 fixtures rely on it) and must keep loading.
    const store = new WorldStore({ manifest: testManifest, seed: 41 });
    const restored = WorldStore.deserialize(store.serialize());
    expect(restored.state.playerId).toBe('');
  });

  it('rejects entities: null (previously loaded clean, then getEntity raw-threw downstream)', () => {
    const parsed = JSON.parse(savedGame(32));
    parsed.world.state.entities = null;
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('entities');
      expect((e as SaveLoadError).hint).toBeTruthy();
    }
  });

  it('rejects entities as an array (typeof [] === "object" must not slip through)', () => {
    const parsed = JSON.parse(savedGame(32));
    parsed.world.state.entities = [{ id: 'hero' }];
    expect(() => WorldStore.deserialize(JSON.stringify(parsed.world))).toThrow(SaveLoadError);
  });

  it('rejects a string eventLog (previously loaded clean, then recordEvent raw-threw "push is not a function")', () => {
    const parsed = JSON.parse(savedGame(32));
    parsed.world.state.eventLog = 'some string';
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
      expect((e as SaveLoadError).message).toContain('eventLog');
    }
  });

  it('rejects a non-array pending', () => {
    const parsed = JSON.parse(savedGame(32));
    parsed.world.state.pending = { sneaky: true };
    expect(() => WorldStore.deserialize(JSON.stringify(parsed.world))).toThrow(SaveLoadError);
  });

  it('rejects null/array/scalar for every remaining bulk container, naming the field', () => {
    const corruptions: Array<[string, unknown]> = [
      ['zones', null],
      ['quests', 42],
      ['factions', 'nope'],
      ['globals', []],
      ['modules', true],
    ];
    for (const [field, bad] of corruptions) {
      const parsed = JSON.parse(savedGame(33));
      parsed.world.state[field] = bad;
      try {
        WorldStore.deserialize(JSON.stringify(parsed.world));
        throw new Error(`should have thrown for ${field}`);
      } catch (e) {
        expect(e, field).toBeInstanceOf(SaveLoadError);
        expect((e as SaveLoadError).code, field).toBe('SAVE_MALFORMED');
        expect((e as SaveLoadError).message, field).toContain(field);
      }
    }
  });

  it('rejects a non-string locationId', () => {
    const parsed = JSON.parse(savedGame(33));
    parsed.world.state.locationId = 7;
    try {
      WorldStore.deserialize(JSON.stringify(parsed.world));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).message).toContain('locationId');
    }
  });

  it('Engine.deserialize rejects the same corruption (single load authority)', () => {
    const parsed = JSON.parse(savedGame(34));
    parsed.world.state.entities = null;
    expect(() => Engine.deserialize(JSON.stringify(parsed), { modules: [echoModule()] }))
      .toThrow(SaveLoadError);
  });

  it('control — a valid engine-produced save still round-trips byte-identically', () => {
    const saved = savedGame(35);
    const loaded = Engine.deserialize(saved, { modules: [echoModule()] });
    expect(loaded.serialize()).toBe(saved);
  });
});

describe('Wave 14 — F-b3865c63 deserialize root/nested errors & modifyResource infinity clamp', () => {
  it('F-b3865c63: WorldStore.deserialize distinguishes non-object/array roots from missing state and state.meta', () => {
    for (const [input, expectedGot] of [
      ['null', 'got null'],
      ['[]', 'got an array'],
      ['123', 'got number'],
      ['"str"', 'got string'],
    ] as const) {
      try {
        WorldStore.deserialize(input);
        throw new Error(`should have thrown for ${input}`);
      } catch (e) {
        expect(e).toBeInstanceOf(SaveLoadError);
        expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((e as SaveLoadError).message).toContain(expectedGot);
        expect((e as SaveLoadError).message).toContain('root');
      }
    }

    try {
      WorldStore.deserialize('{"rngState":1}');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).message).toContain('world state');
      expect((e as SaveLoadError).message).toContain('undefined (missing)');
    }

    try {
      WorldStore.deserialize('{"state":{},"rngState":1}');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).message).toContain('state.meta');
      expect((e as SaveLoadError).message).toContain('undefined (missing)');
    }
  });

  it('F-b3865c63: Engine.deserialize distinguishes non-object/array roots from missing world, world.state, and world.state.meta', () => {
    for (const [input, expectedGot] of [
      ['null', 'got null'],
      ['[]', 'got an array'],
      ['42', 'got number'],
    ] as const) {
      try {
        Engine.deserialize(input);
        throw new Error(`should have thrown for ${input}`);
      } catch (e) {
        expect(e).toBeInstanceOf(SaveLoadError);
        expect((e as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((e as SaveLoadError).message).toContain(expectedGot);
        expect((e as SaveLoadError).message).toContain('root');
      }
    }

    try {
      Engine.deserialize('{"world":{}}');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).message).toContain('world.state');
    }

    try {
      Engine.deserialize('{"world":{"state":{}}}');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(SaveLoadError);
      expect((e as SaveLoadError).message).toContain('world.state.meta');
    }
  });

  it('WorldStore.modifyResource clamps unbounded overflow sums to finite bounds', () => {
    const store = new WorldStore({ manifest: testManifest, seed: 1 });
    store.addEntity({
      id: 'hero',
      blueprintId: 'bp',
      type: 'player',
      name: 'Hero',
      tags: [],
      stats: {},
      resources: { gold: Number.MAX_VALUE },
      statuses: [],
    });
    const result = store.modifyResource('hero', 'gold', Number.MAX_VALUE);
    expect(Number.isFinite(result)).toBe(true);
    expect(result).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(store.getResource('hero', 'gold'))).toBe(true);
  });
});

describe('Wave 20 — F-b40c2837 ZoneState.edgeGates contract & save hardening', () => {
  it('preserves byte-identical serialize(), stateHash(), and canonicalStateHash() for legacy neighbors-only worlds when edgeGates is omitted', () => {
    const storeA = new WorldStore({ manifest: testManifest, seed: 42 });
    const storeB = new WorldStore({ manifest: testManifest, seed: 42 });

    storeA.addZone({
      id: 'courtyard',
      roomId: 'room-1',
      name: 'Courtyard',
      tags: ['exterior'],
      neighbors: ['sanctum', 'cellar'],
    });
    storeB.addZone({
      id: 'courtyard',
      roomId: 'room-1',
      name: 'Courtyard',
      tags: ['exterior'],
      neighbors: ['sanctum', 'cellar'],
    });

    const jsonA = storeA.serialize();
    const jsonB = storeB.serialize();
    expect(jsonA).toBe(jsonB);
    expect(jsonA).not.toContain('edgeGates');
    expect(stateHash(storeA.state)).toBe(stateHash(storeB.state));
    expect(canonicalStateHash(storeA.state)).toBe(canonicalStateHash(storeB.state));

    // Re-serializing after deserialize also stays 100% byte-identical and hash-identical.
    const restored = WorldStore.deserialize(jsonA);
    expect(restored.serialize()).toBe(jsonA);
    expect(stateHash(restored.state)).toBe(stateHash(storeA.state));
    expect(canonicalStateHash(restored.state)).toBe(canonicalStateHash(storeA.state));
    expect(restored.getZone('courtyard')?.edgeGates).toBeUndefined();
  });

  it('round-trips populated ZoneState.edgeGates cleanly through WorldStore and Engine deserialize', () => {
    const engine = new Engine({ manifest: testManifest, seed: 77, modules: [echoModule()] });
    engine.store.addEntity({
      id: 'hero',
      blueprintId: 'bp',
      type: 'player',
      name: 'Hero',
      tags: [],
      stats: {},
      resources: {},
      statuses: [],
      zoneId: 'courtyard',
    });
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'courtyard';

    const hardGate: ZoneEntryGate = {
      conditions: [{ type: 'has-item', params: { itemId: 'iron-key', minQty: 1 } }],
      mode: 'hard',
      reason: 'The sanctum door is bolted shut.',
    };
    const softGate: ZoneEntryGate = {
      conditions: [{ type: 'flag', params: { key: 'torch_lit', value: true } }],
      mode: 'soft',
      reason: 'Darkness gathers on the cellar stairs.',
    };
    engine.store.addZone({
      id: 'courtyard',
      roomId: 'room-1',
      name: 'Courtyard',
      tags: ['exterior'],
      neighbors: ['sanctum', 'cellar'],
      edgeGates: {
        sanctum: hardGate,
        cellar: softGate,
      },
    });

    const saved = engine.serialize();
    const restoredEngine = Engine.deserialize(saved, { modules: [echoModule()] });
    expect(restoredEngine.serialize()).toBe(saved);
    expect(restoredEngine.store.getZone('courtyard')?.edgeGates).toEqual({
      sanctum: hardGate,
      cellar: softGate,
    });
    expect(restoredEngine.hash()).toBe(engine.hash());
  });

  it('rejects polluted or malformed ZoneState.edgeGates with structured SAVE_MALFORMED', () => {
    const baseStore = new WorldStore({ manifest: testManifest, seed: 19 });
    baseStore.addZone({
      id: 'hub',
      roomId: 'r-hub',
      name: 'Hub',
      tags: [],
      neighbors: ['vault'],
      edgeGates: {
        vault: {
          conditions: [{ type: 'flag', params: { key: 'open', value: true } }],
          mode: 'hard',
          reason: 'Locked',
        },
      },
    });
    const baseJson = baseStore.serialize();

    const mutate = (fn: (parsed: { state: { zones: Record<string, Record<string, unknown>> } }) => void): string => {
      const parsed = JSON.parse(baseJson) as { state: { zones: Record<string, Record<string, unknown>> } };
      fn(parsed);
      return JSON.stringify(parsed);
    };

    const cases: Array<[string, string, RegExp]> = [
      ['non-object edgeGates (null)', mutate((p) => { p.state.zones.hub.edgeGates = null; }), /edgeGates/],
      ['array edgeGates', mutate((p) => { p.state.zones.hub.edgeGates = []; }), /edgeGates/],
      ['empty target zone key', mutate((p) => { p.state.zones.hub.edgeGates = { '': { conditions: [], mode: 'hard' } }; }), /edgeGates/],
      ['non-object gate entry', mutate((p) => { p.state.zones.hub.edgeGates = { vault: 'hard' }; }), /edgeGates\["vault"\]/],
      ['invalid gate mode', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: [], mode: 'maybe' } }; }), /\.mode/],
      ['non-array conditions', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: {}, mode: 'hard' } }; }), /\.conditions/],
      ['non-object condition item', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: ['flag'], mode: 'hard' } }; }), /\.conditions\[0\]/],
      ['empty condition type', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: [{ type: '' }], mode: 'hard' } }; }), /\.conditions\[0\]\.type/],
      ['non-object condition params', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: [{ type: 'flag', params: [] }], mode: 'hard' } }; }), /\.conditions\[0\]\.params/],
      ['non-string reason', mutate((p) => { p.state.zones.hub.edgeGates = { vault: { conditions: [], mode: 'soft', reason: 123 } }; }), /\.reason/],
      [
        '__proto__ key on edgeGates',
        baseJson.replace('"edgeGates":{', '"edgeGates":{"__proto__":{"conditions":[],"mode":"hard"},'),
        /__proto__/,
      ],
      [
        'constructor key on edgeGates',
        baseJson.replace('"edgeGates":{', '"edgeGates":{"constructor":{"conditions":[],"mode":"hard"},'),
        /constructor/,
      ],
      [
        'prototype key on condition params',
        baseJson.replace('"params":{', '"params":{"prototype":true,'),
        /prototype/,
      ],
      [
        '__proto__ key on gate object',
        baseJson.replace('"mode":"hard"', '"__proto__":{},"mode":"hard"'),
        /__proto__/,
      ],
    ];

    for (const [label, payload, pattern] of cases) {
      try {
        WorldStore.deserialize(payload);
        throw new Error(`expected SAVE_MALFORMED for ${label}`);
      } catch (e) {
        expect(e, label).toBeInstanceOf(SaveLoadError);
        expect((e as SaveLoadError).code, label).toBe('SAVE_MALFORMED');
        expect((e as SaveLoadError).message, label).toMatch(pattern);
      }
    }
  });
});

describe('single-pass serialization & deserialization (no redundant JSON round-trips)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Engine.serialize performs a single JSON.stringify and zero JSON.parse calls (default and compacted)', () => {
    const engine = new Engine({
      manifest: testManifest,
      seed: 101,
      modules: [echoModule()],
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 1 },
    });
    engine.store.addZone({ id: 'z1', roomId: 'r1', name: 'Start', tags: [], neighbors: [] });
    engine.store.addEntity({
      id: 'hero',
      blueprintId: 'hero',
      type: 'player',
      name: 'Hero',
      tags: ['player'],
      stats: { vigor: 5 },
      resources: { hp: 10 },
      statuses: [],
      zoneId: 'z1',
    });
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'z1';
    engine.submitAction('echo');
    engine.submitAction('echo');
    engine.submitAction('echo');

    const liveEventCount = engine.world.eventLog.length;
    const liveIdCounter = engine.world.meta.idCounter;
    const liveHash = engine.hash();

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');

    const saved = engine.serialize();

    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(0);

    // Live state must remain completely untouched by copy-on-write compaction.
    expect(engine.world.eventLog.length).toBe(liveEventCount);
    expect(engine.world.meta.idCounter).toBe(liveIdCounter);
    expect(engine.hash()).toBe(liveHash);

    stringifySpy.mockRestore();
    parseSpy.mockRestore();

    const parsed = JSON.parse(saved) as { world: { state: { eventLog: Array<{ type: string }> } } };
    expect(parsed.world.state.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(true);
    expect(parsed.world.state.eventLog.length).toBeLessThan(liveEventCount);
  });

  it('Engine.deserialize performs a single JSON.parse and zero JSON.stringify calls', () => {
    const saved = savedGame(102);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');

    const restored = Engine.deserialize(saved, { modules: [echoModule()] });

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledTimes(0);

    stringifySpy.mockRestore();
    parseSpy.mockRestore();

    expect(restored.serialize()).toBe(saved);
  });

  it('WorldStore.deserializeObject rejects malformed non-object inputs with SAVE_MALFORMED', () => {
    for (const bad of [undefined, null, 'str', 42, []]) {
      expect(() => WorldStore.deserializeObject(bad)).toThrow(SaveLoadError);
    }
  });
});
