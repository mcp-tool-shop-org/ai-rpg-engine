// Wave 9 Stage C core-domain amend regression tests.
// Covers every core finding in wave-9/core-domain.md:
// F-10c5e956, F-110c3bf4, F-1b3c6e08, F-42d31491, F-44e9ba72,
// F-56f5df4a, F-5ec2389f, F-67445698, F-69c72167, F-aced85d3,
// F-ae2e7176, F-ae62e975, F-afcf592c, F-bca3e8c4, F-f4a7eb18.

import { describe, it, expect } from 'vitest';
import {
  ActionDispatcher,
  Engine,
  FormulaRegistry,
  PresentationChannels,
  RngError,
  SaveLoadError,
  SeededRNG,
  WorldStore,
  assertSaveMetaShape,
  createTestEngine,
  migrateSaveState,
  validateDigestState,
  type ActionIntent,
  type EngineModule,
  type EntityState,
  type EventChannel,
  type GameManifest,
  type ResolvedEvent,
  type ZoneState,
} from './index.js';

const manifest: GameManifest = {
  id: 'wave9-test',
  title: 'Wave 9 Core Amend',
  version: '0.1.0',
  engineVersion: '0.1.0',
  ruleset: 'test',
  modules: [],
  contentPacks: [],
};

function hero(id = 'hero'): EntityState {
  return {
    id,
    blueprintId: 'hero',
    type: 'player',
    name: 'Hero',
    tags: ['player'],
    stats: { vigor: 5 },
    resources: { hp: 20 },
    statuses: [],
    zoneId: 'start',
  };
}

function zone(id = 'start'): ZoneState {
  return {
    id,
    roomId: 'r1',
    name: 'Start',
    tags: [],
    neighbors: [],
  };
}

function echoMod(id = 'echo'): EngineModule {
  return {
    id,
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('echo', (action: ActionIntent): ResolvedEvent[] => [
        { id: '', tick: action.issuedAtTick, type: 'test.echo', actorId: action.actorId, payload: {} },
      ]);
    },
  };
}

describe('F-10c5e956 — PresentationChannels guards fingerprinting and cloning', () => {
  function evt(id: string, channels: EventChannel[] = ['objective', 'system']): ResolvedEvent {
    return {
      id,
      tick: 1,
      type: 'test.event',
      payload: { ok: true },
      presentation: { channels },
    };
  }

  it('fails closed on a filter producing circular output while sibling channels and later events present', () => {
    const errors: Array<{ channel: EventChannel; id: string }> = [];
    const channels = new PresentationChannels({
      onFilterError: (_err, event, channel) => errors.push({ channel, id: event.id }),
    });
    channels.addFilter('objective', (event) => {
      const cyc: Record<string, unknown> = {};
      cyc.self = cyc;
      event.payload.cycle = cyc;
      return event;
    });

    const out = channels.presentAll([evt('e1'), evt('e2')]);
    expect(out.filter((r) => r._channel === 'objective')).toHaveLength(0);
    expect(out.filter((r) => r._channel === 'system').map((r) => r.id)).toEqual(['e1', 'e2']);
    expect(errors).toEqual([
      { channel: 'objective', id: 'e1' },
      { channel: 'objective', id: 'e2' },
    ]);
  });

  it('fails closed on a filter producing BigInt output', () => {
    const errors: unknown[] = [];
    const channels = new PresentationChannels({
      onFilterError: (err) => errors.push(err),
    });
    channels.addFilter('objective', (event) => {
      event.payload.big = BigInt(42);
      return event;
    });
    const out = channels.present(evt('e-big', ['objective', 'system']));
    expect(out.map((r) => r._channel)).toEqual(['system']);
    expect(errors).toHaveLength(1);
  });

  it('guards unserializable or non-cloneable source events so presentAll does not abort', () => {
    const errors: Array<{ id: string; channel: EventChannel }> = [];
    const channels = new PresentationChannels({
      onFilterError: (_err, event, channel) => errors.push({ id: event.id, channel }),
    });
    const badBigInt = evt('bad-bigint', ['objective']);
    badBigInt.payload.big = BigInt(9);
    const badFn = evt('bad-fn', ['objective']);
    badFn.payload.fn = () => 1;

    const out = channels.presentAll([badBigInt, badFn, evt('good', ['objective'])]);
    expect(out.map((r) => r.id)).toEqual(['good']);
    expect(errors.map((e) => e.id)).toEqual(['bad-bigint', 'bad-fn']);
  });
});

