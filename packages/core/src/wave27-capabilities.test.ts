// Wave 27 additive capabilities: stateHash, event query/retention, preview,
// available-action dry-run, advanceRound / onRound.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Engine,
  BROWSER_HOST_RETENTION,
  createBrowserHostRetentionPreset,
} from './engine.js';
import { WorldStore, SaveLoadError } from './world.js';
import { ActionDispatcher } from './actions.js';
import { createTestEngine } from './test-harness.js';
import { stateHash, worldStateHash, canonicalStateHash, canonicalizeForHash } from './state-hash.js';
import type { ActionIntent, EngineModule, ResolvedEvent, WorldState } from './types.js';

const manifest = {
  id: 'w27-game',
  title: 'W27',
  version: '0.1.0',
  engineVersion: '0.1.0',
  ruleset: 'test',
  modules: [] as string[],
  contentPacks: [] as string[],
};

function playerEntity(id = 'hero') {
  return {
    id,
    blueprintId: 'bp',
    type: 'player',
    name: 'Hero',
    tags: ['player'],
    stats: {},
    resources: { hp: 10 },
    statuses: [] as [],
    zoneId: 'room-a',
  };
}

function withPlayer(engine: Engine, id = 'hero'): void {
  engine.store.addEntity(playerEntity(id));
  engine.store.state.playerId = id;
}

function echoModule(id = 'echo'): EngineModule {
  return {
    id,
    version: '0.1.0',
    register(ctx) {
      ctx.actions.registerVerb('echo', (action: ActionIntent): ResolvedEvent[] => [
        {
          id: '',
          tick: action.issuedAtTick,
          type: 'test.echo',
          actorId: action.actorId,
          payload: { msg: 'echoed' },
          presentation: { channels: ['objective'] },
        },
      ]);
      ctx.actions.registerVerb('nudge', (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
        const n = (typeof world.globals.n === 'number' ? world.globals.n : 0) + 1;
        world.globals.n = n;
        return [
          {
            id: '',
            tick: action.issuedAtTick,
            type: 'test.nudged',
            actorId: action.actorId,
            payload: { n },
          },
        ];
      });
    },
  };
}

describe('F-45f80b2b — canonical stateHash + Engine.present', () => {
  it('stateHash is deterministic and key-order insensitive', () => {
    const a = { tick: 5, flag: true, nested: { b: 2, a: 1 } };
    const b = { nested: { a: 1, b: 2 }, flag: true, tick: 5 };
    expect(JSON.stringify(canonicalizeForHash(a))).toBe(JSON.stringify(canonicalizeForHash(b)));
    const engine = new Engine({ manifest, seed: 7 });
    expect(engine.hash()).toBe(stateHash(engine.world));
    expect(worldStateHash(engine.world)).toBe(engine.hash());
    expect(canonicalStateHash(engine.world)).toBe(engine.hash());
    expect(engine.hash()).toMatch(/^[0-9a-f]{32}$/);
  });

  it('quantizes non-integers so nearby floats collapse', () => {
    const x = canonicalizeForHash(1.0000001);
    const y = canonicalizeForHash(1.0000004);
    expect(x).toBe(y);
  });

  it('Engine.present uses module-registered channel filters', () => {
    const fog: EngineModule = {
      id: 'fog',
      version: '0.1.0',
      register(ctx) {
        ctx.ui.addChannelFilter('objective', (event) => ({
          ...event,
          payload: { ...event.payload, secret: '[redacted]' },
        }));
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['fog'] },
      seed: 1,
      modules: [fog],
    });
    const event: ResolvedEvent = {
      id: 'e1',
      tick: 0,
      type: 'test.secret',
      payload: { secret: 'the-truth' },
      presentation: { channels: ['objective'] },
    };
    const presented = engine.present(event);
    expect(presented).toHaveLength(1);
    expect(presented[0]._channel).toBe('objective');
    expect(presented[0]._filtered).toBe(true);
    expect(presented[0].payload.secret).toBe('[redacted]');
    expect(event.payload.secret).toBe('the-truth');
    expect(engine.presentAll([event])).toHaveLength(1);
  });
});

