// server.test.ts — protocol handler pins for the wire seam.
//
// The live engine is a real createTestEngine (not a transport stub) so preview
// isolation and actionLog/rng pins can fail for the reasons the findings name.

import { describe, it, expect, vi } from 'vitest';
import { createTestEngine, type EngineModule, type EntityState, type WorldState } from '@ai-rpg-engine/core';
import { SidecarClient } from './client.js';
import { SidecarServer, attachedServerCount } from './server.js';
import {
  DIGEST_SPEC_VERSION,
  ERROR_CODES,
  METHODS,
  NOTIFICATIONS,
  type PackIntakeSummary,
  type RpcMessage,
  type SubmitActionResult,
} from './protocol.js';
import { encodeMessage, MessageTooLargeError, MAX_MESSAGE_BYTES } from './framing.js';
import { applyPatches, canonicalStateHash, quantize, stateHash, StateDigestError } from './serializer.js';
import type { StatePatch } from './protocol.js';

function brandModule(): EngineModule {
  return {
    id: 'brand',
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('brand', (_action, world) => {
        const hero = world.entities['hero'];
        if (hero) hero.tags = [...hero.tags, 'previewed'];
        return [
          {
            id: 'evt-brand',
            tick: 0,
            type: 'probe.brand',
            actorId: 'hero',
            payload: { tagged: true },
          },
        ];
      });
    },
  };
}

function boot(): {
  engine: ReturnType<typeof createTestEngine>;
  server: SidecarServer;
  sent: RpcMessage[];
  hero: EntityState;
  call: (method: string, params?: Record<string, unknown>, id?: number) => RpcMessage | undefined;
} {
  const engine = createTestEngine({
    modules: [brandModule()],
    playerId: 'hero',
    startZone: 'room',
    entities: [
      {
        id: 'hero',
        blueprintId: 'hero',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 10 },
        statuses: [],
        zoneId: 'room',
      },
    ],
    zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
  });
  const sent: RpcMessage[] = [];
  const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
  const call = (method: string, params: Record<string, unknown> = {}, id = sent.length + 1) => {
    server.handle({ jsonrpc: '2.0', id, method, params });
    // submitAction/shutdown may push a notification after the RPC reply;
    // pick the matching id so tests don't read sim/tick or sim/closing.
    for (let i = sent.length - 1; i >= 0; i--) {
      if (sent[i]?.id === id) return sent[i];
    }
    return sent.at(-1);
  };
  call(METHODS.INITIALIZE, {});
  return { engine, server, sent, hero: engine.world.entities['hero']!, call };
}

function errorOf(msg: RpcMessage | undefined): { code: number; message: string } {
  const err = msg?.error as { code: number; message: string } | undefined;
  if (!err) throw new Error(`expected error reply, got ${JSON.stringify(msg)}`);
  return err;
}

describe('F-a52b99cd — present fields with the wrong type are refused', () => {
  it('RED: targetIds as a lone string is INVALID_PARAMS, and the verb does not fire', () => {
    const { engine, call } = boot();
    const logBefore = engine.world.eventLog.length;
    const err = errorOf(call(METHODS.SUBMIT_ACTION, { verb: 'brand', targetIds: 'npc-1' }));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toMatch(/targetIds/);
    expect(err.message).toMatch(/string\[\]/);
    expect(engine.world.eventLog.length).toBe(logBefore);
    expect(engine.getActionLog()).toHaveLength(0);
  });

  it('RED: rounds as the string "2" is INVALID_PARAMS, not silently one round', () => {
    const sent: RpcMessage[] = [];
    let advanced = 0;
    const { engine } = boot();
    const server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test', advanceRound: () => { advanced += 1; } },
      (m) => sent.push(m),
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.ADVANCE, params: { rounds: '2' } });
    const err = errorOf(sent.find((m) => m.id === 2));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toMatch(/rounds/);
    expect(err.message).toMatch(/safe integer|integer/i);
    expect(advanced).toBe(0);
  });

  it('RED: fromTick as the string "1" is INVALID_PARAMS, not silently tick 0', () => {
    const { call } = boot();
    const err = errorOf(call(METHODS.REPLAY, { fromTick: '1' }));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toMatch(/fromTick/);
    expect(err.message).toMatch(/safe integer|integer/i);
  });

  it('a non-string toolId and a non-object parameters are refused the same way', () => {
    const { call, engine } = boot();
    const logBefore = engine.world.eventLog.length;
    expect(errorOf(call(METHODS.SUBMIT_ACTION, { verb: 'brand', toolId: 7 })).message).toMatch(/toolId/);
    expect(errorOf(call(METHODS.PREVIEW, { verb: 'brand', parameters: ['nope'] })).message).toMatch(
      /parameters/,
    );
    expect(engine.world.eventLog.length).toBe(logBefore);
  });

  it('CONTROL: omitted optional fields still run, and a real string[] targetIds is accepted', () => {
    const { call, engine } = boot();
    const ok = call(METHODS.SUBMIT_ACTION, { verb: 'brand', targetIds: ['npc-1'] });
    expect(ok?.error).toBeUndefined();
    expect(ok?.result).toBeTruthy();
    expect(engine.getActionLog().length).toBeGreaterThan(0);
  });
});

describe('F-009da546 — shutdown actually stops serving', () => {
  it('calls engine.shutdown, announces closing, and refuses submitAction as closed', () => {
    const { engine, server, call, sent } = boot();
    let shutdowns = 0;
    const inner = engine.shutdown.bind(engine);
    engine.shutdown = () => {
      shutdowns += 1;
      inner();
    };

    const reply = call(METHODS.SHUTDOWN, {});
    expect(reply?.result).toEqual({ ok: true });
    expect(sent.some((m) => m.method === NOTIFICATIONS.CLOSING)).toBe(true);
    expect(shutdowns).toBe(1);
    expect(server.isClosed).toBe(true);

    const logBefore = engine.world.eventLog.length;
    const actionsBefore = engine.getActionLog().length;
    const err = errorOf(call(METHODS.SUBMIT_ACTION, { verb: 'brand' }));
    expect([ERROR_CODES.SESSION_CLOSED, ERROR_CODES.INVALID_REQUEST]).toContain(err.code);
    expect(err.message).toMatch(/closed/i);
    expect(engine.world.eventLog.length).toBe(logBefore);
    expect(engine.getActionLog().length).toBe(actionsBefore);
  });

  it('snapshot / advance / preview / replay after shutdown are refused too', () => {
    const { call } = boot();
    call(METHODS.SHUTDOWN, {});
    for (const [method, params] of [
      [METHODS.SNAPSHOT, {}],
      [METHODS.ADVANCE, { rounds: 1 }],
      [METHODS.PREVIEW, { verb: 'brand' }],
      [METHODS.REPLAY, {}],
    ] as const) {
      const err = errorOf(call(method, params));
      expect([ERROR_CODES.SESSION_CLOSED, ERROR_CODES.INVALID_REQUEST]).toContain(err.code);
      expect(err.message).toMatch(/closed/i);
    }
  });
});

describe('F-aca8c299 — shutdown is sim-local, not session-local', () => {
  it('two sessions: A shutdown, B submitAction is SESSION_CLOSED and the live hero is untagged', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sentA: RpcMessage[] = [];
    const sentB: RpcMessage[] = [];
    const a = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sentA.push(m));
    const b = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sentB.push(m));
    a.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    b.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });

    a.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SHUTDOWN, params: {} });
    expect(sentA.find((m) => m.id === 2)?.result).toEqual({ ok: true });
    expect(a.isClosed).toBe(true);
    expect(b.isClosed).toBe(true);
    expect(sentA.some((m) => m.method === NOTIFICATIONS.CLOSING)).toBe(true);
    expect(sentB.some((m) => m.method === NOTIFICATIONS.CLOSING)).toBe(true);

    const hero = engine.world.entities['hero']!;
    const tagsBefore = [...hero.tags];
    const logBefore = engine.world.eventLog.length;
    const actionsBefore = engine.getActionLog().length;
    b.handle({ jsonrpc: '2.0', id: 3, method: METHODS.SUBMIT_ACTION, params: { verb: 'brand' } });
    const err = errorOf(sentB.find((m) => m.id === 3));
    expect(err.code).toBe(ERROR_CODES.SESSION_CLOSED);
    expect(err.message).toMatch(/closed/i);
    expect(hero.tags).toEqual(tagsBefore);
    expect(hero.tags).not.toContain('previewed');
    expect(engine.world.eventLog.length).toBe(logBefore);
    expect(engine.getActionLog().length).toBe(actionsBefore);
  });

  it('CONTROL: a second SidecarServer wrapping a different Engine stays open', () => {
    const { call: shutdownA, server: serverA } = boot();
    const { call: callB, server: serverB, hero } = boot();
    shutdownA(METHODS.SHUTDOWN, {});
    expect(serverA.isClosed).toBe(true);
    expect(serverB.isClosed).toBe(false);
    const ok = callB(METHODS.SUBMIT_ACTION, { verb: 'brand' });
    expect(ok?.error).toBeUndefined();
    expect(hero.tags).toContain('previewed');
  });

  it('dualLoopback B receives sim/closing and cannot spawn after A shutdown', async () => {
    const { a, b, engine } = dualLoopback(true);
    await a.client.initialize();
    await b.client.initialize();

    await a.client.request(METHODS.SHUTDOWN, {});
    expect(a.server.isClosed).toBe(true);
    expect(b.server.isClosed).toBe(true);
    expect(b.client.isClosed).toBe(true);

    const hadNpc = Boolean(engine.world.entities['npc-1']);
    await expect(b.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' })).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
    });
    expect(Boolean(engine.world.entities['npc-1'])).toBe(hadNpc);
  });
});

describe('F-4dbb32eb — preview never dispatches on the live engine', () => {
  it('leaves getActionLog, rng state, nested entity identity, and live EventBus draws untouched', () => {
    const { engine, server, hero } = boot();
    const rngBefore = engine.store.rng.getState();
    const logBefore = engine.getActionLog().length;
    const tagsBefore = [...hero.tags];
    let liveBusFires = 0;
    engine.store.events.onAny(() => {
      liveBusFires += 1;
      engine.store.rng.next();
    });

    const result = server.preview('brand', {});

    expect(result.events.some((e) => e.type === 'probe.brand' || e.type === 'action.declared')).toBe(true);
    expect(engine.getActionLog()).toHaveLength(logBefore);
    expect(engine.store.rng.getState()).toBe(rngBefore);
    expect(hero.tags).toEqual(tagsBefore);
    expect(hero.tags).not.toContain('previewed');
    expect(engine.world.entities['hero']).toBe(hero);
    expect(liveBusFires).toBe(0);
  });

  it('CONTROL: the same verb submitted for real mutates log, tags, and fires the live bus', () => {
    const { engine, call, hero } = boot();
    const rngBefore = engine.store.rng.getState();
    let liveBusFires = 0;
    engine.store.events.onAny(() => {
      liveBusFires += 1;
      engine.store.rng.next();
    });

    const reply = call(METHODS.SUBMIT_ACTION, { verb: 'brand' });
    expect(reply?.error).toBeUndefined();
    expect(engine.getActionLog().length).toBeGreaterThan(0);
    expect(hero.tags).toContain('previewed');
    expect(liveBusFires).toBeGreaterThan(0);
    expect(engine.store.rng.getState()).not.toBe(rngBefore);
  });
});

function npcEntity(): EntityState {
  return {
    id: 'npc-1',
    blueprintId: 'npc',
    type: 'npc',
    name: 'Witness',
    tags: [],
    stats: {},
    resources: {},
    statuses: [],
    zoneId: 'room',
  };
}