describe('F-110c3bf4 — SeededRNG int() overflow and setState() validation', () => {
  it('throws RngError without consuming a draw when max - min + 1 overflows to Infinity', () => {
    const rng = new SeededRNG(42);
    const before = rng.getState();
    try {
      rng.int(-1e308, 1e308);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(RngError);
      expect((err as RngError).code).toBe('RNG_RANGE_INVALID');
    }
    expect(rng.getState()).toBe(before);
  });

  it('throws RngError on non-finite setState() without corrupting state', () => {
    const rng = new SeededRNG(77);
    const before = rng.getState();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined as unknown as number]) {
      try {
        rng.setState(bad);
        throw new Error('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(RngError);
        expect((err as RngError).code).toBe('RNG_STATE_INVALID');
      }
    }
    expect(rng.getState()).toBe(before);
  });
});

describe('F-1b3c6e08 — onModuleError fallback to onListenerError preserves tick, phase, and reason', () => {
  it('attributes mid-game onRound and teardown errors to current store.tick with phase and reason', () => {
    const seen: Array<{ tick: number; type: string; payload: Record<string, unknown> }> = [];
    const flaky: EngineModule = {
      id: 'flaky',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('wait', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'test.wait', actorId: action.actorId, payload: {} },
        ]);
        ctx.lifecycle.onRound(() => {
          throw new Error('round-kaboom');
        });
      },
      teardown() {
        throw new Error('teardown-kaboom');
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['flaky'] },
      seed: 1,
      modules: [flaky],
      onListenerError: (_err, event) => {
        seen.push({ tick: event.tick, type: event.type, payload: event.payload });
      },
    });
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';
    engine.submitAction('wait');
    engine.submitAction('wait');
    expect(engine.tick).toBe(2);

    engine.advanceRound(1);
    expect(engine.tick).toBe(3);
    engine.shutdown();

    const roundErr = seen.find((e) => e.type === 'module.round.failed');
    expect(roundErr).toEqual({
      tick: 2,
      type: 'module.round.failed',
      payload: { moduleId: 'flaky', phase: 'round', reason: 'round-kaboom' },
    });
    const teardownErr = seen.find((e) => e.type === 'module.teardown.failed');
    expect(teardownErr).toEqual({
      tick: 3,
      type: 'module.teardown.failed',
      payload: { moduleId: 'flaky', phase: 'teardown', reason: 'teardown-kaboom' },
    });
  });
});

describe('F-42d31491 — testEngine lookups enforce Object.hasOwn prototype-key guard', () => {
  it('throws not-found for prototype keys in entity(), player(), and currentZone()', () => {
    const engine = createTestEngine({
      modules: [],
      entities: [hero()],
      zones: [zone()],
      playerId: 'constructor',
      startZone: 'toString',
    });
    expect(() => engine.entity('constructor')).toThrow(/Entity "constructor" not found/);
    expect(() => engine.entity('toString')).toThrow(/Entity "toString" not found/);
    expect(() => engine.player()).toThrow(/Player "constructor" not found/);
    expect(() => engine.currentZone()).toThrow(/Zone "toString" not found/);
  });
});