describe('F-849723fd — queryEvents + keep-all default retention', () => {
  it('queryEvents filters by type, prefix, actor, tick window, and limit', () => {
    const engine = new Engine({ manifest, seed: 1, modules: [echoModule()] });
    withPlayer(engine);
    engine.submitAction('echo');
    engine.submitAction('nudge');
    engine.store.emitEvent('combat.hit', { dmg: 1 }, { actorId: 'hero' });
    engine.store.emitEvent('combat.miss', { dmg: 0 }, { actorId: 'other' });

    expect(engine.queryEvents({ type: 'test.echo' }).every((e) => e.type === 'test.echo')).toBe(true);
    expect(engine.queryEvents({ typePrefix: 'combat.' }).map((e) => e.type)).toEqual([
      'combat.hit',
      'combat.miss',
    ]);
    expect(engine.queryEvents({ actorId: 'hero', typePrefix: 'combat.' }).map((e) => e.type)).toEqual([
      'combat.hit',
    ]);
    expect(engine.queryEvents({ fromTick: 1, toTick: 1 }).every((e) => e.tick === 1)).toBe(true);
    expect(engine.queryEvents({ typePrefix: 'combat.', limit: 1 })).toHaveLength(1);
  });

  it('keep-all serialize does not drop the log or emit compacted', () => {
    const engine = new Engine({ manifest, seed: 3, modules: [echoModule()] });
    withPlayer(engine);
    engine.submitAction('echo');
    const before = engine.world.eventLog.length;
    const json = engine.serialize();
    expect(engine.world.eventLog.length).toBe(before);
    expect(engine.world.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(false);
    const parsed = JSON.parse(json) as { world: { state: WorldState } };
    expect(parsed.world.state.eventLog).toHaveLength(before);
  });

  it('keep-last-ticks compact drops a prefix and emits event.log.compacted', () => {
    const store = new WorldStore({ manifest, seed: 1, eventLogRetention: { mode: 'keep-last-ticks', ticks: 1 } });
    store.addEntity(playerEntity());
    store.state.playerId = 'hero';
    store.emitEvent('old.event', { n: 1 });
    store.advanceTick();
    store.emitEvent('new.event', { n: 2 });
    const compacted = store.compactEventLog();
    expect(compacted?.type).toBe('event.log.compacted');
    expect(store.state.eventLog.some((e) => e.type === 'old.event')).toBe(false);
    expect(store.state.eventLog.some((e) => e.type === 'new.event')).toBe(true);
    expect(compacted?.payload.droppedCount).toBeGreaterThan(0);
  });

  it('checkpoint-compact seals a prefix and leaves the live tail', () => {
    const store = new WorldStore({
      manifest,
      seed: 1,
      eventLogRetention: { mode: 'checkpoint-compact', sealedThroughTick: 0 },
    });
    store.emitEvent('sealed', {});
    store.advanceTick();
    store.emitEvent('live', {});
    store.compactEventLog();
    expect(store.state.eventLog.some((e) => e.type === 'sealed')).toBe(false);
    expect(store.state.eventLog.some((e) => e.type === 'live')).toBe(true);
    expect(store.state.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(true);
  });
});

describe('F-b55ac621 — validate without emit + Engine.preview isolation', () => {
  it('ActionDispatcher.validate does not record events', () => {
    const store = new WorldStore({ manifest, seed: 1 });
    const dispatcher = new ActionDispatcher();
    dispatcher.registerVerb('echo', (action): ResolvedEvent[] => [
      { id: '', tick: action.issuedAtTick, type: 'test.echo', payload: {} },
    ]);
    dispatcher.registerValidator(() => ({ valid: false, reason: 'blocked' }));
    const action = dispatcher.createAction('echo', 'hero', 0);
    const before = store.state.eventLog.length;
    const result = dispatcher.validate(action, store.state);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('blocked');
    expect(store.state.eventLog.length).toBe(before);
  });

  it('Engine.preview does not change live tick, actionLog, rng, eventLog, or globals', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 42,
      modules: [echoModule()],
    });
    withPlayer(engine);
    engine.store.state.globals.n = 0;
    const tick = engine.tick;
    const logLen = engine.world.eventLog.length;
    const rng = engine.store.rng.getState();
    const actions = engine.getActionLog().length;
    const hash = engine.hash();

    const previewed = engine.preview('nudge');
    expect(previewed.some((e) => e.type === 'test.nudged')).toBe(true);

    expect(engine.tick).toBe(tick);
    expect(engine.world.eventLog.length).toBe(logLen);
    expect(engine.store.rng.getState()).toBe(rng);
    expect(engine.getActionLog().length).toBe(actions);
    expect(engine.world.globals.n).toBe(0);
    expect(engine.hash()).toBe(hash);

    engine.submitAction('nudge');
    expect(engine.world.globals.n).toBe(1);
    expect(engine.tick).toBe(tick + 1);
  });
});