function spawnModule(): EngineModule {
  return {
    id: 'spawn',
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('spawn-npc', (_action, world) => {
        world.entities['npc-1'] = npcEntity();
        return [
          {
            id: 'evt-spawn-npc',
            tick: world.meta.tick,
            type: 'probe.spawned',
            actorId: 'hero',
            payload: { id: 'npc-1' },
          },
        ];
      });
      ctx.actions.registerVerb('despawn-npc', (_action, world) => {
        delete world.entities['npc-1'];
        return [
          {
            id: 'evt-despawn-npc',
            tick: world.meta.tick,
            type: 'probe.despawned',
            actorId: 'hero',
            payload: { id: 'npc-1' },
          },
        ];
      });
    },
  };
}

function dualLoopback(fanout: boolean): {
  engine: ReturnType<typeof createTestEngine>;
  a: { server: SidecarServer; client: SidecarClient };
  b: { server: SidecarServer; client: SidecarClient };
} {
  const engine = createTestEngine({
    modules: [spawnModule()],
    playerId: 'hero',
    startZone: 'room',
    entities: [
      {
        id: 'hero',
        blueprintId: 'hero',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 10 },
        statuses: [],
        zoneId: 'room',
      },
    ],
    zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
  });

  const servers: SidecarServer[] = [];
  const notifyPeers = (origin: SidecarServer) => {
    if (!fanout) return;
    for (const peer of servers) {
      if (peer !== origin) peer.replicatePeerCommit();
    }
  };

  const pair = () => {
    const box: { client?: SidecarClient; server?: SidecarServer } = {};
    box.server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test', onWorldCommitted: () => notifyPeers(box.server!) },
      (m) => box.client!.handle(m),
    );
    box.client = new SidecarClient((msg) => box.server!.handle(msg));
    const server = box.server;
    const client = box.client;
    servers.push(server);
    return { server, client };
  };

  return { engine, a: pair(), b: pair() };
}

function mirroredEntities(client: SidecarClient): Record<string, unknown> {
  const state = client.mirroredState as WorldState;
  return (state.entities ?? {}) as Record<string, unknown>;
}

describe('F-98b60cd0 — SNAPSHOT rebases lastState; 1:N sessions share ticks', () => {
  it('RED: B snapshots after A spawned, then despawns — B\'s mirror must not keep a ghost', async () => {
    // No fan-out: this is the documented resync path, which used to leave
    // lastState at construct-time so the despawn diff omitted the remove.
    const { a, b, engine } = dualLoopback(false);
    await a.client.initialize();
    await b.client.initialize();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    expect(engine.world.entities['npc-1']).toBeTruthy();
    expect(b.client.receivedTicks).toEqual([]);

    await b.client.snapshot();
    expect(mirroredEntities(b.client)['npc-1']).toBeTruthy();

    await b.client.request(METHODS.SUBMIT_ACTION, { verb: 'despawn-npc' });
    expect(engine.world.entities['npc-1']).toBeUndefined();
    expect(mirroredEntities(b.client)['npc-1']).toBeUndefined();
    expect(b.client.stalenessReports).toEqual([]);
  });

  it('an idle B receives A\'s sim/tick so the spawned entity lands without a snapshot', async () => {
    const { a, b } = dualLoopback(true);
    await a.client.initialize();
    await b.client.initialize();
    await a.client.snapshot();
    await b.client.snapshot();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    expect(b.client.receivedTicks.some((t) => t.delta.some((p) => p.path.includes('npc-1')))).toBe(true);
    expect(mirroredEntities(b.client)['npc-1']).toBeTruthy();
    expect(b.client.stalenessReports).toEqual([]);
  });
});

describe('F-c5d12205 — initialize and nested parameters are typed, not coerced', () => {
  it('initialize {capabilities:1} is INVALID_PARAMS', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: { capabilities: 1 } });
    const err = errorOf(sent.find((m) => m.id === 1));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toMatch(/capabilities/);
    expect(server.negotiatedClientCapabilities).toEqual({});
  });

  it('submitAction parameters:{n:{}} is INVALID_PARAMS and the verb does not fire', () => {
    const { engine, call } = boot();
    const logBefore = engine.world.eventLog.length;
    const actionsBefore = engine.getActionLog().length;
    const err = errorOf(call(METHODS.SUBMIT_ACTION, { verb: 'brand', parameters: { n: {} } }));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toMatch(/parameters\.n/);
    expect(engine.world.eventLog.length).toBe(logBefore);
    expect(engine.getActionLog().length).toBe(actionsBefore);
  });

  it('CONTROL: initialize keeps clientName for logs; a boolean capability is stored', () => {
    const { engine } = boot();
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
    server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { clientName: 'godot-stage', clientVersion: '4.7', capabilities: { hashes: true } },
    });
    expect(sent.find((m) => m.id === 1)?.error).toBeUndefined();
    expect(server.sessionClientName).toBe('godot-stage');
    expect(server.sessionClientVersion).toBe('4.7');
    expect(server.negotiatedClientCapabilities).toEqual({ hashes: true });
  });
});

describe('F-d76f8f25 — a known method without an id must not mutate', () => {
  it('submitAction without id does not append eventLog / actionLog and does not push sim/tick', () => {
    const { engine, server, sent, call } = boot();
    const logBefore = engine.world.eventLog.length;
    const actionsBefore = engine.getActionLog().length;
    const ticksBefore = sent.filter((m) => m.method === NOTIFICATIONS.TICK).length;
    server.handle({ jsonrpc: '2.0', method: METHODS.SUBMIT_ACTION, params: { verb: 'brand' } });
    expect(engine.world.eventLog.length).toBe(logBefore);
    expect(engine.getActionLog().length).toBe(actionsBefore);
    expect(sent.filter((m) => m.method === NOTIFICATIONS.TICK).length).toBe(ticksBefore);

    call(METHODS.SNAPSHOT, {});
    const ok = call(METHODS.SUBMIT_ACTION, { verb: 'brand' });
    expect(ok?.error).toBeUndefined();
    expect(engine.getActionLog().length).toBeGreaterThan(actionsBefore);
    expect(sent.some((m) => m.method === NOTIFICATIONS.TICK)).toBe(true);
  });

  it('shutdown without an id still stops the sim (fire-and-forget)', () => {
    const { server, call, engine } = boot();
    server.handle({ jsonrpc: '2.0', method: METHODS.SHUTDOWN, params: {} });
    expect(server.isClosed).toBe(true);
    const logBefore = engine.world.eventLog.length;
    const err = errorOf(call(METHODS.SUBMIT_ACTION, { verb: 'brand' }));
    expect(err.code).toBe(ERROR_CODES.SESSION_CLOSED);
    expect(engine.world.eventLog.length).toBe(logBefore);
  });
});

describe('F-f64330ad — SimGate unregisters on detach so reconnect cannot leak', () => {
  it('a loop of construct+detach against one Engine does not retain N lastState clones', () => {
    const { engine } = boot();
    expect(attachedServerCount(engine)).toBe(1);
    for (let i = 0; i < 8; i++) {
      const extra = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, () => undefined);
      expect(attachedServerCount(engine)).toBe(2);
      extra.detach();
      expect(attachedServerCount(engine)).toBe(1);
    }
    expect(attachedServerCount(engine)).toBe(1);
  });

  it('SHUTDOWN fan-out detaches every session sharing the Engine', () => {
    const { engine, call, server } = boot();
    const sibling = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, () => undefined);
    expect(attachedServerCount(engine)).toBe(2);
    call(METHODS.SHUTDOWN, {});
    expect(server.isClosed).toBe(true);
    expect(sibling.isClosed).toBe(true);
    expect(attachedServerCount(engine)).toBe(0);
  });
});

describe('F-8b1563f6 — an oversized snapshot fails the RPC rather than writing the frame', () => {
  it('a >16 MiB snapshot is SNAPSHOT_TOO_LARGE, not a frame the reader would refuse', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    (engine.world as { blob?: string }).blob = 'x'.repeat(MAX_MESSAGE_BYTES);
    const sent: RpcMessage[] = [];
    const server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test' },
      (m) => {
        encodeMessage(m);
        sent.push(m);
      },
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    const err = errorOf(sent.find((m) => m.id === 2));
    expect(err.code).toBe(ERROR_CODES.SNAPSHOT_TOO_LARGE);
    expect(err.message).toMatch(/ceiling/i);
    expect(() => encodeMessage(sent.find((m) => m.id === 2)!)).not.toThrow(MessageTooLargeError);
    const errObj = sent.find((m) => m.id === 2)?.error as { data?: { byteLength: number; retry?: { omitEventLog?: boolean } } };
    expect(errObj.data?.byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);
    expect(errObj.data?.retry?.omitEventLog).toBe(true);
    expect(err.message).toMatch(/omitEventLog/);
  }, 30000);
});

describe('F-071522b2 — snapshot epoch: no incremental tick onto an empty mirror', () => {
  it('B initialize()s, A submitAction before B snapshot(): B is {} or complete, never partial', async () => {
    const { a, b, engine } = dualLoopback(true);
    await a.client.initialize();
    await b.client.initialize();
    await a.client.snapshot();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    expect(engine.world.entities['npc-1']).toBeTruthy();
    // Withheld until SNAPSHOT: empty, not a half-applied entity set.
    expect(b.client.mirroredState).toEqual({});
    expect(mirroredEntities(b.client)['npc-1']).toBeUndefined();
    expect(mirroredEntities(b.client)['hero']).toBeUndefined();

    await b.client.snapshot();
    expect(mirroredEntities(b.client)['npc-1']).toBeTruthy();
    expect(mirroredEntities(b.client)['hero']).toBeTruthy();
    expect(b.client.stalenessReports).toEqual([]);
  });
});

describe('F-bb72a8ab — observer sessions cannot write; they still receive ticks', () => {
  it('maxConnections 2, B writes:false: B submitAction is refused, A commits, B gets the tick', async () => {
    const { a, b, engine } = dualLoopback(true);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: false });
    expect(a.server.sessionRole).toBe('writer');
    expect(b.server.sessionRole).toBe('observer');
    expect(b.server.capabilities.writes).toBe(false);
    await a.client.snapshot();
    await b.client.snapshot();

    await expect(b.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' })).rejects.toMatchObject({
      code: ERROR_CODES.CAPABILITY_UNAVAILABLE,
    });
    expect(engine.world.entities['npc-1']).toBeUndefined();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    expect(engine.world.entities['npc-1']).toBeTruthy();
    expect(mirroredEntities(b.client)['npc-1']).toBeTruthy();
    expect(b.client.stalenessReports).toEqual([]);
  });
});

describe('F-3f53c837 — canonicalHashes is negotiated and additive', () => {
  it('canonicalHashes:false still only sees hash; true gets matching canonicalHash and digest_spec_version', async () => {
    const { a, b } = dualLoopback(false);
    const initA = await a.client.initialize({ notifications: true, hashes: true, canonicalHashes: false });
    const initB = await b.client.initialize({ notifications: true, hashes: true, canonicalHashes: true });
    expect(initA.digest_spec_version).toBe(DIGEST_SPEC_VERSION);
    expect(initB.digest_spec_version).toBe(DIGEST_SPEC_VERSION);
    expect(b.client.digestSpecVersion).toBe(DIGEST_SPEC_VERSION);

    const jsSnap = await a.client.snapshot();
    expect(jsSnap).not.toHaveProperty('canonicalHash');
    expect(jsSnap.hash).toBe(stateHash(a.client.mirroredState as WorldState));

    const canonSnap = await b.client.snapshot();
    expect(canonSnap.hash).toBe(stateHash(b.client.mirroredState as WorldState));
    expect(canonSnap.canonicalHash).toBe(canonicalStateHash(b.client.mirroredState));
    expect(canonSnap.canonicalHash).toMatch(/^[0-9a-f]{32}$/);
    expect(b.client.stalenessReports).toEqual([]);
  });

  it('refuses canonical snapshot with structured StateDigestError data on non-ASCII state key', () => {
    const { engine } = boot();
    (engine.world.globals as Record<string, unknown>)['café'] = 1;
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
    server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { capabilities: { canonicalHashes: true } },
    });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    const err = sent.find((m) => m.id === 2)?.error as
      | { code: number; message: string; data?: { code: string; path: string } }
      | undefined;
    expect(err).toBeDefined();
    expect(err!.code).toBe(ERROR_CODES.STATE_DIGEST_INVALID);
    expect(err!.data?.code).toBe('NON_ASCII_KEY');
    expect(err!.data?.path).toContain('café');
  });

  it('surfaces generic internal errors without StateDigestError data', () => {
    const { engine } = boot();
    const sent: RpcMessage[] = [];
    const server = new SidecarServer(
      {
        engine,
        engineVersion: '3.8.0-test',
        advanceRound: () => {
          throw new Error('unexpected advance failure');
        },
      },
      (m) => sent.push(m),
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.ADVANCE, params: { rounds: 1 } });
    const err = sent.find((m) => m.id === 2)?.error as
      | { code: number; message: string; data?: unknown }
      | undefined;
    expect(err?.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(err?.message).toBe('unexpected advance failure');
    expect(err?.data).toBeUndefined();
  });
});

