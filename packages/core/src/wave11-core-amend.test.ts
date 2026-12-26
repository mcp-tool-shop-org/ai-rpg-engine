// Wave 11 Stage B/C core-domain amend regression tests.
// Covers every core finding in wave-11/core-domain.md:
// F-637c79cc, F-71d1e983, F-8aadcef8, F-9acb4693.

import { describe, it, expect } from 'vitest';
import {
  Engine,
  EventBus,
  PresentationChannels,
  StateDigestError,
  canonicalizeForHash,
  scaleDigestNumber,
  validateDigestState,
  type EntityState,
  type EventChannel,
  type GameManifest,
  type ResolvedEvent,
  type WorldState,
  type ZoneState,
} from './index.js';

const manifest: GameManifest = {
  id: 'wave11-test',
  title: 'Wave 11 Core Amend',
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

describe('F-637c79cc — queryEvents limit bounds and NaN handling', () => {
  function makeEngineWithEvents(): Engine {
    const engine = new Engine({ manifest, seed: 1 });
    engine.store.addZone(zone());
    engine.store.addEntity(hero());
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'start';
    engine.store.emitEvent('test.ping', { n: 1 });
    engine.store.emitEvent('test.ping', { n: 2 });
    engine.store.emitEvent('test.ping', { n: 3 });
    return engine;
  }

  it('returns [] for limit: 0, negative limits, NaN, and Infinity', () => {
    const engine = makeEngineWithEvents();
    expect(engine.queryEvents({ type: 'test.ping', limit: 0 })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: -1 })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: -100 })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: Number.NaN })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: Number.POSITIVE_INFINITY })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: Number.NEGATIVE_INFINITY })).toEqual([]);
    expect(engine.queryEvents({ type: 'test.ping', limit: 0.5 })).toEqual([]);
  });

  it('returns exact positive limits without over-pushing', () => {
    const engine = makeEngineWithEvents();
    expect(engine.queryEvents({ type: 'test.ping', limit: 1 })).toHaveLength(1);
    expect(engine.queryEvents({ type: 'test.ping', limit: 2 })).toHaveLength(2);
    expect(engine.queryEvents({ type: 'test.ping', limit: 10 })).toHaveLength(3);
  });
});

describe('F-8aadcef8 — EventBus and PresentationChannels isolate throwing error hooks', () => {
  it('EventBus.invokeListener catches throwing onListenerError so sibling listeners still run', () => {
    const bus = new EventBus({
      onListenerError: () => {
        throw new Error('error-hook-boom');
      },
    });
    const seen: string[] = [];
    bus.on('test.ping', () => {
      seen.push('first');
      throw new Error('listener-boom');
    });
    bus.on('test.ping', () => {
      seen.push('second');
    });
    bus.on('test.*', () => {
      seen.push('domain');
    });
    bus.onAny(() => {
      seen.push('wildcard');
    });

    const event: ResolvedEvent = { id: 'e1', tick: 1, type: 'test.ping', payload: {} };
    expect(() => bus.emit(event, {} as WorldState)).not.toThrow();
    expect(seen).toEqual(['first', 'second', 'domain', 'wildcard']);
  });

  it('PresentationChannels.present catches throwing onFilterError across all failure sites', () => {
    let hookCalls = 0;
    const channels = new PresentationChannels({
      onFilterError: () => {
        hookCalls += 1;
        throw new Error('filter-error-hook-boom');
      },
    });
    channels.addFilter('objective', (ev) => {
      if (ev.id === 'throw-filter') throw new Error('filter-boom');
      if (ev.id === 'bad-output') {
        ev.payload.big = BigInt(7);
      }
      return ev;
    });

    const mk = (id: string, ch: EventChannel[] = ['objective', 'system']): ResolvedEvent => ({
      id,
      tick: 1,
      type: 'test.ev',
      payload: {},
      presentation: { channels: ch },
    });

    // Site 1: non-JSON source event
    const badSource: ResolvedEvent = {
      id: 'bad-src',
      tick: 1,
      type: 'test.ev',
      payload: { big: BigInt(1) },
      presentation: { channels: ['objective', 'system'] },
    };
    // Site 2: clone failure (structuredClone throws on functions, while JSON.stringify strips them)
    const badClone: ResolvedEvent = {
      id: 'bad-clone',
      tick: 1,
      type: 'test.ev',
      payload: { fn: () => {} },
      presentation: { channels: ['objective'] },
    };
    // Site 3 & 4: throwing filter + non-JSON filter output, followed by a healthy event
    const batch = channels.presentAll([badSource, badClone, mk('throw-filter'), mk('bad-output'), mk('healthy')]);

    expect(hookCalls).toBeGreaterThanOrEqual(5);
    expect(batch.filter((e) => e.id === 'throw-filter').map((e) => e._channel)).toEqual(['system']);
    expect(batch.filter((e) => e.id === 'bad-output').map((e) => e._channel)).toEqual(['system']);
    expect(batch.filter((e) => e.id === 'healthy').map((e) => e._channel)).toEqual(['objective', 'system']);
  });
});