describe('F-d5f56a6c — getAvailableActions dry-run + expander', () => {
  it('returns passing verbs as strings and reasons on getAvailableActionsFor', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 1,
      modules: [echoModule()],
    });
    withPlayer(engine);
    engine.dispatcher.registerValidator((action) =>
      action.verb === 'nudge' ? { valid: false, reason: 'not now' } : { valid: true },
    );

    expect(engine.getRegisteredVerbs()).toEqual(expect.arrayContaining(['echo', 'nudge']));
    expect(engine.getAvailableActions()).toContain('echo');
    expect(engine.getAvailableActions()).not.toContain('nudge');

    const details = engine.getAvailableActionsFor('hero');
    const blocked = details.find((d) => d.verb === 'nudge');
    expect(blocked).toEqual({ verb: 'nudge', available: false, reason: 'not now' });
    expect(details.find((d) => d.verb === 'echo')?.available).toBe(true);
  });

  it('expander can make a verb available via a legal parameterization', () => {
    const pack: EngineModule = {
      id: 'atk',
      version: '0.1.0',
      register(ctx) {
        ctx.actions.registerVerb('attack', (action): ResolvedEvent[] => [
          {
            id: '',
            tick: action.issuedAtTick,
            type: 'test.hit',
            payload: { target: action.targetIds?.[0] },
          },
        ]);
        ctx.actions.registerExpander('attack', (_verb, _actor, world) =>
          Object.values(world.entities)
            .filter((e) => e.tags.includes('hostile'))
            .map((e) => ({ targetIds: [e.id], label: e.name })),
        );
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['atk'] },
      seed: 1,
      modules: [pack],
    });
    withPlayer(engine);
    engine.store.addEntity({
      id: 'goblin',
      blueprintId: 'bp',
      type: 'npc',
      name: 'Goblin',
      tags: ['hostile'],
      stats: {},
      resources: {},
      statuses: [],
      zoneId: 'room-a',
    });
    engine.dispatcher.registerValidator((action) =>
      action.verb === 'attack' && (!action.targetIds || action.targetIds.length === 0)
        ? { valid: false, reason: 'no target' }
        : { valid: true },
    );

    expect(engine.getAvailableActions()).toContain('attack');
    const attack = engine.getAvailableActionsFor('hero').find((d) => d.verb === 'attack');
    expect(attack?.available).toBe(true);
    expect(attack?.reason).toBe('no target');
    expect(attack?.expansions).toEqual([{ targetIds: ['goblin'], label: 'Goblin' }]);
  });

  it('returns [] after shutdown', () => {
    const engine = new Engine({ manifest, seed: 1, modules: [echoModule()] });
    withPlayer(engine);
    engine.shutdown();
    expect(engine.getAvailableActions()).toEqual([]);
    expect(engine.getAvailableActionsFor('hero')).toEqual([]);
  });
});