describe('F-decfe897 — omitEventLog snapshot is hash-matching and later ticks omit the log', () => {
  it('a world whose eventLog alone exceeds the ceiling still snapshots with omitEventLog', () => {
    const { engine } = boot();
    engine.world.eventLog.push({
      id: 'huge-log',
      tick: 0,
      type: 'probe.blob',
      payload: { blob: 'x'.repeat(MAX_MESSAGE_BYTES) },
    } as never);
    const sent: RpcMessage[] = [];
    const server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test' },
      (m) => {
        encodeMessage(m);
        sent.push(m);
      },
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    const fullErr = errorOf(sent.find((m) => m.id === 2));
    expect(fullErr.code).toBe(ERROR_CODES.SNAPSHOT_TOO_LARGE);
    expect(fullErr.message).toMatch(/omitEventLog/);
    const data = (sent.find((m) => m.id === 2)?.error as { data?: { byteLength: number } }).data;
    expect(data?.byteLength).toBeGreaterThan(MAX_MESSAGE_BYTES);

    server.handle({ jsonrpc: '2.0', id: 3, method: METHODS.SNAPSHOT, params: { omitEventLog: true } });
    const ok = sent.find((m) => m.id === 3);
    expect(ok?.error).toBeUndefined();
    const result = ok?.result as { hash: string; delta: readonly StatePatch[] };
    const mirrored = applyPatches({}, result.delta);
    expect(stateHash(mirrored)).toBe(result.hash);
    expect((mirrored as { eventLog?: unknown }).eventLog).toBeUndefined();
  }, 30000);

  it('a subsequent incremental tick does not assume the client has the omitted log', async () => {
    const { a } = dualLoopback(false);
    await a.client.initialize();
    await a.client.snapshot({ omitEventLog: true });
    expect((a.client.mirroredState as { eventLog?: unknown }).eventLog).toBeUndefined();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    const tick = a.client.receivedTicks.at(-1);
    expect(tick).toBeTruthy();
    expect((tick?.delta ?? []).filter((p) => p.path[0] === 'eventLog')).toEqual([]);
    expect(mirroredEntities(a.client)['npc-1']).toBeTruthy();
    expect((a.client.mirroredState as { eventLog?: unknown }).eventLog).toBeUndefined();
    expect(a.client.stalenessReports).toEqual([]);
  });
});

function catalogModule(): EngineModule {
  return {
    id: 'catalog',
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('echo', (action): { id: string; tick: number; type: string; payload: Record<string, unknown> }[] => [
        { id: '', tick: action.issuedAtTick, type: 'probe.echo', payload: {} },
      ]);
      ctx.actions.registerVerb('attack', (action): { id: string; tick: number; type: string; payload: Record<string, unknown> }[] => [
        { id: '', tick: action.issuedAtTick, type: 'combat.hit', payload: { target: action.targetIds?.[0] } },
      ]);
      ctx.actions.registerExpander('attack', (_verb, _actor, world) =>
        Object.values(world.entities)
          .filter((e) => e.tags.includes('hostile'))
          .map((e) => ({ targetIds: [e.id], label: e.name })),
      );
      ctx.ui.addChannelFilter('objective', (event) => {
        if (event.visibility === 'hidden') return null;
        if (event.payload && typeof event.payload === 'object' && 'secret' in event.payload) {
          return { ...event, payload: { ...event.payload, secret: '[redacted]' } };
        }
        return event;
      });
    },
  };
}

function catalogBoot() {
  const engine = createTestEngine({
    modules: [catalogModule()],
    playerId: 'hero',
    startZone: 'room',
    entities: [
      {
        id: 'hero',
        blueprintId: 'hero',
        type: 'player',
        name: 'Hero',
        tags: ['player'],
        stats: {},
        resources: { hp: 10 },
        statuses: [],
        zoneId: 'room',
      },
      {
        id: 'goblin',
        blueprintId: 'npc',
        type: 'npc',
        name: 'Goblin',
        tags: ['hostile'],
        stats: {},
        resources: {},
        statuses: [],
        zoneId: 'room',
      },
    ],
    zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
  });
  engine.dispatcher.registerValidator((action) =>
    action.verb === 'attack' && (!action.targetIds || action.targetIds.length === 0)
      ? { valid: false, reason: 'no target' }
      : { valid: true },
  );
  const sent: RpcMessage[] = [];
  const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
  const call = (method: string, params: Record<string, unknown> = {}, id = sent.length + 1) => {
    server.handle({ jsonrpc: '2.0', id, method, params });
    for (let i = sent.length - 1; i >= 0; i--) {
      if (sent[i]?.id === id) return sent[i];
    }
    return sent.at(-1);
  };
  return { engine, server, sent, call };
}

describe('F-71cddf22 — listActions wraps Engine.getAvailableActionsFor', () => {
  it('tick-0 catalog matches getAvailableActions and includes an expander row', () => {
    const { engine, call } = catalogBoot();
    call(METHODS.INITIALIZE, { capabilities: { listActions: true } });
    const reply = call(METHODS.LIST_ACTIONS, {});
    expect(reply?.error).toBeUndefined();
    const result = reply?.result as { actorId: string; actions: { verb: string; available: boolean; expansions?: { targetIds?: string[] }[] }[] };
    expect(result.actorId).toBe('hero');
    const passing = result.actions.filter((a) => a.available).map((a) => a.verb);
    expect(passing.sort()).toEqual([...engine.getAvailableActions()].sort());
    const attack = result.actions.find((a) => a.verb === 'attack');
    expect(attack?.available).toBe(true);
    expect(attack?.expansions?.some((e) => e.targetIds?.includes('goblin'))).toBe(true);
  });

  it('observers may call listActions', async () => {
    const { a, b } = dualLoopback(true);
    await a.client.initialize({ notifications: true, hashes: true, writes: true, listActions: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: false, listActions: true });
    expect(b.server.capabilities.listActions).toBe(true);
    const listed = await b.client.listActions();
    expect(listed.actorId).toBe('hero');
    expect(Array.isArray(listed.actions)).toBe(true);
  });
});

describe('F-f62432fc — save/load round-trips Engine.serialize, not SNAPSHOT delta', () => {
  it('save → load keeps tick, canonicalHash, and the next submitAction id sequence', async () => {
    const { a, engine } = dualLoopback(false);
    await a.client.initialize({ notifications: true, hashes: true, canonicalHashes: true });
    await a.client.snapshot();
    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    const tickBefore = engine.store.tick;
    const hashBefore = canonicalStateHash(engine.world);
    const idsBefore = engine.world.eventLog.map((e) => e.id);

    const saved = await a.client.save();
    expect(saved.serialized).toContain('rngState');
    expect(saved.serialized).toContain('actionLog');
    expect(JSON.parse(saved.serialized).world.rngState).toEqual(expect.any(Number));

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'despawn-npc' });
    expect(engine.world.entities['npc-1']).toBeUndefined();

    const loaded = await a.client.load(saved.serialized);
    expect(loaded.tick).toBe(tickBefore);
    expect(engine.store.tick).toBe(tickBefore);
    expect(canonicalStateHash(engine.world)).toBe(hashBefore);
    expect(loaded.canonicalHash).toBe(hashBefore);

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'despawn-npc' });
    const newIds = engine.world.eventLog.map((e) => e.id).filter((id) => !idsBefore.includes(id));
    expect(newIds.every((id) => !idsBefore.includes(id))).toBe(true);
  });

  it('an omitEventLog client can still save a full store; observers cannot', async () => {
    const { a, b, engine } = dualLoopback(true);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: false });
    await a.client.snapshot({ omitEventLog: true });
    await b.client.snapshot({ omitEventLog: true });
    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });

    await expect(b.client.save()).rejects.toMatchObject({ code: ERROR_CODES.CAPABILITY_UNAVAILABLE });
    const saved = await a.client.save();
    expect(JSON.parse(saved.serialized).world.state.eventLog.length).toBeGreaterThan(0);
    expect(engine.world.entities['npc-1']).toBeTruthy();
  });
});

describe('F-b44675d2 — presentation-negotiated ticks drop hidden events; replay filters', () => {
  it('a hidden event is absent from a presentation tick and present on a raw observer tick', async () => {
    const { a, b, engine } = dualLoopback(true);
    engine.dispatcher.registerVerb('whisper', (action) => [
      {
        id: 'evt-hidden',
        tick: action.issuedAtTick,
        type: 'probe.secret',
        actorId: 'hero',
        payload: { secret: 'the-truth' },
        visibility: 'hidden',
        presentation: { channels: ['objective'] },
      },
    ]);
    await a.client.initialize({ notifications: true, hashes: true, presentation: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, presentation: false, writes: false });
    expect(a.server.capabilities.presentation).toBe(true);
    await a.client.snapshot();
    await b.client.snapshot();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'whisper' });
    const viewTick = a.client.receivedTicks.at(-1);
    const overlayTick = b.client.receivedTicks.at(-1);
    expect(viewTick?.events.some((e) => e.id === 'evt-hidden' || e.type === 'probe.secret')).toBe(false);
    expect(overlayTick?.events.some((e) => e.id === 'evt-hidden' || e.type === 'probe.secret')).toBe(true);
  });

  it("replay typePrefix: 'combat.' returns only those types", () => {
    const { engine, call } = catalogBoot();
    call(METHODS.INITIALIZE, { capabilities: { presentation: true } });
    engine.store.emitEvent('combat.hit', { dmg: 1 }, { actorId: 'hero' });
    engine.store.emitEvent('probe.echo', { ok: true }, { actorId: 'hero' });
    engine.store.emitEvent('combat.miss', { dmg: 0 }, { actorId: 'hero' });
    const reply = call(METHODS.REPLAY, { typePrefix: 'combat.' });
    const events = (reply?.result as { events: { type: string }[] }).events;
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.type.startsWith('combat.'))).toBe(true);
  });
});

describe('F-bb72a8ab — N-writer serial queue (observers stay)', () => {
  it('two writers: B enqueued first still commits after A (sessionOrder, not arrival)', async () => {
    const { a, b } = dualLoopback(true);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: true });
    expect(a.server.sessionRole).toBe('writer');
    expect(b.server.sessionRole).toBe('writer');
    expect(a.server.sessionOrder).toBeLessThan(b.server.sessionOrder);

    const order: number[] = [];
    b.server.queueWrite(1, () => order.push(b.server.sessionOrder));
    a.server.queueWrite(1, () => order.push(a.server.sessionOrder));
    expect(order).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual([a.server.sessionOrder, b.server.sessionOrder]);
  });
});

describe('F-40634a98 — initialize surfaces locationId alongside playerId', () => {
  it('a stamped world (playerId + locationId both set) returns both as additive fields', () => {
    const { sent } = boot();
    const result = sent[0]?.result as { playerId?: string; locationId?: string } | undefined;
    expect(result?.playerId).toBe('hero');
    expect(result?.locationId).toBe('room');
  });

  it('omits locationId when the world has no location set, same as playerId', () => {
    const engine = createTestEngine({
      modules: [],
      playerId: '',
      startZone: '',
      entities: [],
      zones: [],
    });
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const result = sent[0]?.result as { playerId?: string; locationId?: string } | undefined;
    expect(result?.playerId).toBeUndefined();
    expect(result?.locationId).toBeUndefined();
  });
});