describe('F-9acb4693 — Engine.serialize with non-keep-all retention and removed playerId', () => {
  it('succeeds consistently across retention policies when playerId references a removed entity', () => {
    const engine = new Engine({
      manifest,
      seed: 7,
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 1 },
    });
    engine.store.addZone(zone());
    engine.store.addEntity(hero('hero'));
    engine.store.state.playerId = 'hero';
    engine.store.state.locationId = 'start';

    engine.store.emitEvent('test.old', { n: 1 });
    engine.store.advanceTick();
    engine.store.advanceTick();
    engine.store.emitEvent('test.new', { n: 2 });

    // Remove the player entity while leaving state.playerId pointing at it.
    engine.store.removeEntity('hero');

    const liveHashBefore = engine.hash();
    const liveLogLenBefore = engine.store.state.eventLog.length;
    const liveIdCounterBefore = engine.store.state.meta.idCounter;

    const saved = engine.serialize();
    const parsed = JSON.parse(saved) as { world: { state: WorldState } };
    expect(parsed.world.state.eventLog.some((e) => e.type === 'test.old')).toBe(false);
    expect(parsed.world.state.eventLog.some((e) => e.type === 'test.new')).toBe(true);
    expect(parsed.world.state.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(true);

    // Live state remains untouched.
    expect(engine.hash()).toBe(liveHashBefore);
    expect(engine.store.state.eventLog.length).toBe(liveLogLenBefore);
    expect(engine.store.state.meta.idCounter).toBe(liveIdCounterBefore);
  });
});

describe('F-71d1e983 — circular reference tracking and scaled-integer bound message', () => {
  it('rejects cyclic objects and arrays with structured StateDigestError instead of RangeError', () => {
    const cycObj: Record<string, unknown> = { a: 1 };
    cycObj.self = cycObj;

    const cycArr: unknown[] = [1];
    cycArr.push(cycArr);

    for (const input of [cycObj, cycArr]) {
      try {
        validateDigestState(input);
        throw new Error('expected validateDigestState to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(StateDigestError);
        expect((err as StateDigestError).code).toBe('CIRCULAR_REFERENCE');
      }

      try {
        canonicalizeForHash(input);
        throw new Error('expected canonicalizeForHash to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(StateDigestError);
        expect((err as StateDigestError).code).toBe('CIRCULAR_REFERENCE');
      }
    }
  });

  it('allows shared non-cyclic DAG references in both validateDigestState and canonicalizeForHash', () => {
    const shared = { x: 1, y: 2 };
    const dag = { left: shared, right: shared, list: [shared, shared] };
    expect(() => validateDigestState(dag)).not.toThrow();
    expect(canonicalizeForHash(dag)).toEqual({
      left: { x: 1, y: 2 },
      list: [
        { x: 1, y: 2 },
        { x: 1, y: 2 },
      ],
      right: { x: 1, y: 2 },
    });
  });

  it('formats the scaled integer bound as ±9,007,199,254,740,991 (2^53 - 1)', () => {
    try {
      scaleDigestNumber(1e12, '$.score');
      throw new Error('expected scaleDigestNumber to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(StateDigestError);
      expect((err as StateDigestError).code).toBe('UNSAFE_SCALED_INTEGER');
      expect((err as Error).message).toContain('±9,007,199,254,740,991 (2^53 - 1)');
    }
  });
});