describe('F-e01841ad — Engine.advanceRound + onRound isolation', () => {
  it('runs onRound hooks in registration order and advances the tick', () => {
    const order: string[] = [];
    const a: EngineModule = {
      id: 'a',
      version: '0.1.0',
      register(ctx) {
        ctx.lifecycle.onRound(() => {
          order.push('a');
        });
      },
    };
    const b: EngineModule = {
      id: 'b',
      version: '0.1.0',
      register(ctx) {
        ctx.lifecycle.onRound((c) => {
          order.push('b');
          c.events.emit({
            id: '',
            tick: 0,
            type: 'round.b',
            payload: {},
          });
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['a', 'b'] },
      seed: 1,
      modules: [a, b],
    });
    expect(engine.tick).toBe(0);
    const events = engine.advanceRound();
    expect(order).toEqual(['a', 'b']);
    expect(engine.tick).toBe(1);
    expect(events.some((e) => e.type === 'round.b')).toBe(true);
    engine.advanceRound(2);
    expect(engine.tick).toBe(3);
  });

  it('isolates a throwing onRound hook so later modules still run', () => {
    const ran: string[] = [];
    const boom: EngineModule = {
      id: 'boom',
      version: '0.1.0',
      register(ctx) {
        ctx.lifecycle.onRound(() => {
          ran.push('boom');
          throw new Error('round exploded');
        });
      },
    };
    const ok: EngineModule = {
      id: 'ok',
      version: '0.1.0',
      register(ctx) {
        ctx.lifecycle.onRound(() => {
          ran.push('ok');
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['boom', 'ok'] },
      seed: 1,
      modules: [boom, ok],
    });
    expect(() => engine.advanceRound()).not.toThrow();
    expect(ran).toEqual(['boom', 'ok']);
    expect(engine.world.eventLog.some((e) => e.type === 'module.round.failed')).toBe(true);
    expect(engine.tick).toBe(1);
  });

  it('createTestEngine advanceRoundAfterSubmit runs one round after submitAction', () => {
    let rounds = 0;
    const mod: EngineModule = {
      id: 'tick-mod',
      version: '0.1.0',
      register(ctx) {
        ctx.actions.registerVerb('ping', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'test.ping', payload: {} },
        ]);
        ctx.lifecycle.onRound(() => {
          rounds += 1;
        });
      },
    };
    const engine = createTestEngine({
      modules: [mod],
      entities: [playerEntity('player')],
      playerId: 'player',
      zones: [{ id: 'room-a', roomId: 'r', name: 'A', tags: [], neighbors: [] }],
      advanceRoundAfterSubmit: true,
    });
    engine.drainEvents();
    engine.submitAction('ping');
    expect(rounds).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Stage A core-domain remediation regressions (F-8435d56d)
// ---------------------------------------------------------------------------

describe('Stage A regressions — eventLogRetention, advanceRound, serialize, deserialize, actionLog', () => {
  it('F-46653feb: advanceRound returns round events + event.log.compacted under active retention', () => {
    const roundMod: EngineModule = {
      id: 'round-emitter',
      version: '1.0.0',
      register(ctx) {
        ctx.lifecycle.onRound((c) => {
          c.events.emit({ id: '', tick: c.getWorld!().meta.tick, type: 'round.tick', payload: { ok: true } });
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['round-emitter'] },
      seed: 1,
      modules: [roundMod],
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 1 },
    });
    engine.store.emitEvent('old.event', { n: 1 });
    engine.store.advanceTick();
    engine.store.emitEvent('old.event', { n: 2 });
    engine.store.advanceTick();

    const roundEvents = engine.advanceRound();
    expect(roundEvents.some((e) => e.type === 'round.tick')).toBe(true);
    expect(roundEvents.some((e) => e.type === 'event.log.compacted')).toBe(true);
  });

  it('F-545fea94: Engine.serialize is side-effect-free on live state under active eventLogRetention', () => {
    const opts = {
      manifest: { ...manifest, modules: ['echo'] },
      seed: 11,
      modules: [echoModule()],
      eventLogRetention: { mode: 'keep-last-ticks' as const, ticks: 1 },
    };
    const savedEngine = new Engine(opts);
    const twinEngine = new Engine(opts);
    withPlayer(savedEngine);
    withPlayer(twinEngine);

    savedEngine.submitAction('echo');
    savedEngine.submitAction('nudge');
    twinEngine.submitAction('echo');
    twinEngine.submitAction('nudge');

    let busCompactedFired = 0;
    savedEngine.store.events.on('event.log.compacted', () => {
      busCompactedFired += 1;
    });

    const hashBefore = savedEngine.hash();
    const logLenBefore = savedEngine.world.eventLog.length;
    const idCounterBefore = savedEngine.world.meta.idCounter;

    const json = savedEngine.serialize();
    const parsed = JSON.parse(json) as { world: { state: WorldState } };

    // Snapshot copy was compacted
    expect(parsed.world.state.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(true);
    // Live store was untouched
    expect(savedEngine.hash()).toBe(hashBefore);
    expect(savedEngine.world.eventLog.length).toBe(logLenBefore);
    expect(savedEngine.world.meta.idCounter).toBe(idCounterBefore);
    expect(busCompactedFired).toBe(0);

    // Continued execution stays byte-identical to an un-saved twin
    savedEngine.submitAction('echo');
    twinEngine.submitAction('echo');
    expect(savedEngine.hash()).toBe(twinEngine.hash());
    expect(savedEngine.store.serialize()).toBe(twinEngine.store.serialize());
  });

  it('F-b74be93c: Engine.deserialize applies eventLogRetention option to the restored WorldStore', () => {
    const engine = new Engine({ manifest: { ...manifest, modules: ['echo'] }, seed: 5, modules: [echoModule()] });
    withPlayer(engine);
    engine.submitAction('echo');
    engine.submitAction('nudge');

    const restored = Engine.deserialize(engine.serialize(), {
      modules: [echoModule()],
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 1 },
    });
    expect(restored.store.getEventLogRetention()).toEqual({ mode: 'keep-last-ticks', ticks: 1 });
    const compacted = restored.compactEventLog();
    expect(compacted?.type).toBe('event.log.compacted');
  });

  it('F-b0ed71a6: actionLogRetention / maxActionLog bounds actionLog across processAction and deserialize', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 2,
      modules: [echoModule()],
      maxActionLog: 2,
    });
    withPlayer(engine);
    engine.submitAction('echo');
    engine.submitAction('nudge');
    engine.submitAction('echo');
    expect(engine.getActionLog()).toHaveLength(2);
    expect(engine.getActionLog().map((a) => a.verb)).toEqual(['nudge', 'echo']);

    const restored = Engine.deserialize(engine.serialize(), {
      modules: [echoModule()],
      actionLogRetention: { mode: 'keep-last', maxEntries: 1 },
    });
    expect(restored.getActionLog()).toHaveLength(1);
    expect(restored.getActionLog()[0].verb).toBe('echo');
  });

  it('F-3105a60f: compactEventLog ignores non-finite sealedThroughTick without wiping eventLog', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const store = new WorldStore({
        manifest,
        seed: 1,
        eventLogRetention: { mode: 'checkpoint-compact', sealedThroughTick: bad },
      });
      store.emitEvent('keep.me', { ok: true });
      const res = store.compactEventLog();
      expect(res).toBeUndefined();
      expect(store.state.eventLog).toHaveLength(1);
      expect(store.state.eventLog[0].type).toBe('keep.me');
    }
  });

  it('F-d6d3fbaa: compactEventLog ignores non-finite or negative ticks in keep-last-ticks mode', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      const store = new WorldStore({
        manifest,
        seed: 1,
        eventLogRetention: { mode: 'keep-last-ticks', ticks: bad },
      });
      store.emitEvent('keep.old', { ok: true });
      store.advanceTick();
      const res = store.compactEventLog();
      expect(res).toBeUndefined();
      expect(store.state.eventLog).toHaveLength(1);
      expect(store.state.eventLog[0].type).toBe('keep.old');
    }
  });

  it('F-29777215: trimActionLog ignores non-number, non-finite, or negative maxEntries without wiping actionLog', () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      '2' as unknown as number,
    ]) {
      const engine = new Engine({
        manifest: { ...manifest, modules: ['echo'] },
        seed: 3,
        modules: [echoModule()],
        actionLogRetention: { mode: 'keep-last', maxEntries: bad },
      });
      withPlayer(engine);
      engine.submitAction('echo');
      engine.submitAction('nudge');
      expect(engine.getActionLog()).toHaveLength(2);
      expect(engine.getActionLog().map((a) => a.verb)).toEqual(['echo', 'nudge']);
      engine.setActionLogRetention({ mode: 'keep-last', maxEntries: bad });
      expect(engine.getActionLog()).toHaveLength(2);
    }
  });
});