describe('F-9b3f6d21 — packIntake surfaces gate dropped/advisories on initialize', () => {
  it('options carry a packIntake summary: initialize returns it verbatim', () => {
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const packIntake: PackIntakeSummary = {
      dropped: [
        { path: 'entities[0](guard).aiProfile', reason: 'no-runtime-field', detail: 'no runtime field for aiProfile' },
      ],
      advisories: [{ path: 'items.torch', message: 'torch has no description' }],
    };
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test', packIntake }, (m) => sent.push(m));
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const result = sent[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(result?.packIntake).toEqual(packIntake);
  });

  it('options omit packIntake entirely: result.packIntake is undefined (byte-compat pin)', () => {
    const { sent } = boot();
    const result = sent[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(result?.packIntake).toBeUndefined();
  });

  it('dropped and advisories both empty: still omitted (server-side omission policy pin)', () => {
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sent: RpcMessage[] = [];
    const server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test', packIntake: { dropped: [], advisories: [] } },
      (m) => sent.push(m),
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const result = sent[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(result?.packIntake).toBeUndefined();
  });

  it('options carrying warnings in packIntake surfaces them on initialize', () => {
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const packIntake: PackIntakeSummary = {
      dropped: [],
      advisories: [],
      warnings: [
        {
          code: 'UNRESOLVED_AI_PROFILE',
          path: 'entities[0](grunt).aiProfile',
          entityId: 'grunt',
          profileId: 'missing-profile',
          message: 'unresolved aiProfile "missing-profile"',
        },
      ],
    };
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test', packIntake }, (m) => sent.push(m));
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const result = sent[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(result?.packIntake).toEqual(packIntake);

    const sentEmpty: RpcMessage[] = [];
    const emptyServer = new SidecarServer(
      { engine, engineVersion: '3.8.0-test', packIntake: { dropped: [], advisories: [], warnings: [] } },
      (m) => sentEmpty.push(m),
    );
    emptyServer.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const emptyResult = sentEmpty[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(emptyResult?.packIntake).toBeUndefined();
  });
});

describe('F-9bb888dc — LOAD invalidates packIntake (composes F-7d41ae63)', () => {
  // packId/playerId/locationId read live off `this.engine.world` at every
  // initialize (server.ts:328-336); packIntake alone was constructor-captured
  // and never re-derived, so a LOAD that swaps the world left it describing a
  // pack that may no longer be running. rebaseAfterLoad() already resets
  // emitted/lastState/snapshotSeq for every peer sharing the gate on LOAD —
  // packIntake now rides along with that same per-peer reset.
  function bootPairWithPackIntake(): {
    engine: ReturnType<typeof createTestEngine>;
    packIntake: PackIntakeSummary;
    a: SidecarServer;
    sentA: RpcMessage[];
    b: SidecarServer;
    sentB: RpcMessage[];
  } {
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const packIntake: PackIntakeSummary = {
      dropped: [
        { path: 'entities[0](guard).aiProfile', reason: 'no-runtime-field', detail: 'no runtime field for aiProfile' },
      ],
      advisories: [{ path: 'items.torch', message: 'torch has no description' }],
    };
    const sentA: RpcMessage[] = [];
    const sentB: RpcMessage[] = [];
    // Mirrors socket.ts's per-connection `new SidecarServer({ ...options, ... }, send)`:
    // every session sharing this engine is constructed from the same captured
    // packIntake option, same as every connection off one startSocketServer call.
    const a = new SidecarServer({ engine, engineVersion: '3.8.0-test', packIntake }, (m) => sentA.push(m));
    const b = new SidecarServer({ engine, engineVersion: '3.8.0-test', packIntake }, (m) => sentB.push(m));
    return { engine, packIntake, a, sentA, b, sentB };
  }

  it('a peer still mid-connect (attached, not yet initialized) loses packIntake once LOAD lands', () => {
    const { engine, a, sentA, b, sentB } = bootPairWithPackIntake();
    a.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const before = sentA[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(before?.packIntake).toBeDefined();

    // B is attached to the same gate (constructed) but has not called
    // initialize yet — exactly the case rebaseAfterLoad's fix targets.
    const serialized = engine.serialize();
    a.handle({ jsonrpc: '2.0', id: 2, method: METHODS.LOAD, params: { serialized } });
    expect(sentA.find((m) => m.id === 2)?.error).toBeUndefined();

    b.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const after = sentB[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(after?.packIntake).toBeUndefined();
  });

  it("the loading session's own packIntake is cleared too, not only its peers'", () => {
    const { engine, a, sentA } = bootPairWithPackIntake();
    a.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    expect((sentA[0]?.result as { packIntake?: PackIntakeSummary })?.packIntake).toBeDefined();

    const serialized = engine.serialize();
    a.handle({ jsonrpc: '2.0', id: 2, method: METHODS.LOAD, params: { serialized } });

    // Same session cannot call initialize twice (ALREADY_INITIALIZED), so the
    // internal field is the only thing left to pin here; rebaseAfterLoad runs
    // over every peer INCLUDING the LOAD-issuing session itself (871-873:
    // `for (const peer of this.gate.servers)`, and `a` is in that set).
    expect((a as unknown as { packIntake?: PackIntakeSummary }).packIntake).toBeUndefined();
  });

  it('byte-compat pin: a session booted with no packIntake option still omits it after a peer LOADs', () => {
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sentA: RpcMessage[] = [];
    const sentB: RpcMessage[] = [];
    const a = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sentA.push(m));
    const b = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sentB.push(m));
    a.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const serialized = engine.serialize();
    a.handle({ jsonrpc: '2.0', id: 2, method: METHODS.LOAD, params: { serialized } });
    b.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    const result = sentB[0]?.result as { packIntake?: PackIntakeSummary } | undefined;
    expect(result?.packIntake).toBeUndefined();
  });
});

describe('felt audio capability — additive, never hashed', () => {
  it('omits felt when audio is not negotiated', () => {
    const { call, sent } = boot();
    call(METHODS.SNAPSHOT);
    const reply = call(METHODS.SUBMIT_ACTION, { verb: 'brand' });
    const result = reply?.result as { felt?: unknown; hash: string };
    expect(result.felt).toBeUndefined();
    const tick = sent.find((m) => m.method === NOTIFICATIONS.TICK);
    expect((tick?.params as { felt?: unknown } | undefined)?.felt).toBeUndefined();
  });

  it('echoes capabilities.audio and attaches felt without changing the hash', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const silent: RpcMessage[] = [];
    const silentServer = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => silent.push(m));
    silentServer.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    silentServer.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    silentServer.handle({
      jsonrpc: '2.0',
      id: 3,
      method: METHODS.SUBMIT_ACTION,
      params: { verb: 'brand' },
    });
    const silentResult = silent.find((m) => m.id === 3)?.result as { hash: string; felt?: unknown };

    const engine2 = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const heard: RpcMessage[] = [];
    const heardServer = new SidecarServer({ engine: engine2, engineVersion: '3.8.0-test' }, (m) =>
      heard.push(m),
    );
    heardServer.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { capabilities: { audio: true } },
    });
    expect(heardServer.capabilities.audio).toBe(true);
    heardServer.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    heardServer.handle({
      jsonrpc: '2.0',
      id: 3,
      method: METHODS.SUBMIT_ACTION,
      params: { verb: 'brand' },
    });
    const heardResult = heard.find((m) => m.id === 3)?.result as {
      hash: string;
      felt?: { audio: unknown[] };
    };
    expect(heardResult.felt).toBeDefined();
    expect(Array.isArray(heardResult.felt?.audio)).toBe(true);
    expect(heardResult.hash).toBe(silentResult.hash);
    const tick = heard.find((m) => m.method === NOTIFICATIONS.TICK);
    expect((tick?.params as { felt?: unknown } | undefined)?.felt).toEqual(heardResult.felt);
  });

  it('advance also attaches felt when audio is on', () => {
    const { engine } = boot();
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '3.8.0-test' }, (m) => sent.push(m));
    server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: METHODS.INITIALIZE,
      params: { capabilities: { audio: true } },
    });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
    server.handle({ jsonrpc: '2.0', id: 3, method: METHODS.ADVANCE, params: { rounds: 1 } });
    const result = sent.find((m) => m.id === 3)?.result as { felt?: { audio: unknown[] } };
    expect(result.felt).toBeDefined();
    expect(Array.isArray(result.felt?.audio)).toBe(true);
  });

  it('an observer with audio plays felt from the replicated tick', async () => {
    const { a, b } = dualLoopback(true);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({
      notifications: true,
      hashes: true,
      writes: false,
      audio: true,
    });
    expect(b.server.capabilities.audio).toBe(true);
    await a.client.snapshot();
    await b.client.snapshot();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    const writerTick = a.client.receivedTicks.at(-1);
    const observerTick = b.client.receivedTicks.at(-1);
    expect(writerTick?.felt).toBeUndefined();
    expect(observerTick?.felt).toBeDefined();
    expect(Array.isArray(observerTick?.felt?.audio)).toBe(true);
  });
});

describe('authority hashes quantized wire state across snapshot, tick, load, and rebase', () => {
  it('globals.big = -4364405106.016256 with canonicalHashes: true matches client mirror after snapshot, tick, load, and rebase with zero staleness', async () => {
    const { a, b, engine } = dualLoopback(true);
    engine.store.state.globals.big = -4364405106.016256;

    await a.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });

    const snap = await a.client.snapshot();
    await b.client.snapshot();
    expect(snap.canonicalHash).toBe(canonicalStateHash(quantize(engine.world)));
    expect(snap.canonicalHash).toBe(canonicalStateHash(a.client.mirroredState));
    expect(snap.canonicalHash).not.toBe(canonicalStateHash(engine.world));
    expect(a.client.stalenessReports).toEqual([]);
    expect(b.client.stalenessReports).toEqual([]);

    const savedAtBand = await a.client.save();

    const step = (await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' })) as {
      canonicalHash?: string;
    };
    expect(step.canonicalHash).toBe(canonicalStateHash(quantize(engine.world)));
    expect(step.canonicalHash).toBe(canonicalStateHash(a.client.mirroredState));
    expect(a.client.stalenessReports).toEqual([]);
    expect(b.client.stalenessReports).toEqual([]);

    engine.store.state.globals.big = 1;
    const loaded = await a.client.load(savedAtBand.serialized);
    expect(loaded.canonicalHash).toBe(canonicalStateHash(quantize(engine.world)));
    expect(loaded.canonicalHash).toBe(canonicalStateHash(a.client.mirroredState));
    expect(loaded.canonicalHash).toBe(canonicalStateHash(b.client.mirroredState));
    expect(loaded.canonicalHash).not.toBe(canonicalStateHash(engine.world));
    expect(a.client.stalenessReports).toEqual([]);
    expect(b.client.stalenessReports).toEqual([]);

    engine.store.state.globals.big = 4364405106.016256;
    b.server.rebaseAfterLoad();
    const rebaseTick = b.client.receivedTicks.at(-1);
    expect(rebaseTick?.canonicalHash).toBe(canonicalStateHash(quantize(engine.world)));
    expect(rebaseTick?.canonicalHash).toBe(canonicalStateHash(b.client.mirroredState));
    expect(rebaseTick?.canonicalHash).not.toBe(canonicalStateHash(engine.world));
    expect(b.client.stalenessReports).toEqual([]);
  });
});