describe('F-44e9ba72 — assertSaveMetaShape validates plain object and forbidden own keys on meta', () => {
  it('rejects null, primitive, and array meta as non-plain-object SAVE_MALFORMED', () => {
    for (const bad of [null, undefined, 42, 'meta', []]) {
      try {
        assertSaveMetaShape(bad);
        throw new Error('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(SaveLoadError);
        expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((err as SaveLoadError).message).toContain('Save meta must be a plain object');
      }
    }
  });

  it('rejects __proto__, constructor, and prototype keys directly on meta during deserialize', () => {
    const engine = new Engine({ manifest, seed: 1 });
    const saved = engine.serialize();
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const crafted = saved.replace('"meta":{', `"meta":{"${key}":{"polluted":true},`);
      try {
        Engine.deserialize(crafted);
        throw new Error(`expected SAVE_MALFORMED for ${key}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SaveLoadError);
        expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((err as SaveLoadError).message).toContain(key);
      }
    }
  });
});

describe('F-56f5df4a — migrateSaveState enforces strict numeric dotted saveVersion format', () => {
  it('rejects non-semver/corrupt saveVersion values with SAVE_MALFORMED', () => {
    const store = new WorldStore({ manifest, seed: 1 });
    for (const bad of ['v2.0.0', 'corrupt', '1.0.0-garbage', '', '1..0', ' 1.0.0']) {
      const state = structuredClone(store.state);
      state.meta.saveVersion = bad;
      try {
        migrateSaveState(state);
        throw new Error(`expected SAVE_MALFORMED for "${bad}"`);
      } catch (err) {
        expect(err).toBeInstanceOf(SaveLoadError);
        expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((err as SaveLoadError).message).toContain(bad);
        expect((err as SaveLoadError).message).toContain('X.Y.Z');
      }
    }
  });
});

describe('F-5ec2389f — Engine.preview handles removed playerId without throwing SaveLoadError', () => {
  it('returns structured action.rejected without mutating live store when player entity was removed', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 5,
      modules: [echoMod()],
    });
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';
    engine.store.removeEntity('hero');

    const tickBefore = engine.tick;
    const logLenBefore = engine.world.eventLog.length;
    const idCounterBefore = engine.world.meta.idCounter;

    const previewEvents = engine.preview('echo');
    expect(previewEvents).toHaveLength(1);
    expect(previewEvents[0].type).toBe('action.rejected');
    expect(previewEvents[0].actorId).toBe('hero');
    expect(String(previewEvents[0].payload.reason)).toContain('hero');

    expect(engine.tick).toBe(tickBefore);
    expect(engine.world.eventLog).toHaveLength(logLenBefore);
    expect(engine.world.meta.idCounter).toBe(idCounterBefore);
  });
});

describe('F-67445698 — retention mode validation and minKeptTick at ticks=0', () => {
  it('throws descriptive error on unknown eventLogRetention mode (including ActionLogRetention mismatch)', () => {
    expect(
      () =>
        new WorldStore({
          manifest,
          seed: 1,
          eventLogRetention: { mode: 'keep-last', maxEntries: 5 } as never,
        }),
    ).toThrow(/actionLogRetention/);

    const store = new WorldStore({ manifest, seed: 1 });
    expect(() => store.setEventLogRetention({ mode: 'bogus' } as never)).toThrow(
      /Invalid eventLogRetention mode "bogus"/,
    );
  });

  it('throws descriptive error on unknown actionLogRetention mode (including EventLogRetention mismatch)', () => {
    expect(
      () =>
        new Engine({
          manifest,
          seed: 1,
          actionLogRetention: { mode: 'keep-last-ticks', ticks: 5 } as never,
        }),
    ).toThrow(/eventLogRetention/);

    const engine = new Engine({ manifest, seed: 1 });
    expect(() => engine.setActionLogRetention({ mode: 'bogus' } as never)).toThrow(
      /Invalid actionLogRetention mode "bogus"/,
    );
  });

  it('reports minKeptTick accurately when keep-last-ticks has ticks === 0', () => {
    const store = new WorldStore({
      manifest,
      seed: 1,
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 0 },
    });
    store.emitEvent('old.evt', {});
    store.advanceTick();
    store.advanceTick();
    store.emitEvent('now.evt', {});
    const compacted = store.compactEventLog();
    expect(compacted?.type).toBe('event.log.compacted');
    expect(compacted?.payload.minKeptTick).toBe(2);
    expect(store.state.eventLog.some((e) => e.type === 'old.evt')).toBe(false);
    expect(store.state.eventLog.some((e) => e.type === 'now.evt')).toBe(true);
  });
});

describe('F-69c72167 — modifyResource guards non-finite delta and current', () => {
  it('rejects NaN and Infinity deltas, leaves resource unchanged, emits finite resource.modify.missed', () => {
    const store = new WorldStore({ manifest, seed: 1 });
    store.addEntity(hero());
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = store.modifyResource('hero', 'hp', bad);
      expect(result).toBe(20);
      expect(store.getResource('hero', 'hp')).toBe(20);
    }
    const missed = store.state.eventLog.filter((e) => e.type === 'resource.modify.missed');
    expect(missed).toHaveLength(3);
    expect(String(missed[0].payload.reason)).toContain('NaN');
    // Entire WorldState (including the missed events) must remain digest-valid.
    expect(() => validateDigestState(store.state)).not.toThrow();
  });

  it('recovers from an externally poisoned non-finite current resource on a finite delta', () => {
    const store = new WorldStore({ manifest, seed: 1 });
    store.addEntity(hero());
    store.state.entities.hero.resources.hp = Number.NaN;
    expect(store.modifyResource('hero', 'hp', 5)).toBe(5);
    expect(store.getResource('hero', 'hp')).toBe(5);
  });
});

describe('F-aced85d3 — expandVerb reports thrown errors and non-array returns while isolating', () => {
  it('invokes onExpanderError hook on throws and non-array returns while keeping later expanders', () => {
    const observed: Array<{ message: string; verb: string; actorId: string }> = [];
    const dispatcher = new ActionDispatcher({
      onExpanderError: (err, verb, actorId) => {
        observed.push({
          message: err instanceof Error ? err.message : String(err),
          verb,
          actorId,
        });
      },
    });
    dispatcher.registerExpander('attack', () => {
      throw new Error('expander-crash');
    });
    dispatcher.registerExpander('attack', (() => 'not-an-array') as never);
    dispatcher.registerExpander('attack', () => [{ targetIds: ['goblin'] }]);

    const store = new WorldStore({ manifest, seed: 1 });
    const out = dispatcher.expandVerb('attack', 'hero', store.state);
    expect(out).toEqual([{ targetIds: ['goblin'] }]);
    expect(observed).toHaveLength(2);
    expect(observed[0]).toEqual({ message: 'expander-crash', verb: 'attack', actorId: 'hero' });
    expect(observed[1].verb).toBe('attack');
    expect(observed[1].actorId).toBe('hero');
    expect(observed[1].message).toContain('non-array');
  });

  it('Engine falls back to onListenerError when onExpanderError is omitted', () => {
    const events: ResolvedEvent[] = [];
    const mod: EngineModule = {
      id: 'exp-mod',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('probe', () => []);
        ctx.actions.registerExpander('probe', () => {
          throw new Error('engine-expander-fail');
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['exp-mod'] },
      seed: 1,
      modules: [mod],
      onListenerError: (_err, event) => events.push(event),
    });
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';

    engine.getAvailableActionsFor('hero');
    expect(events).toHaveLength(1);
    expect(events[0].payload.verb).toBe('probe');
    expect(events[0].payload.actorId).toBe('hero');
    expect(String(events[0].payload.reason)).toContain('engine-expander-fail');
  });
});

describe('F-ae2e7176 — negative maxActionLog falls through to keep-all', () => {
  it('does not wipe actionLog when maxActionLog is negative', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 1,
      modules: [echoMod()],
      maxActionLog: -1,
    });
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';
    expect(engine.getActionLogRetention()).toEqual({ mode: 'keep-all' });
    engine.submitAction('echo');
    engine.submitAction('echo');
    expect(engine.getActionLog()).toHaveLength(2);
  });
});

describe('F-ae62e975 — Engine.deserialize actionLog element validation and initializeNamespaces teardown', () => {
  it('rejects malformed actionLog elements with SAVE_MALFORMED', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 1,
      modules: [echoMod()],
    });
    const base = JSON.parse(engine.serialize());

    for (const badLog of [
      null,
      [null],
      [42],
      [[]],
      [{ verb: 123, actorId: 'hero' }],
      [{ verb: 'echo' }],
    ]) {
      const copy = structuredClone(base);
      copy.actionLog = badLog;
      try {
        Engine.deserialize(JSON.stringify(copy), { modules: [echoMod()] });
        throw new Error('expected SAVE_MALFORMED');
      } catch (err) {
        expect(err).toBeInstanceOf(SaveLoadError);
        expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((err as SaveLoadError).message).toContain('actionLog');
      }
    }
  });

  it('calls teardownAll when initializeNamespaces throws in constructor or deserialize', () => {
    let tornDown = 0;
    const goodMod: EngineModule = {
      id: 'good',
      version: '1.0.0',
      register() {},
      teardown() {
        tornDown += 1;
      },
    };
    const badNsMod: EngineModule = {
      id: 'bad-ns',
      version: '1.0.0',
      register(ctx) {
        ctx.persistence.registerNamespace('bad-ns', () => {
          throw new Error('factory-boom');
        });
      },
    };

    expect(
      () =>
        new Engine({
          manifest: { ...manifest, modules: ['good', 'bad-ns'] },
          seed: 1,
          modules: [goodMod, badNsMod],
        }),
    ).toThrow('factory-boom');
    expect(tornDown).toBe(1);

    const saved = new Engine({
      manifest: { ...manifest, modules: ['good'] },
      seed: 1,
      modules: [goodMod],
    }).serialize();

    tornDown = 0;
    expect(() =>
      Engine.deserialize(saved, { modules: [goodMod, badNsMod] }),
    ).toThrow('factory-boom');
    expect(tornDown).toBe(1);
  });
});

describe('F-afcf592c — assertSafeKey rejects empty and non-string keys', () => {
  it('rejects empty string and non-string ids in addEntity, addZone, setGlobal, modifyResource, setModuleState', () => {
    const store = new WorldStore({ manifest, seed: 1 });
    store.addEntity(hero());
    expect(() => store.addEntity(hero(''))).toThrow(/non-empty strings/);
    expect(() => store.addEntity({ ...hero(), id: undefined as unknown as string })).toThrow(/non-empty strings/);
    expect(() => store.addEntity({ ...hero(), id: 42 as unknown as string })).toThrow(/non-empty strings/);
    expect(() => store.addZone(zone(''))).toThrow(/non-empty strings/);
    expect(() => store.setGlobal('', 1)).toThrow(/non-empty strings/);
    expect(() => store.modifyResource('hero', '', 1)).toThrow(/non-empty strings/);
    expect(() => store.setModuleState('', {})).toThrow(/non-empty strings/);
  });
});

describe('F-bca3e8c4 — lookup errors include bounded registered IDs and remediation hints', () => {
  it('ModuleManager.register missing dependency includes registered modules and hint', () => {
    const a: EngineModule = { id: 'mod-a', version: '1.0.0', register() {} };
    const b: EngineModule = {
      id: 'mod-b',
      version: '1.0.0',
      dependsOn: ['missing-dep'],
      register() {},
    };
    try {
      new Engine({
        manifest: { ...manifest, modules: ['mod-a', 'mod-b'] },
        seed: 1,
        modules: [a, b],
      });
      throw new Error('expected throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('Module "mod-b" depends on "missing-dep" which is not registered');
      expect(msg).toContain('mod-a');
      expect(msg).toContain('options.modules');
    }
  });

  it('FormulaRegistry.get includes bounded registered formulas and hint', () => {
    const registry = new FormulaRegistry();
    for (let i = 0; i < 15; i++) {
      registry.register(`f-${i}`, () => i);
    }
    try {
      registry.get('typo-formula');
      throw new Error('expected throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('Formula "typo-formula" is not registered');
      expect(msg).toContain('f-0');
      expect(msg).toContain('+3 more');
      expect(msg).toContain('ctx.formulas.register');
    }
  });

  it('ActionDispatcher.validate/dispatch unknown verb preserves prefix and includes registered verbs + hint', () => {
    const dispatcher = new ActionDispatcher();
    dispatcher.registerVerb('look', () => []);
    dispatcher.registerVerb('move', () => []);
    const store = new WorldStore({ manifest, seed: 1 });
    const action = dispatcher.createAction('attak', 'hero', 0);

    const res = dispatcher.validate(action, store.state);
    expect(res.valid).toBe(false);
    expect(res.reason).toContain('unknown verb: attak');
    expect(res.reason).toContain('look');
    expect(res.reason).toContain('move');
    expect(res.reason).toContain('registerVerb');
  });
});

describe('F-f4a7eb18 — checkRules isolates throwing RuleCheck callbacks with check.id', () => {
  it('surfaces check.id and error message in action.rejected when a rule check throws', () => {
    const mod: EngineModule = {
      id: 'rule-mod',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('act', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'test.act', actorId: action.actorId, payload: {} },
        ]);
        ctx.rules.registerCheck({
          id: 'must-have-lantern',
          check() {
            throw new Error('lantern-state-corrupt');
          },
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['rule-mod'] },
      seed: 1,
      modules: [mod],
    });
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';

    const result = engine.submitAction('act');
    expect(result).toEqual([]);
    const rejected = engine.world.eventLog.find((e) => e.type === 'action.rejected');
    expect(rejected).toBeDefined();
    expect(String(rejected!.payload.reason)).toContain('must-have-lantern');
    expect(String(rejected!.payload.reason)).toContain('lantern-state-corrupt');
  });
});