describe('Stage A regressions — deserialize initAll, namespace migration, preview EventBus', () => {
  it('F-68af2673: Engine.deserialize runs mod.init once against the restored WorldStore (not a throwaway)', () => {
    const seenTicks: number[] = [];
    const seenEntities: string[][] = [];
    const initMod = (): EngineModule => ({
      id: 'init-probe',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('noop', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'probe.noop', payload: {} },
        ]);
      },
      init(ctx) {
        const w = ctx.getWorld!();
        seenTicks.push(w.meta.tick);
        seenEntities.push(Object.keys(w.entities));
      },
    });

    const engine = new Engine({
      manifest: { ...manifest, modules: ['init-probe'] },
      seed: 1,
      modules: [initMod()],
    });
    withPlayer(engine);
    engine.submitAction('noop');
    engine.submitAction('noop');

    seenTicks.length = 0;
    seenEntities.length = 0;

    Engine.deserialize(engine.serialize(), { modules: [initMod()] });
    expect(seenTicks).toEqual([2]);
    expect(seenEntities).toEqual([['hero']]);
  });

  it('F-ff2f7c01: migrateModuleStates migrates persisted slice when mod.id !== registered namespace key', () => {
    const v1Mod = (): EngineModule => ({
      id: 'character-profile-core',
      version: '1.0.0',
      register(ctx) {
        ctx.persistence.registerNamespace('character-profile', { schema: 'v1', count: 0 });
      },
    });
    const engine = new Engine({
      manifest: { ...manifest, modules: ['character-profile-core'] },
      seed: 1,
      modules: [v1Mod()],
    });
    engine.store.setModuleState('character-profile', { schema: 'v1', count: 7 });
    const saved = engine.serialize();

    const calls: Array<{ slice: unknown; fromVersion: string }> = [];
    const v2Mod = (): EngineModule => ({
      id: 'character-profile-core',
      version: '2.0.0',
      register(ctx) {
        ctx.persistence.registerNamespace('character-profile', { schema: 'v2', total: 0 });
      },
      migrateState(slice, fromVersion) {
        calls.push({ slice: structuredClone(slice), fromVersion });
        const s = slice as { count: number };
        return { schema: 'v2', total: s.count * 2 };
      },
    });

    const restored = Engine.deserialize(saved, { modules: [v2Mod()] });
    expect(calls).toEqual([{ slice: { schema: 'v1', count: 7 }, fromVersion: '1.0.0' }]);
    expect(restored.store.getModuleState('character-profile')).toEqual({ schema: 'v2', total: 14 });
    expect(restored.world.meta.moduleVersions?.['character-profile-core']).toBe('2.0.0');
  });

  it('F-551c7dc0: Engine.preview runs reactive module listeners without invoking external host listeners', () => {
    const reactiveMod: EngineModule = {
      id: 'reactive',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('strike', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'combat.strike', actorId: action.actorId, payload: {} },
        ]);
        ctx.events.on('combat.strike', (event) => {
          event.payload.enriched = true;
          ctx.events.emit({
            id: '',
            tick: event.tick,
            type: 'combat.cascade',
            payload: { triggered: true },
            causedBy: event.id,
          });
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['reactive'] },
      seed: 1,
      modules: [reactiveMod],
    });
    withPlayer(engine);

    let hostSaw = 0;
    engine.store.events.onAny(() => {
      hostSaw += 1;
    });

    const hashBefore = engine.hash();
    const previewEvents = engine.preview('strike');

    expect(previewEvents.some((e) => e.type === 'combat.strike' && e.payload.enriched === true)).toBe(true);
    expect(previewEvents.some((e) => e.type === 'combat.cascade' && e.payload.triggered === true)).toBe(true);
    expect(hostSaw).toBe(0);
    expect(engine.hash()).toBe(hashBefore);
  });
});