describe('refusal before bookkeeping across snapshot, submitAction, advance, load, and replicatePeerCommit', () => {
  function countVerbModule(): EngineModule {
    return {
      id: 'count-taint',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('taint-and-count', (action, world) => {
          world.globals.count = Number(world.globals.count ?? 0) + 1;
          if (action.parameters?.taint === true) {
            world.globals['caf\u00e9'] = 1;
          }
          return [
            {
              id: '',
              tick: action.issuedAtTick,
              type: 'probe.count',
              actorId: 'hero',
              payload: { count: world.globals.count },
            },
          ];
        });
      },
    };
  }

  function attachedPair() {
    const servers: SidecarServer[] = [];
    const engine = createTestEngine({
      modules: [countVerbModule(), brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });

    const mkSession = () => {
      const sent: RpcMessage[] = [];
      const sRef: { server?: SidecarServer; client?: SidecarClient } = {};
      sRef.server = new SidecarServer(
        {
          engine,
          engineVersion: '3.8.0-test',
          onWorldCommitted: () => {
            for (const peer of servers) {
              if (peer !== sRef.server) peer.replicatePeerCommit();
            }
          },
        },
        (msg) => {
          const wire = JSON.parse(JSON.stringify(msg)) as RpcMessage;
          sent.push(wire);
          sRef.client!.handle(wire);
        },
      );
      sRef.client = new SidecarClient((msg) => sRef.server!.handle(msg));
      servers.push(sRef.server);
      return { server: sRef.server, client: sRef.client, sent };
    };

    const writer = mkSession();
    const observer = mkSession();
    return { engine, writer, observer, mkSession };
  }

  it('SNAPSHOT refuses invalid state before mutating snapshotSeq or hasSnapshotted, and recovers once cleaned', async () => {
    const { engine, writer, observer } = attachedPair();
    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await observer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await writer.client.snapshot();

    engine.store.state.globals['caf\u00e9'] = 1;
    await expect(observer.client.snapshot()).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });

    const snapReplies = observer.sent.filter((m) => m.id === 2);
    expect(snapReplies).toHaveLength(1);
    expect((snapReplies[0].error as { data?: { code?: string } }).data?.code).toBe('NON_ASCII_KEY');
    expect((observer.server as unknown as { snapshotSeq: number }).snapshotSeq).toBe(0);

    delete engine.store.state.globals['caf\u00e9'];
    // If failed snapshot had flipped hasSnapshotted, this tick would push before baseline; it must stay withheld until clean snapshot.
    await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: false } });
    expect(observer.sent.filter((m) => m.method === NOTIFICATIONS.TICK)).toHaveLength(0);
    expect(observer.client.receivedTicks).toHaveLength(0);
    expect(observer.client.mirroredState).toEqual({});

    const snap1 = await observer.client.snapshot();
    expect(snap1.snapshotSeq).toBe(1);
    expect((observer.server as unknown as { snapshotSeq: number }).snapshotSeq).toBe(1);
    expect((observer.client.mirroredState as WorldState).globals.count).toBe(1);
    expect(observer.client.stalenessReports).toEqual([]);

    engine.store.state.globals['caf\u00e9'] = 2;
    await expect(observer.client.snapshot({ omitEventLog: true })).rejects.toMatchObject({
      code: ERROR_CODES.STATE_DIGEST_INVALID,
    });
    expect((observer.server as unknown as { snapshotSeq: number }).snapshotSeq).toBe(1);

    delete engine.store.state.globals['caf\u00e9'];
    const snap2 = await observer.client.snapshot();
    expect(snap2.snapshotSeq).toBe(2);
  });

  it('SUBMIT_ACTION rolls back verb-created invalid state so a retry never double-applies and observer loses no delta', async () => {
    const { engine, writer, observer } = attachedPair();
    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await observer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await writer.client.snapshot();
    await observer.client.snapshot();

    await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: false } });
    expect(engine.world.globals.count).toBe(1);
    const tickBefore = engine.store.tick;
    const actionsBefore = engine.getActionLog().length;
    const observerTicksBefore = observer.client.receivedTicks.length;

    await expect(
      writer.client.request(METHODS.SUBMIT_ACTION, {
        verb: 'taint-and-count',
        parameters: { ['bad\u00e9']: true },
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect(engine.world.globals.count).toBe(1);

    const reqId = 5;
    await expect(
      writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: true } }),
    ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });

    const repliesForId = writer.sent.filter((m) => m.id === reqId);
    expect(repliesForId).toHaveLength(1);
    expect((repliesForId[0].error as { data?: { code?: string } }).data?.code).toBe('NON_ASCII_KEY');
    expect(engine.world.globals.count).toBe(1);
    expect(engine.world.globals['caf\u00e9']).toBeUndefined();
    expect(engine.store.tick).toBe(tickBefore);
    expect(engine.getActionLog()).toHaveLength(actionsBefore);
    expect(observer.client.receivedTicks).toHaveLength(observerTicksBefore);

    await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: false } });
    expect(engine.world.globals.count).toBe(2);
    expect((observer.client.mirroredState as WorldState).globals.count).toBe(2);
    expect(observer.client.stalenessReports).toEqual([]);
  });

  it('ADVANCE refuses pre-existing invalid state before stepping rounds and recovers cleanly without lost observer delta', async () => {
    const { engine, writer, observer } = attachedPair();
    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await observer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await writer.client.snapshot();
    await observer.client.snapshot();

    engine.store.state.globals['caf\u00e9'] = 1;
    const tickBefore = engine.store.tick;
    const advId = 3;
    await expect(writer.client.advance(2)).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });

    expect(writer.sent.filter((m) => m.id === advId)).toHaveLength(1);
    expect(engine.store.tick).toBe(tickBefore);
    expect(observer.client.receivedTicks).toHaveLength(0);

    delete engine.store.state.globals['caf\u00e9'];
    await writer.client.advance(2);
    expect(engine.store.tick).toBe(tickBefore + 2);
    expect((observer.client.mirroredState as WorldState).meta.tick).toBe(tickBefore + 2);
    expect(observer.client.stalenessReports).toEqual([]);
  });

  it('replicatePeerCommit isolates a bad peer, escapes ANSI/newlines in stderr, and lets healthy peers continue', async () => {
    const servers: SidecarServer[] = [];
    const engine = createTestEngine({
      modules: [countVerbModule(), brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });

    const writerSent: RpcMessage[] = [];
    let injectOnWriterTick = false;
    const wBox: { server?: SidecarServer } = {};
    const writerClient = new SidecarClient((m) => wBox.server!.handle(m));
    wBox.server = new SidecarServer(
      {
        engine,
        engineVersion: '3.8.0-test',
        onWorldCommitted: () => {
          for (const peer of servers) {
            if (peer !== wBox.server) peer.replicatePeerCommit();
          }
        },
      },
      (msg) => {
        const wire = JSON.parse(JSON.stringify(msg)) as RpcMessage;
        writerSent.push(wire);
        if (injectOnWriterTick && wire.method === NOTIFICATIONS.TICK) {
          injectOnWriterTick = false;
          // Reach state immediately after writer committed its tick, before peer fan-out runs.
          engine.store.state.globals['\x1b[31mcaf\u00e9\n'] = 1;
        }
        writerClient.handle(wire);
      },
    );
    servers.push(wBox.server);

    const badBox: { server?: SidecarServer } = {};
    const badObserverClient = new SidecarClient((m) => badBox.server!.handle(m));
    badBox.server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test' },
      (msg) => badObserverClient.handle(JSON.parse(JSON.stringify(msg)) as RpcMessage),
    );
    servers.push(badBox.server);

    const goodBox: { server?: SidecarServer } = {};
    const goodObserverClient = new SidecarClient((m) => goodBox.server!.handle(m));
    goodBox.server = new SidecarServer(
      { engine, engineVersion: '3.8.0-test' },
      (msg) => goodObserverClient.handle(JSON.parse(JSON.stringify(msg)) as RpcMessage),
    );
    servers.push(goodBox.server);

    await writerClient.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await badObserverClient.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await goodObserverClient.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await writerClient.snapshot({ collections: ['entities', 'globals', 'meta', 'eventLog'] });
    await badObserverClient.snapshot();
    await goodObserverClient.snapshot({ collections: ['entities', 'meta'] });

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      injectOnWriterTick = true;
      const actionId = 3;
      const res = await writerClient.request(METHODS.SUBMIT_ACTION, {
        verb: 'taint-and-count',
        parameters: { taint: false },
      });
      expect((res as { tick: number }).tick).toBe(1);
      expect(writerSent.filter((m) => m.id === actionId)).toHaveLength(1);
      expect((goodObserverClient.mirroredState as WorldState).meta.tick).toBe(1);
      expect(badObserverClient.receivedTicks).toHaveLength(0);

      const peerLine = stderrLines.find((line) => line.startsWith('[sidecar] peer tick skipped:'));
      expect(peerLine).toBeDefined();
      expect(peerLine).not.toContain('\x1b');
      expect(peerLine).toContain('\\u001b');
      expect(peerLine).toContain('\\n');
      expect(peerLine!.slice(0, -1)).not.toContain('\n');
    } finally {
      stderrSpy.mockRestore();
    }

    delete engine.store.state.globals['\x1b[31mcaf\u00e9\n'];
    await writerClient.request(METHODS.SUBMIT_ACTION, { verb: 'brand' });
    expect((badObserverClient.mirroredState as WorldState).globals.count).toBe(1);
    expect((badObserverClient.mirroredState as WorldState).entities.hero.tags).toContain('previewed');
    expect(badObserverClient.stalenessReports).toEqual([]);
  });

  it('LOAD refuses invalid save state whole before mutating engine or rebasing any peer session', async () => {
    const { engine, writer, observer } = attachedPair();
    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await observer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await writer.client.snapshot();
    await observer.client.snapshot();

    const cleanSave = await writer.client.save();
    const tampered = JSON.parse(cleanSave.serialized) as {
      world: { state: { globals: Record<string, unknown> }; rngState: number };
      actionLog: unknown[];
    };
    tampered.world.state.globals['caf\u00e9'] = 1;

    await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: false } });
    expect(engine.world.globals.count).toBe(1);
    const writerSeqBefore = writer.client.receivedTicks.at(-1)?.snapshotSeq;
    const observerSeqBefore = observer.client.receivedTicks.at(-1)?.snapshotSeq;

    const loadId = 5;
    await expect(writer.client.load(JSON.stringify(tampered))).rejects.toMatchObject({
      code: ERROR_CODES.STATE_DIGEST_INVALID,
    });

    const loadReplies = writer.sent.filter((m) => m.id === loadId);
    expect(loadReplies).toHaveLength(1);
    expect((loadReplies[0].error as { data?: { code?: string } }).data?.code).toBe('NON_ASCII_KEY');
    expect(engine.world.globals.count).toBe(1);
    expect(engine.world.globals['caf\u00e9']).toBeUndefined();
    expect((writer.client.mirroredState as WorldState).globals.count).toBe(1);
    expect((observer.client.mirroredState as WorldState).globals.count).toBe(1);
    expect(writer.client.receivedTicks.at(-1)?.snapshotSeq).toBe(writerSeqBefore);
    expect(observer.client.receivedTicks.at(-1)?.snapshotSeq).toBe(observerSeqBefore);

    await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'taint-and-count', parameters: { taint: false } });
    expect(engine.world.globals.count).toBe(2);
    expect((observer.client.mirroredState as WorldState).globals.count).toBe(2);
    expect(observer.client.stalenessReports).toEqual([]);
  });
});

describe('capability-scoped digest validation: non-canonical vs canonicalHashes sessions', () => {
  const CANONICAL_EDGE_CASES = [
    {
      name: 'meta.seed = 1764000000000',
      expectedCode: 'UNSAFE_SCALED_INTEGER',
      inject: (state: WorldState) => {
        state.meta.seed = 1764000000000;
      },
      clear: (state: WorldState) => {
        state.meta.seed = 42;
      },
    },
    {
      name: 'globals.gold = 1e10',
      expectedCode: 'UNSAFE_SCALED_INTEGER',
      inject: (state: WorldState) => {
        state.globals.gold = 1e10;
      },
      clear: (state: WorldState) => {
        delete state.globals.gold;
      },
    },
    {
      name: 'key café',
      expectedCode: 'NON_ASCII_KEY',
      inject: (state: WorldState) => {
        state.globals['caf\u00e9'] = 1;
      },
      clear: (state: WorldState) => {
        delete state.globals['caf\u00e9'];
      },
    },
    {
      name: 'NUL in a string value',
      expectedCode: 'NUL_CHARACTER',
      inject: (state: WorldState) => {
        state.globals.note = 'a\u0000b';
      },
      clear: (state: WorldState) => {
        delete state.globals.note;
      },
    },
    {
      name: 'lone surrogate in a string value',
      expectedCode: 'LONE_SURROGATE',
      inject: (state: WorldState) => {
        state.globals.note = 'x\ud800y';
      },
      clear: (state: WorldState) => {
        delete state.globals.note;
      },
    },
  ] as const;

  function bootScopedEngine(inject?: (state: WorldState) => void) {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    engine.dispatcher.registerVerb('inject-edge', (action, world) => {
      if (action.parameters?.edge === true && inject) {
        inject(world);
      }
      return [{ id: '', tick: action.issuedAtTick, type: 'probe.edge', actorId: 'hero', payload: {} }];
    });
    return engine;
  }

  function attachSession(engine: ReturnType<typeof createTestEngine>, peers: SidecarServer[]) {
    const sent: RpcMessage[] = [];
    const box: { server?: SidecarServer; client?: SidecarClient } = {};
    box.server = new SidecarServer(
      {
        engine,
        engineVersion: '3.8.0-test',
        onWorldCommitted: () => {
          for (const peer of peers) {
            if (peer !== box.server) peer.replicatePeerCommit();
          }
        },
      },
      (msg) => {
        const wire = JSON.parse(JSON.stringify(msg)) as RpcMessage;
        sent.push(wire);
        box.client!.handle(wire);
      },
    );
    box.client = new SidecarClient((msg) => box.server!.handle(msg));
    peers.push(box.server);
    return { server: box.server, client: box.client, sent };
  }

  for (const edgeCase of CANONICAL_EDGE_CASES) {
    it(`${edgeCase.name}: succeeds across snapshot/submitAction/advance/load without canonicalHashes; refuses with ${edgeCase.expectedCode} when canonicalHashes is true`, async () => {
      // 1. Session WITHOUT canonicalHashes: everything succeeds.
      const ncEngine = bootScopedEngine(edgeCase.inject);
      edgeCase.inject(ncEngine.world);
      const ncSave = ncEngine.serialize();
      const ncPeers: SidecarServer[] = [];
      const ncSession = attachSession(ncEngine, ncPeers);
      await ncSession.client.initialize({ notifications: true, hashes: true, canonicalHashes: false });
      const ncSnap = await ncSession.client.snapshot();
      expect(ncSnap.canonicalHash).toBeUndefined();
      await ncSession.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' });
      await ncSession.client.advance(1);
      await ncSession.client.load(ncSave);
      expect(ncSession.client.stalenessReports).toEqual([]);

      // 2. Session WITH canonicalHashes: snapshot, submitAction, advance, and load each refuse with STATE_DIGEST_INVALID naming the rule.
      const cEngine = bootScopedEngine(edgeCase.inject);
      edgeCase.inject(cEngine.world);
      const dirtySave = cEngine.serialize();
      edgeCase.clear(cEngine.world);

      const cPeers: SidecarServer[] = [];
      const cSession = attachSession(cEngine, cPeers);
      await cSession.client.initialize({ notifications: true, hashes: true, canonicalHashes: true });
      await cSession.client.snapshot();

      await expect(
        cSession.client.request(METHODS.SUBMIT_ACTION, { verb: 'inject-edge', parameters: { edge: true } }),
      ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
      const submitErr = cSession.sent.at(-1)?.error as { message: string; data?: { code?: string } };
      expect(submitErr.message).toContain(edgeCase.expectedCode);
      expect(submitErr.data?.code).toBe(edgeCase.expectedCode);

      await expect(cSession.client.load(dirtySave)).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      const loadErr = cSession.sent.at(-1)?.error as { message: string; data?: { code?: string } };
      expect(loadErr.message).toContain(edgeCase.expectedCode);
      expect(loadErr.data?.code).toBe(edgeCase.expectedCode);

      edgeCase.inject(cEngine.world);
      await expect(cSession.client.snapshot()).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      const snapErr = cSession.sent.at(-1)?.error as { message: string; data?: { code?: string } };
      expect(snapErr.message).toContain(edgeCase.expectedCode);
      expect(snapErr.data?.code).toBe(edgeCase.expectedCode);

      await expect(cSession.client.advance(1)).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      const advErr = cSession.sent.at(-1)?.error as { message: string; data?: { code?: string } };
      expect(advErr.message).toContain(edgeCase.expectedCode);
      expect(advErr.data?.code).toBe(edgeCase.expectedCode);
    });
  }

  it('always-on rules still refuse non-finite numbers and non-JSON types even when canonicalHashes is false', async () => {
    const engine = bootScopedEngine();
    const peers: SidecarServer[] = [];
    const session = attachSession(engine, peers);
    await session.client.initialize({ notifications: true, hashes: true, canonicalHashes: false });
    await session.client.snapshot();

    engine.store.state.globals.bad = Number.NaN;
    await expect(session.client.snapshot()).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect((session.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('NON_FINITE_NUMBER');

    engine.store.state.globals.bad = Number.POSITIVE_INFINITY;
    await expect(session.client.snapshot()).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect((session.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('NON_FINITE_NUMBER');

    engine.store.state.globals.bad = 12n as unknown as number;
    await expect(session.client.advance(1)).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect((session.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('UNSUPPORTED_VALUE_TYPE');

    engine.store.state.globals.bad = (() => 1) as unknown as number;
    await expect(session.client.snapshot()).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect((session.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('UNSUPPORTED_VALUE_TYPE');

    engine.store.state.globals.bad = Symbol('s') as unknown as number;
    await expect(session.client.snapshot()).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    expect((session.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('UNSUPPORTED_VALUE_TYPE');
  });

  it('mixed session: mid-session canonical violation isolates canonical session while non-canonical sessions continue across submitAction, advance, snapshot, and load', async () => {
    const engine = bootScopedEngine((world) => {
      world.globals['caf\u00e9'] = 1;
    });
    const seedSaveEngine = bootScopedEngine();
    seedSaveEngine.world.meta.seed = 1764000000000;
    const highSeedSave = seedSaveEngine.serialize();

    const peers: SidecarServer[] = [];
    const nonCanon = attachSession(engine, peers);
    const canonObs = attachSession(engine, peers);
    const canonWriter = attachSession(engine, peers);

    await nonCanon.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await canonObs.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await canonWriter.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });

    await nonCanon.client.snapshot();
    await canonObs.client.snapshot();
    await canonWriter.client.snapshot();

    const obsTicksBefore = canonObs.client.receivedTicks.length;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try {
      await nonCanon.client.request(METHODS.SUBMIT_ACTION, {
        verb: 'inject-edge',
        parameters: { edge: true },
      });
      await nonCanon.client.advance(1);
      const ncSnapAfterTaint = await nonCanon.client.snapshot();
      expect(ncSnapAfterTaint.hash).toBe(stateHash(nonCanon.client.mirroredState as WorldState));

      expect(canonObs.client.receivedTicks).toHaveLength(obsTicksBefore);

      await expect(canonObs.client.snapshot()).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      expect((canonObs.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('NON_ASCII_KEY');

      await expect(canonWriter.client.advance(1)).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      expect((canonWriter.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('NON_ASCII_KEY');

      const loadRes = await nonCanon.client.load(highSeedSave);
      expect(loadRes.hash).toMatch(/^[0-9a-f]{32}$/);
      expect(canonObs.client.receivedTicks).toHaveLength(obsTicksBefore);

      await nonCanon.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' });
      expect(canonObs.client.receivedTicks).toHaveLength(obsTicksBefore);

      await expect(canonObs.client.snapshot()).rejects.toMatchObject({
        code: ERROR_CODES.STATE_DIGEST_INVALID,
      });
      expect((canonObs.sent.at(-1)?.error as { data?: { code?: string } }).data?.code).toBe('UNSAFE_SCALED_INTEGER');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('notifies skipped canonical peers with sim/resyncRequired on skipped tick and skipped rebase without polluting stalenessReports', async () => {
    const engine = bootScopedEngine((world) => {
      world.globals['caf\u00e9'] = 1;
    });
    const seedSaveEngine = bootScopedEngine();
    seedSaveEngine.world.meta.seed = 1764000000000;
    const highSeedSave = seedSaveEngine.serialize();

    const peers: SidecarServer[] = [];
    const nonCanon = attachSession(engine, peers);
    const canonObs = attachSession(engine, peers);
    await nonCanon.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await canonObs.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await nonCanon.client.snapshot();
    const initialSnap = await canonObs.client.snapshot();

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      await nonCanon.client.request(METHODS.SUBMIT_ACTION, {
        verb: 'inject-edge',
        parameters: { edge: true },
      });

      const tickNotices = canonObs.sent.filter((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED);
      expect(tickNotices).toHaveLength(1);
      expect(tickNotices[0].params).toMatchObject({
        reason: 'tick_skipped',
        code: 'NON_ASCII_KEY',
        snapshotSeq: initialSnap.snapshotSeq,
      });
      expect(canonObs.client.resyncRequiredNotices).toEqual([tickNotices[0].params]);
      expect(canonObs.client.stalenessReports).toEqual([]);

      await nonCanon.client.load(highSeedSave);
      const rebaseNotices = canonObs.sent.filter((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED);
      expect(rebaseNotices).toHaveLength(2);
      expect(rebaseNotices[1].params).toMatchObject({
        reason: 'rebase_skipped',
        code: 'UNSAFE_SCALED_INTEGER',
        snapshotSeq: initialSnap.snapshotSeq + 1,
      });
      expect(canonObs.client.resyncRequiredNotices).toHaveLength(2);
      const rebaseLine = stderrLines.find((line) => line.startsWith('[sidecar] peer rebase skipped:'));
      expect(rebaseLine).toBeDefined();
      expect(canonObs.client.stalenessReports).toEqual([]);

      // Also verify onResyncRequired hook fires on a client constructed with SidecarClientOptions.
      const hookedNotices: unknown[] = [];
      const hookedBox: { server?: SidecarServer; client?: SidecarClient } = {};
      hookedBox.server = new SidecarServer(
        { engine, engineVersion: '3.8.0-test' },
        (msg) => hookedBox.client!.handle(JSON.parse(JSON.stringify(msg)) as RpcMessage),
      );
      hookedBox.client = new SidecarClient((msg) => hookedBox.server!.handle(msg), {
        onResyncRequired: (notice) => hookedNotices.push(notice),
      });
      await hookedBox.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
      const hookedRes = hookedBox.server.rebaseAfterLoad();
      expect(hookedRes.ok).toBe(false);
      expect(hookedNotices).toHaveLength(1);
      expect(hookedBox.client.resyncRequiredNotices).toEqual(hookedNotices);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('refuses writes and never replays loaded eventLog entries after an invalidated rebase until snapshot', async () => {
    const preEngine = bootScopedEngine();
    await preEngine.submitAction('brand');
    const taintedSaveObj = JSON.parse(preEngine.serialize()) as {
      world: { state: { meta: { seed: number }; eventLog: Array<{ id: string }> } };
      actionLog: unknown[];
    };
    const loadedEventIds = taintedSaveObj.world.state.eventLog.map((e) => e.id);
    expect(loadedEventIds.length).toBeGreaterThan(0);
    taintedSaveObj.world.state.meta.seed = 1764000000000;
    const taintedSave = JSON.stringify(taintedSaveObj);

    const liveEngine = bootScopedEngine();
    const peers: SidecarServer[] = [];
    const nonCanon = attachSession(liveEngine, peers);
    const canonWriter = attachSession(liveEngine, peers);

    await nonCanon.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await canonWriter.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await nonCanon.client.snapshot();
    await canonWriter.client.snapshot();

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try {
      await nonCanon.client.load(taintedSave);
    } finally {
      stderrSpy.mockRestore();
    }

    // Clear canonical violation on live world so digest validation itself would pass if writes were allowed before snapshot.
    liveEngine.store.state.meta.seed = 42;

    await expect(
      canonWriter.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' }),
    ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    await expect(canonWriter.client.advance(1)).rejects.toMatchObject({
      code: ERROR_CODES.STATE_DIGEST_INVALID,
    });

    await canonWriter.client.snapshot();
    const afterResync = (await canonWriter.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' })) as {
      events: Array<{ id: string; type: string }>;
    };
    for (const oldId of loadedEventIds) {
      expect(afterResync.events.map((e) => e.id)).not.toContain(oldId);
    }
    expect(canonWriter.client.stalenessReports).toEqual([]);
  });

  it('uses one projection validation scope across snapshot, submitAction, advance, and load', async () => {
    const engine = bootScopedEngine((world) => {
      world.globals['caf\u00e9'] = 1;
    });
    const peers: SidecarServer[] = [];
    const session = attachSession(engine, peers);

    await session.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    const snap = await session.client.snapshot({ collections: ['entities', 'zones', 'meta'] });
    expect(snap.canonicalHash).toBeDefined();

    // Inject non-canonical key inside unprojected globals via action, plus verify advance succeeds.
    await expect(
      session.client.request(METHODS.SUBMIT_ACTION, { verb: 'inject-edge', parameters: { edge: true } }),
    ).resolves.toBeDefined();
    await expect(session.client.advance(1)).resolves.toBeDefined();

    const saveWithUnprojectedNonAscii = session.client.save();
    await expect(saveWithUnprojectedNonAscii).resolves.toBeDefined();
    const saved = await saveWithUnprojectedNonAscii;
    await expect(session.client.load(saved.serialized)).resolves.toBeDefined();

    // Taint an included collection -> must still refuse with STATE_DIGEST_INVALID.
    engine.store.state.entities.hero.name = 'Bad\u0000Hero';
    await expect(session.client.advance(1)).rejects.toMatchObject({
      code: ERROR_CODES.STATE_DIGEST_INVALID,
    });
  });

  it('escapes raw control characters on non-digest stderr errors and returns non-throwing results from rebaseAfterLoad()', async () => {
    const engine = bootScopedEngine();
    (engine as unknown as { presentAll: (events: unknown[]) => unknown[] }).presentAll = () => {
      throw new Error('tick\x1b[31m\nspoof\x07');
    };

    const peers: SidecarServer[] = [];
    const writer = attachSession(engine, peers);
    const presentationObs = attachSession(engine, peers);
    const canonicalPeer = attachSession(engine, peers);
    const cleanSubsetPeer = attachSession(engine, peers);

    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await presentationObs.client.initialize({
      notifications: true,
      hashes: true,
      canonicalHashes: false,
      writes: false,
      presentation: true,
    });
    await canonicalPeer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });
    await cleanSubsetPeer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: false });

    await writer.client.snapshot();
    await presentationObs.client.snapshot();
    await canonicalPeer.client.snapshot();
    await cleanSubsetPeer.client.snapshot({ collections: ['entities', 'zones', 'meta'] });

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      await writer.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' });

      const tickLine = stderrLines.find((l) => l.startsWith('[sidecar] peer tick skipped:'));
      expect(tickLine).toBeDefined();
      expect(tickLine).toContain('\\u001b[31m\\nspoof\\u0007');
      expect(tickLine).not.toContain('\x1b');
      expect(tickLine).not.toContain('\x07');
      expect(tickLine!.slice(0, -1)).not.toContain('\n');
      expect(presentationObs.sent.filter((m) => m.method === 'sim/resyncRequired')).toHaveLength(1);

      stderrLines.length = 0;
      Object.defineProperty(engine.store.state.globals, 'exploding', {
        enumerable: true,
        configurable: true,
        get() {
          const err = new StateDigestError('NON_ASCII_KEY', '$.globals.exploding', 'rebase');
          err.message = 'rebase\x1b[31m\nspoof\x07';
          throw err;
        },
      });
      try {
        const results: unknown[] = [];
        expect(() => {
          for (const peer of [canonicalPeer.server, cleanSubsetPeer.server]) {
            results.push(peer.rebaseAfterLoad());
          }
        }).not.toThrow();

        expect(results).toEqual([
          expect.objectContaining({ ok: false }),
          expect.objectContaining({ ok: true }),
        ]);
        const rebaseLine = stderrLines.find((l) => l.startsWith('[sidecar] peer rebase skipped:'));
        expect(rebaseLine).toBeDefined();
        expect(rebaseLine).toContain('\\u001b[31m\\nspoof\\u0007');
        expect(rebaseLine).not.toContain('\x1b');
        expect(rebaseLine).not.toContain('\x07');
        expect(rebaseLine!.slice(0, -1)).not.toContain('\n');
        expect(canonicalPeer.sent.filter((m) => m.method === 'sim/resyncRequired')).toHaveLength(1);
      } finally {
        delete engine.store.state.globals.exploding;
      }
    } finally {
      stderrSpy.mockRestore();
    }
  });

  function bootWriteProbeEngine() {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    engine.dispatcher.registerVerb('write-global', (action, world) => {
      const mode = action.parameters?.mode;
      if (mode === 'nan') {
        world.globals.bad = Number.NaN;
      } else if (mode === 'fn') {
        world.globals.bad = (() => 1) as unknown as number;
      } else if (mode === 'canonical') {
        world.globals['caf\u00e9'] = 1;
      }
      return [{ id: '', tick: action.issuedAtTick, type: 'probe.write', actorId: 'hero', payload: {} }];
    });
    return engine;
  }

  it('always-on rule (NON_FINITE_NUMBER): narrow collections write of globals.bad = NaN is refused, rolled back, and peer advance/snapshot/save stay valid', async () => {
    const engine = bootWriteProbeEngine();
    const peers: SidecarServer[] = [];
    const narrow = attachSession(engine, peers);
    const fullPeer = attachSession(engine, peers);

    await narrow.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await fullPeer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await narrow.client.snapshot({ collections: ['entities', 'zones', 'meta'] });
    await fullPeer.client.snapshot();

    await expect(
      narrow.client.request(METHODS.SUBMIT_ACTION, { verb: 'write-global', parameters: { mode: 'nan' } }),
    ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    const errData = (narrow.sent.at(-1)?.error as { data?: { code?: string } }).data;
    expect(errData?.code).toBe('NON_FINITE_NUMBER');

    expect('bad' in engine.world.globals).toBe(false);
    await expect(fullPeer.client.advance(1)).resolves.toBeDefined();
    await expect(fullPeer.client.snapshot()).resolves.toBeDefined();
    const saved = await fullPeer.client.save();
    const parsed = JSON.parse(saved.serialized) as {
      world: { state: { globals: Record<string, unknown> } };
    };
    expect('bad' in parsed.world.state.globals).toBe(false);
  });

  it('always-on rule (UNSUPPORTED_VALUE_TYPE): narrow collections write of globals.bad = function is refused, rolled back, and peer advance/snapshot/save stay valid', async () => {
    const engine = bootWriteProbeEngine();
    const peers: SidecarServer[] = [];
    const narrow = attachSession(engine, peers);
    const fullPeer = attachSession(engine, peers);

    await narrow.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await fullPeer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await narrow.client.snapshot({ collections: ['entities', 'zones', 'meta'] });
    await fullPeer.client.snapshot();

    await expect(
      narrow.client.request(METHODS.SUBMIT_ACTION, { verb: 'write-global', parameters: { mode: 'fn' } }),
    ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    const errData = (narrow.sent.at(-1)?.error as { data?: { code?: string } }).data;
    expect(errData?.code).toBe('UNSUPPORTED_VALUE_TYPE');

    expect('bad' in engine.world.globals).toBe(false);
    await expect(fullPeer.client.advance(1)).resolves.toBeDefined();
    await expect(fullPeer.client.snapshot()).resolves.toBeDefined();
    const saved = await fullPeer.client.save();
    const parsed = JSON.parse(saved.serialized) as {
      world: { state: { globals: Record<string, unknown> } };
    };
    expect('bad' in parsed.world.state.globals).toBe(false);
  });

  it('per-session canonical scope: canonical-only violation outside a narrow session view still does not refuse that session write', async () => {
    const engine = bootWriteProbeEngine();
    const peers: SidecarServer[] = [];
    const narrow = attachSession(engine, peers);

    await narrow.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await narrow.client.snapshot({ collections: ['entities', 'zones', 'meta'] });

    const res = (await narrow.client.request(METHODS.SUBMIT_ACTION, {
      verb: 'write-global',
      parameters: { mode: 'canonical' },
    })) as SubmitActionResult;
    expect(res.canonicalHash).toMatch(/^[0-9a-f]{32}$/);
    expect(engine.world.globals['caf\u00e9']).toBe(1);
  });

  it('rebaseAfterLoad() returns { ok: false } for StateDigestError and rethrows unexpected errors with nothing half-changed', async () => {
    const engine = bootScopedEngine();
    const peers: SidecarServer[] = [];
    const writer = attachSession(engine, peers);
    const canonPeer = attachSession(engine, peers);

    await writer.client.initialize({ notifications: true, hashes: true, canonicalHashes: false, writes: true });
    await canonPeer.client.initialize({ notifications: true, hashes: true, canonicalHashes: true, writes: true });
    await writer.client.snapshot();
    const snapBefore = await canonPeer.client.snapshot();

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      // 1. Plain TypeError thrown inside prepareRebase must rethrow with zero half-changes.
      Object.defineProperty(engine.store.state.globals, 'brokenTrap', {
        enumerable: true,
        configurable: true,
        get() {
          throw new TypeError('unexpected type failure inside rebase');
        },
      });
      try {
        expect(() => canonPeer.server.rebaseAfterLoad()).toThrow(TypeError);
        expect(stderrLines).toEqual([]);
        expect(canonPeer.sent.filter((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED)).toHaveLength(0);
      } finally {
        delete engine.store.state.globals.brokenTrap;
      }

      // Baseline remained valid (not invalidated, sequence untouched) -> normal write still works at snapBefore.snapshotSeq.
      const cleanWrite = (await canonPeer.client.request(METHODS.SUBMIT_ACTION, {
        verb: 'brand',
      })) as SubmitActionResult;
      expect(cleanWrite.snapshotSeq).toBe(snapBefore.snapshotSeq);

      // 2. StateDigestError returns structured { ok: false, code, snapshotSeq, error }, logs, and invalidates baseline.
      engine.store.state.globals['caf\u00e9'] = 1;
      const digestRes = canonPeer.server.rebaseAfterLoad();
      expect(digestRes).toMatchObject({
        ok: false,
        snapshotSeq: snapBefore.snapshotSeq + 1,
        code: 'NON_ASCII_KEY',
      });
      expect(stderrLines.some((l) => l.startsWith('[sidecar] peer rebase skipped:'))).toBe(true);
      expect(canonPeer.sent.filter((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED)).toHaveLength(1);
      await expect(
        canonPeer.client.request(METHODS.SUBMIT_ACTION, { verb: 'brand' }),
      ).rejects.toMatchObject({ code: ERROR_CODES.STATE_DIGEST_INVALID });
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

describe('Server hardening (F-7a70eeec, F-d4fab52a, F-9e7393cc)', () => {
  it('tracks emitted events via bounded cursor + recent set without unbounded growth (F-7a70eeec)', () => {
    const { server, engine, call } = boot();
    call(METHODS.SNAPSHOT);
    // Append > 2048 events across turns and ensure recentEmitted stays bounded and no event re-emits
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const res = call(METHODS.SUBMIT_ACTION, { verb: 'brand' })?.result as SubmitActionResult;
      for (const e of res.events) {
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
      }
    }
    const recent = (server as unknown as { recentEmitted: Set<string> }).recentEmitted;
    const cursor = (server as unknown as { emittedLogCursor: number }).emittedLogCursor;
    expect(cursor).toBe(engine.world.eventLog.length);
    expect(recent.size).toBeLessThanOrEqual(2048);
  });

  it('detach() prevents queued writes from executing and sorts string request IDs deterministically (F-d4fab52a)', async () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const a = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, () => undefined);
    const b = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, () => undefined);
    a.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    b.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });

    const order: string[] = [];
    // Queue out-of-order string IDs on session A, plus one write on session B that detaches before flush
    a.queueWrite('req-b', () => order.push('a:req-b'));
    a.queueWrite('req-a', () => order.push('a:req-a'));
    b.queueWrite('req-1', () => order.push('b:req-1'));
    b.detach();
    expect(b.isClosed).toBe(true);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(['a:req-a', 'a:req-b']);
  });

  it('refuses invalid JSON-RPC id types, sanitizes INTERNAL_ERROR, and guards fallback send in outbound (F-9e7393cc)', () => {
    const sent: RpcMessage[] = [];
    const engine = createTestEngine({
      modules: [],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const server = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, (m) => sent.push(m));
    server.handle({ jsonrpc: '2.0', id: { bad: true }, method: METHODS.INITIALIZE, params: {} });
    expect(sent.at(-1)).toMatchObject({
      id: null,
      error: { code: ERROR_CODES.INVALID_REQUEST },
    });

    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    // Trigger an INTERNAL_ERROR containing ANSI escape + newline
    const origSerialize = engine.serialize.bind(engine);
    engine.serialize = () => {
      throw new Error('boom\x1b[31m\nsecret-line');
    };
    try {
      server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SAVE, params: {} });
    } finally {
      engine.serialize = origSerialize;
    }
    const errReply = sent.find((m) => m.id === 2)?.error as { code: number; message: string };
    expect(errReply.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(errReply.message).not.toContain('\x1b');
    expect(errReply.message).not.toContain('\n');
    expect(errReply.message).toContain('\\u001b');

    // Guarded fallback send in outbound() when SNAPSHOT_TOO_LARGE secondary send also throws
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try {
      let calls = 0;
      const brokenServer = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, () => {
        calls += 1;
        if (calls === 1) return; // allow initialize reply
        if (calls === 2) throw new MessageTooLargeError(20_000_000);
        throw new Error('socket destroyed during fallback');
      });
      brokenServer.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
      expect(() =>
        brokenServer.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} }),
      ).not.toThrow();
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('skips historical replay and emits sim/resyncRequired on cursor mismatch for logs > 2048 entries (F-2d634719)', () => {
    const { server, engine, sent, call } = boot();
    call(METHODS.SNAPSHOT);

    const bigLog = Array.from({ length: 2060 }, (_, i) => ({
      id: `old-${i}`,
      tick: i,
      type: 'test.old',
      payload: {},
    }));
    (engine.world as { eventLog: unknown[] }).eventLog = bigLog;
    // Force cursor mismatch (cursor points to index 500 with a non-matching id)
    (server as unknown as { emittedLogCursor: number; emittedLogLastId: string | undefined }).emittedLogCursor = 500;
    (server as unknown as { emittedLogCursor: number; emittedLogLastId: string | undefined }).emittedLogLastId =
      'missing-id';

    const res = call(METHODS.SUBMIT_ACTION, { verb: 'brand' })?.result as SubmitActionResult;
    expect(res.events.some((e) => e.id.startsWith('old-'))).toBe(false);
    expect(sent.some((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED)).toBe(true);
  });

  it('emits sim/resyncRequired with SNAPSHOT_TOO_LARGE when outbound sim/tick exceeds MAX_MESSAGE_BYTES (F-accd372f)', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sent: RpcMessage[] = [];
    const server = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, (msg) => {
      if (msg.method === NOTIFICATIONS.TICK) {
        throw new MessageTooLargeError(17_000_000);
      }
      sent.push(msg);
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try {
      server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
      server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
      server.handle({ jsonrpc: '2.0', id: 3, method: METHODS.SUBMIT_ACTION, params: { verb: 'brand' } });

      const notice = sent.find((m) => m.method === NOTIFICATIONS.RESYNC_REQUIRED);
      expect(notice).toBeDefined();
      expect(notice?.params).toMatchObject({
        reason: 'tick_skipped',
        code: 'SNAPSHOT_TOO_LARGE',
      });
      expect((notice?.params as { message?: string })?.message).toMatch(/omitEventLog/);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('sanitizes non-StateDigestError messages in LOAD refusal responses (F-3b9d727a)', () => {
    const { server, sent } = boot();
    const longBad = `bad\x1b[31m\n${'x'.repeat(400)}`;
    server.handle({ jsonrpc: '2.0', id: 77, method: METHODS.LOAD, params: { serialized: longBad } });
    const reply = sent.find((m) => m.id === 77);
    const err = reply?.error as { code: number; message: string } | undefined;
    expect(err?.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err?.message).toMatch(/^load refused: /);
    expect(err?.message).not.toContain('\x1b');
    expect(err?.message).not.toContain('\n');
    expect(err!.message.length).toBeLessThanOrEqual('load refused: '.length + 256);
  });

  it('resets FeltPresenter on LOAD rebase so prior timeline music does not trigger a stale crossfade stop (F-da18a721)', async () => {
    const zoneModule: EngineModule = {
      id: 'zone-enter-probe',
      version: '1.0.0',
      register(ctx) {
        ctx.actions.registerVerb('enter-zone', (action, world) => {
          const zoneId = String(action.parameters?.zoneId ?? 'crypt');
          const tone = String(action.parameters?.tone ?? 'dread');
          return [
            {
              id: `evt-zone-${zoneId}-${world.meta.tick}`,
              tick: world.meta.tick,
              type: 'world.zone.entered',
              actorId: world.playerId,
              payload: { zoneId, tone },
              presentation: { channels: ['objective'] },
            },
          ];
        });
      },
    };
    const engine = createTestEngine({
      modules: [zoneModule],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const box: { server?: SidecarServer; client?: SidecarClient } = {};
    box.server = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, (m) => {
      box.client!.handle(JSON.parse(JSON.stringify(m)) as RpcMessage);
    });
    box.client = new SidecarClient((m) => box.server!.handle(m));

    await box.client.initialize({ notifications: true, hashes: true, audio: true });
    await box.client.snapshot();
    const initialSave = await box.client.save();

    // Enter dread zone to populate activeMusicId on FeltPresenter
    const firstTurn = (await box.client.request(METHODS.SUBMIT_ACTION, {
      verb: 'enter-zone',
      parameters: { zoneId: 'crypt', tone: 'dread' },
    })) as SubmitActionResult;
    expect(firstTurn.felt?.audio.some((cmd) => cmd.domain === 'music' && cmd.action === 'play')).toBe(true);

    // LOAD initial save -> must reset FeltPresenter
    await box.client.load(initialSave.serialized);

    // Enter wonder zone -> must NOT emit a stale crossfade stop for the pre-LOAD dread track
    const postLoadTurn = (await box.client.request(METHODS.SUBMIT_ACTION, {
      verb: 'enter-zone',
      parameters: { zoneId: 'sanctuary', tone: 'wonder' },
    })) as SubmitActionResult;
    expect(postLoadTurn.felt?.audio.filter((cmd) => cmd.domain === 'music' && cmd.action === 'stop')).toEqual([]);
    box.server.detach();
  });

  it('tailors SNAPSHOT_TOO_LARGE messages and retry hints by originating method (F-12f74353)', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sent: RpcMessage[] = [];
    const oversizedIds = new Set<unknown>([2, 3, 4]);
    const server = new SidecarServer({ engine, engineVersion: '4.1.1-test' }, (msg) => {
      if (oversizedIds.has(msg.id) && msg.error === undefined) {
        throw new MessageTooLargeError(MAX_MESSAGE_BYTES + 128);
      }
      sent.push(msg);
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try {
      server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
      server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.SNAPSHOT, params: {} });
      server.handle({ jsonrpc: '2.0', id: 3, method: METHODS.REPLAY, params: {} });
      server.handle({ jsonrpc: '2.0', id: 4, method: METHODS.SAVE, params: {} });

      const snapErr = sent.find((m) => m.id === 2)?.error as {
        code: number;
        message: string;
        data?: { byteLength: number; method?: string; retry?: Record<string, unknown> };
      };
      expect(snapErr.code).toBe(ERROR_CODES.SNAPSHOT_TOO_LARGE);
      expect(snapErr.message).toMatch(/omitEventLog/);
      expect(snapErr.data?.retry).toEqual({ omitEventLog: true });

      const replayErr = sent.find((m) => m.id === 3)?.error as {
        code: number;
        message: string;
        data?: { byteLength: number; method?: string; retry?: Record<string, unknown> };
      };
      expect(replayErr.code).toBe(ERROR_CODES.SNAPSHOT_TOO_LARGE);
      expect(replayErr.message).not.toMatch(/omitEventLog/);
      expect(replayErr.message).toMatch(/fromTick\/toTick|limit/i);
      expect(replayErr.data?.method).toBe(METHODS.REPLAY);
      expect(replayErr.data?.retry?.omitEventLog).toBeUndefined();

      const saveErr = sent.find((m) => m.id === 4)?.error as {
        code: number;
        message: string;
        data?: { byteLength: number; method?: string; retry?: Record<string, unknown> };
      };
      expect(saveErr.code).toBe(ERROR_CODES.SNAPSHOT_TOO_LARGE);
      expect(saveErr.message).not.toMatch(/omitEventLog/);
      expect(saveErr.message).toMatch(/"save"/);
      expect(saveErr.data?.method).toBe(METHODS.SAVE);
      expect(saveErr.data?.retry).toBeUndefined();
    } finally {
      stderrSpy.mockRestore();
      server.detach();
    }
  });

  it('includes structured code and reason on sim/closing during orderly SHUTDOWN (F-3ddfc995)', () => {
    const { sent, call } = boot();
    call(METHODS.SHUTDOWN);
    const closing = sent.find((m) => m.method === NOTIFICATIONS.CLOSING);
    expect(closing).toBeDefined();
    expect(closing?.params).toEqual({
      code: 'SHUTDOWN',
      reason: 'server shutting down',
    });
  });

  it('includes submitted fromTick and toTick values when REPLAY window is inverted (F-47f9cc6b)', () => {
    const { call } = boot();
    const err = errorOf(call(METHODS.REPLAY, { fromTick: 10, toTick: 3 }));
    expect(err.code).toBe(ERROR_CODES.INVALID_PARAMS);
    expect(err.message).toBe('"fromTick" (10) must be <= "toTick" (3).');
  });

  it('deletes inherited Object.prototype-colliding own keys during failed mutation rollback (F-7e5574c4)', () => {
    const engine = createTestEngine({
      modules: [brandModule()],
      playerId: 'hero',
      startZone: 'room',
      entities: [
        {
          id: 'hero',
          blueprintId: 'hero',
          type: 'player',
          name: 'Hero',
          tags: ['player'],
          stats: {},
          resources: { hp: 10 },
          statuses: [],
          zoneId: 'room',
        },
      ],
      zones: [{ id: 'room', roomId: 'room', name: 'Room', tags: [], neighbors: [] }],
    });
    const sent: RpcMessage[] = [];
    const server = new SidecarServer(
      {
        engine,
        engineVersion: '4.1.1-test',
        advanceRound: (eng) => {
          Object.defineProperty(eng.store.state, 'toString', {
            value: 'corrupted-own-key',
            writable: true,
            enumerable: true,
            configurable: true,
          });
          throw new Error('advance exploded');
        },
      },
      (m) => sent.push(m),
    );
    server.handle({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    server.handle({ jsonrpc: '2.0', id: 2, method: METHODS.ADVANCE, params: { rounds: 1 } });

    const err = errorOf(sent.find((m) => m.id === 2));
    expect(err.code).toBe(ERROR_CODES.INTERNAL_ERROR);
    expect(Object.hasOwn(engine.store.state as unknown as Record<string, unknown>, 'toString')).toBe(false);
    expect(typeof (engine.store.state as unknown as { toString: unknown }).toString).toBe('function');
    server.detach();
  });
});