describe('Stage A regressions — prototype-key hardening, state-hash rounding, README smoke', () => {
  it('F-11608dc8: rejects prototype-key actors and WorldStore prototype lookups/mutators', () => {
    const engine = new Engine({
      manifest: { ...manifest, modules: ['echo'] },
      seed: 1,
      modules: [echoModule()],
    });
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
      expect(engine.submitActionAs(protoKey, 'echo')).toEqual([]);
      expect(engine.store.getEntity(protoKey)).toBeUndefined();
      expect(engine.store.getGlobal(protoKey)).toBeUndefined();
      expect(engine.store.getModuleState(protoKey)).toBeUndefined();
    }
    expect(() => engine.store.addEntity(playerEntity('__proto__'))).toThrow(/forbidden/i);
    expect(() => engine.store.setGlobal('constructor', 1)).toThrow(/forbidden/i);
    expect(() => engine.store.setModuleState('prototype', {})).toThrow(/forbidden/i);
  });

  it('F-bb57d141 & F-ca223869: save-load rejects prototype playerId, __proto__ containers, and non-string activeModules with SAVE_MALFORMED', () => {
    const engine = new Engine({ manifest, seed: 1 });
    const base = JSON.parse(engine.serialize());

    const protoPlayer = structuredClone(base);
    protoPlayer.world.state.playerId = 'constructor';
    expect(() => Engine.deserialize(JSON.stringify(protoPlayer))).toThrow(SaveLoadError);

    const protoContainer = engine.serialize().replace('"globals":{}', '"globals":{"__proto__":{"polluted":true}}');
    try {
      Engine.deserialize(protoContainer);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SaveLoadError);
      expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
    }

    const badActiveModules = structuredClone(base);
    badActiveModules.world.state.meta.activeModules = [123];
    try {
      Engine.deserialize(JSON.stringify(badActiveModules));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SaveLoadError);
      expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
    }
  });

  it('F-273fc84c: canonicalizeForHash uses roundHalfAwayFromZero on negative half-ties and guards overflow', () => {
    expect(canonicalizeForHash(-0.0000005)).toBe(-0.000001);
    expect(canonicalizeForHash(-1.0000005)).toBe(-1.000001);
    expect(canonicalizeForHash(0.0000005)).toBe(0.000001);
    expect(canonicalizeForHash(1e305)).toBe(1e305);
    expect(canonicalizeForHash(Number.NaN)).toBeNull();
  });

  it('F-5444bb1c: Engine.preview forwards onListenerError to the isolated preview EventBus', () => {
    const errors: Array<{ message: string; eventType: string }> = [];
    const throwingReactiveMod: EngineModule = {
      id: 'throwing-reactive',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('probe', (action): ResolvedEvent[] => [
          { id: '', tick: action.issuedAtTick, type: 'probe.event', actorId: action.actorId, payload: {} },
        ]);
        ctx.events.on('probe.event', () => {
          throw new Error('preview-listener-boom');
        });
      },
    };
    const engine = new Engine({
      manifest: { ...manifest, modules: ['throwing-reactive'] },
      seed: 1,
      modules: [throwingReactiveMod],
      onListenerError: (err, event) => {
        errors.push({
          message: err instanceof Error ? err.message : String(err),
          eventType: event.type,
        });
      },
    });
    withPlayer(engine);

    const previewEvents = engine.preview('probe');
    expect(previewEvents.some((e) => e.type === 'probe.event')).toBe(true);
    expect(errors).toEqual([{ message: 'preview-listener-boom', eventType: 'probe.event' }]);
  });

  it('F-56d060d8: assertSaveMetaShape rejects forbidden prototype keys in meta.moduleVersions', () => {
    const engine = new Engine({ manifest, seed: 1 });
    const saved = engine.serialize();
    expect(saved).toContain('"moduleVersions":{}');
    for (const forbiddenKey of ['__proto__', 'constructor', 'prototype']) {
      const injected = saved.replace(
        '"moduleVersions":{}',
        `"moduleVersions":{"${forbiddenKey}":"1.0.0"}`,
      );
      try {
        Engine.deserialize(injected);
        throw new Error(`expected SAVE_MALFORMED for ${forbiddenKey}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SaveLoadError);
        expect((err as SaveLoadError).code).toBe('SAVE_MALFORMED');
        expect((err as SaveLoadError).message).toContain(forbiddenKey);
      }
    }
  });

  it('F-da24f7b8: packages/core/README.md Quick Start uses engine.world (not engine.getState)', () => {
    const readmePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'README.md');
    const readme = readFileSync(readmePath, 'utf8');
    expect(readme).not.toContain('engine.getState()');
    expect(readme).toContain('engine.world');
    const engine = new Engine({
      manifest: {
        id: 'my-game',
        title: 'My Game',
        version: '1.0.0',
        engineVersion: '>=4.0.0 <5.0.0',
        ruleset: 'fantasy',
        modules: [],
        contentPacks: [],
      },
      seed: 42,
      modules: [],
    });
    expect(engine.world.meta.gameId).toBe('my-game');
  });
});

async function gzipCompressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzipDecompressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('Wave 20 — F-29efcb8b opt-in browser-host retention preset & real Web Streams gzip budget', () => {
  it('exports BROWSER_HOST_RETENTION and createBrowserHostRetentionPreset without changing core keep-all defaults', () => {
    expect(Object.isFrozen(BROWSER_HOST_RETENTION)).toBe(true);
    expect(BROWSER_HOST_RETENTION).toEqual({
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 16 },
      actionLogRetention: { mode: 'keep-last', maxEntries: 256 },
    });
    expect(createBrowserHostRetentionPreset()).toEqual(BROWSER_HOST_RETENTION);
    expect(createBrowserHostRetentionPreset({ keepTicks: 32, maxActionLog: 64 })).toEqual({
      eventLogRetention: { mode: 'keep-last-ticks', ticks: 32 },
      actionLogRetention: { mode: 'keep-last', maxEntries: 64 },
    });

    expect(() => createBrowserHostRetentionPreset({ keepTicks: -1 })).toThrow();
    expect(() => createBrowserHostRetentionPreset({ keepTicks: Number.NaN })).toThrow();
    expect(() => createBrowserHostRetentionPreset({ maxActionLog: Number.POSITIVE_INFINITY })).toThrow();

    // Control: default Engine and WorldStore stay strictly keep-all.
    const defaultEngine = new Engine({ manifest: { ...manifest, modules: ['echo'] }, seed: 9, modules: [echoModule()] });
    withPlayer(defaultEngine);
    expect(defaultEngine.store.getEventLogRetention()).toEqual({ mode: 'keep-all' });
    expect(defaultEngine.getActionLogRetention()).toEqual({ mode: 'keep-all' });
    for (let i = 0; i < 40; i++) {
      defaultEngine.submitAction('nudge');
      defaultEngine.advanceRound();
    }
    expect(defaultEngine.getActionLog()).toHaveLength(40);
    expect(defaultEngine.world.eventLog.some((e) => e.type === 'event.log.compacted')).toBe(false);
    expect(defaultEngine.world.eventLog.filter((e) => e.type === 'test.nudged')).toHaveLength(40);
  });

  it('keeps a 320-round rich simulation within <= 512 KiB raw JSON and <= 64 KiB real RFC 1952 gzip and restores deterministically', async () => {
    const richSimModule = (): EngineModule => ({
      id: 'rich-sim',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('skirmish', (action: ActionIntent, world: WorldState): ResolvedEvent[] => {
          const round = (typeof world.globals.round === 'number' ? world.globals.round : 0) + 1;
          world.globals.round = round;
          const dmg = (round % 7) + 3;
          return [
            {
              id: '',
              tick: action.issuedAtTick,
              type: 'combat.contact.hit',
              actorId: action.actorId,
              targetIds: ['raider'],
              payload: {
                round,
                damage: dmg,
                weapon: 'iron-sabre',
                zone: world.locationId,
                narrative: `Round ${round}: steel flashes across the rain-slick cobbles for ${dmg} damage.`,
                telemetry: { roll: round * 3, bonus: 2, armor: 1 },
              },
              presentation: { channels: ['objective', 'narrator'], priority: 'normal' },
            },
            {
              id: '',
              tick: action.issuedAtTick,
              type: 'combat.damage.applied',
              actorId: action.actorId,
              targetIds: ['raider'],
              payload: { targetId: 'raider', amount: dmg, remainingHp: Math.max(1, 500 - round) },
            },
          ];
        });
        ctx.lifecycle.onRound((c) => {
          const w = c.getWorld!();
          c.events.emit({
            id: '',
            tick: w.meta.tick,
            type: 'world.zone.state.changed',
            payload: {
              zoneId: w.locationId,
              tick: w.meta.tick,
              ambient: 'Harbour mist drifts along the lantern posts while distant bells chime.',
            },
          });
        });
      },
    });

    const buildSimEngine = (): Engine => {
      const eng = new Engine({
        manifest: { ...manifest, modules: ['rich-sim'] },
        seed: 2026,
        modules: [richSimModule()],
        ...BROWSER_HOST_RETENTION,
      });
      withPlayer(eng);
      eng.store.state.locationId = 'room-a';
      eng.store.addZone({
        id: 'room-a',
        roomId: 'r-a',
        name: 'Harbour Steps',
        tags: ['exterior'],
        neighbors: [],
      });
      eng.store.addEntity({
        id: 'raider',
        blueprintId: 'bp-raider',
        type: 'npc',
        name: 'Dock Raider',
        tags: ['hostile'],
        stats: { might: 4, agility: 3 },
        resources: { hp: 500 },
        statuses: [],
        zoneId: 'room-a',
      });
      return eng;
    };

    const engine = buildSimEngine();
    for (let round = 0; round < 320; round++) {
      engine.submitAction('skirmish', { targetIds: ['raider'] });
      engine.advanceRound();
    }

    expect(engine.world.globals.round).toBe(320);
    expect(engine.getActionLog().length).toBeLessThanOrEqual(256);

    const serialized = engine.serialize();
    const rawBytes = new TextEncoder().encode(serialized);
    expect(rawBytes.byteLength).toBeLessThanOrEqual(512 * 1024);

    // Real Web Streams CompressionStream('gzip') — RFC 1952 header 0x1f 0x8b.
    const gzipBytes = await gzipCompressBytes(rawBytes);
    expect(gzipBytes[0]).toBe(0x1f);
    expect(gzipBytes[1]).toBe(0x8b);
    expect(gzipBytes.byteLength).toBeLessThanOrEqual(64 * 1024);

    // Real Web Streams DecompressionStream('gzip') -> exact JSON -> Engine.deserialize().
    const inflatedBytes = await gzipDecompressBytes(gzipBytes);
    const inflatedJson = new TextDecoder().decode(inflatedBytes);
    expect(inflatedJson).toBe(serialized);

    const restored = Engine.deserialize(inflatedJson, {
      modules: [richSimModule()],
      ...BROWSER_HOST_RETENTION,
    });
    const twinRestored = Engine.deserialize(serialized, {
      modules: [richSimModule()],
      ...BROWSER_HOST_RETENTION,
    });

    expect(restored.serialize()).toBe(twinRestored.serialize());
    expect(restored.world.meta.tick).toBe(engine.world.meta.tick);
    expect(restored.world.globals).toEqual(engine.world.globals);
    expect(restored.world.entities).toEqual(engine.world.entities);
    expect(restored.store.rng.getState()).toBe(engine.store.rng.getState());
    expect(restored.getActionLog()).toEqual(engine.getActionLog());

    // Continue deterministically for 12 more rounds across restored vs twinRestored & live engine.
    for (let i = 0; i < 12; i++) {
      const liveEvts = engine.submitAction('skirmish', { targetIds: ['raider'] });
      const restoredEvts = restored.submitAction('skirmish', { targetIds: ['raider'] });
      const twinEvts = twinRestored.submitAction('skirmish', { targetIds: ['raider'] });
      expect(restoredEvts).toEqual(twinEvts);
      expect(restoredEvts.map((e) => ({ type: e.type, payload: e.payload }))).toEqual(
        liveEvts.map((e) => ({ type: e.type, payload: e.payload })),
      );
      engine.advanceRound();
      restored.advanceRound();
      twinRestored.advanceRound();
    }
    expect(restored.hash()).toBe(twinRestored.hash());
    expect(restored.serialize()).toBe(twinRestored.serialize());
    expect(restored.world.globals).toEqual(engine.world.globals);
    expect(restored.world.entities).toEqual(engine.world.entities);
  });
});
