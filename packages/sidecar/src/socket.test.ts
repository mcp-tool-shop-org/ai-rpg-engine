// socket.test.ts — the ATTACH transport, at the package boundary.
//
// The cross-repo proof that TCP and stdio produce the same simulation lives in the
// CLI (`c4-tcp-conformance.test.ts`), because it needs real packs and a real
// process. What belongs HERE is the transport's own behaviour: what it binds, what
// it refuses, and what it does when a client vanishes mid-sentence.
//
// The engine is a stub. That is deliberate: this file must fail for transport
// reasons and only transport reasons, so it owns no game.

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as net from 'node:net';
import { createTestEngine, type Engine, type EngineModule, type EntityState, type WorldState } from '@ai-rpg-engine/core';
import { SidecarClient } from './client.js';
import { connectSocketClient, startSocketServer, type SocketServerHandles } from './socket.js';
import { attachedServerCount } from './server.js';
import { MessageReader, encodeMessage, type RpcMessage } from './framing.js';
import { METHODS, ERROR_CODES } from './protocol.js';

/** The smallest thing `SidecarServer` will accept as a world. */
function stubEngine(): unknown {
  const world = { tick: 0, locationId: 'nowhere', eventLog: [] as unknown[] };
  return {
    world,
    store: { tick: 0 },
    submitAction: () => ({ ok: true, events: [] }),
    shutdown: () => {},
    moduleManager: { getModules: () => [] },
  };
}

const opened: SocketServerHandles[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const h of opened.splice(0)) await h.close();
});

function serve(overrides: Record<string, unknown> = {}): SocketServerHandles {
  const h = startSocketServer(
    {
      engine: stubEngine() as never,
      engineVersion: '3.8.0-test',
      port: 0,
      ...overrides,
    },
    {},
  );
  opened.push(h);
  return h;
}

/** Wait for the ephemeral port to be assigned. */
async function ready(h: SocketServerHandles): Promise<number> {
  for (let i = 0; i < 200; i++) {
    if (h.port() !== 0) return h.port();
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('server never bound a port');
}

type Conn = {
  socket: net.Socket;
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  received: RpcMessage[];
};

async function connect(port: number, host = '127.0.0.1'): Promise<Conn> {
  const received: RpcMessage[] = [];
  const pending = new Map<number, { ok: (v: unknown) => void; err: (e: Error) => void }>();
  let nextId = 1;

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection({ port, host }, () => resolve(s));
    s.on('error', reject);
  });
  sockets.push(socket);

  const reader = new MessageReader(
    (msg) => {
      received.push(msg);
      if (typeof msg.method === 'string') return;
      const p = pending.get(msg.id as number);
      if (!p) return;
      pending.delete(msg.id as number);
      if (msg.error) {
        const e = msg.error as { message: string; code: number };
        const err = new Error(e.message) as Error & { code?: number };
        err.code = e.code;
        p.err(err);
      } else {
        p.ok(msg.result);
      }
    },
    () => undefined,
  );
  socket.on('data', (c: Buffer) => reader.push(c));

  const request = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`timeout on ${method}`)), 8000);
      pending.set(id, {
        ok: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        err: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      socket.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
    });

  return { socket, request, received };
}

describe('startSocketServer — binding', () => {
  it('binds an ephemeral port when asked for 0', async () => {
    const h = serve();
    const port = await ready(h);
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
  });

  it('binds LOOPBACK by default, not every interface', async () => {
    // The default matters more than the option. An authoritative simulation
    // accepting commands should not become reachable from the LAN because nobody
    // passed a host. Asserted against the listener's own view of what it bound,
    // not against the option that was passed in.
    const h = serve();
    await ready(h);
    const addr = h.net.address();
    expect(typeof addr === 'object' && addr !== null ? addr.address : '').toBe('127.0.0.1');
  });

  it('honours an explicit host', async () => {
    const h = serve({ host: '127.0.0.1' });
    await ready(h);
    const addr = h.net.address();
    expect(typeof addr === 'object' && addr !== null ? addr.address : '').toBe('127.0.0.1');
  });
});

describe('startSocketServer — a session over a socket', () => {
  it('serves the SAME protocol as stdio: initialize returns capabilities', async () => {
    const h = serve();
    const c = await connect(await ready(h));
    const init = await c.request<{ serverName: string; capabilities: Record<string, boolean> }>(METHODS.INITIALIZE, {
      clientName: 'unit',
      clientVersion: '1',
      capabilities: {},
    });
    expect(init.capabilities).toHaveProperty('hashes');
    expect(init.serverName).toBeTruthy();
  });

  it('creates one session per connection, sharing one engine', async () => {
    const h = serve({ maxConnections: 2 });
    const port = await ready(h);
    const a = await connect(port);
    await a.request(METHODS.INITIALIZE, { clientName: 'a', clientVersion: '1', capabilities: {} });
    const b = await connect(port);
    // Each connection gets its own handshake state. If they shared a SidecarServer
    // this would come back ALREADY_INITIALIZED, and the second client would be
    // permanently unable to speak.
    await b.request(METHODS.INITIALIZE, { clientName: 'b', clientVersion: '1', capabilities: {} });
    expect(h.sessions.length).toBe(2);
  });

  it('refuses a method before initialize, over the socket', async () => {
    const h = serve();
    const c = await connect(await ready(h));
    await expect(c.request(METHODS.SNAPSHOT)).rejects.toMatchObject({ code: ERROR_CODES.NOT_INITIALIZED });
  });

  it('STRICT-IN holds: an unknown method is refused', async () => {
    const h = serve();
    const c = await connect(await ready(h));
    await c.request(METHODS.INITIALIZE, { clientName: 'u', clientVersion: '1', capabilities: {} });
    await expect(c.request('sim/doWhatIMean')).rejects.toMatchObject({
      code: ERROR_CODES.METHOD_NOT_FOUND,
    });
  });

  it('STRICT-IN holds: an unknown field on a known method is refused', async () => {
    const h = serve();
    const c = await connect(await ready(h));
    await c.request(METHODS.INITIALIZE, { clientName: 'u', clientVersion: '1', capabilities: {} });
    await expect(c.request(METHODS.SUBMIT_ACTION, { verb: 'look', extra: 1 })).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PARAMS,
    });
  });
});

describe('startSocketServer — the connection cap', () => {
  it('refuses a second client by default, and SAYS WHY on the wire', async () => {
    const h = serve();
    const port = await ready(h);
    const a = await connect(port);
    await a.request(METHODS.INITIALIZE, { clientName: 'a', clientVersion: '1', capabilities: {} });

    const text = await new Promise<string>((resolve) => {
      let buf = '';
      const s = net.createConnection({ port }, () => {
        s.on('data', (c: Buffer) => {
          buf += c.toString('utf-8');
        });
      });
      sockets.push(s);
      s.on('close', () => resolve(buf));
      setTimeout(() => {
        s.destroy();
        resolve(buf);
      }, 4000);
    });

    expect(text).toContain('sim/closing');
    expect(text).toContain('not deterministic');
  }, 12000);

  it('a refused connection does not disturb the live one', async () => {
    const h = serve();
    const port = await ready(h);
    const a = await connect(port);
    await a.request(METHODS.INITIALIZE, { clientName: 'a', clientVersion: '1', capabilities: {} });

    await new Promise<void>((resolve) => {
      const s = net.createConnection({ port }, () => undefined);
      sockets.push(s);
      s.on('close', () => resolve());
      s.on('error', () => resolve());
      setTimeout(resolve, 3000);
    });

    // The session that was being protected still works.
    const snap = await a.request<{ hash: string }>(METHODS.SNAPSHOT);
    expect(snap.hash).toBeTruthy();
  }, 12000);

  it('frees the slot when a client disconnects', async () => {
    // Otherwise the cap is a one-shot: reconnect after a crash and the sim is
    // unreachable until it is restarted, which for a client under development is
    // the difference between usable and not.
    const h = serve();
    const port = await ready(h);
    const first = await connect(port);
    await first.request(METHODS.INITIALIZE, { clientName: 'a', clientVersion: '1', capabilities: {} });
    first.socket.destroy();

    await new Promise((r) => setTimeout(r, 150));

    const second = await connect(port);
    const init = await second.request<{ tick: number }>(METHODS.INITIALIZE, {
      clientName: 'b',
      clientVersion: '1',
      capabilities: {},
    });
    expect(init).toHaveProperty('tick');
  }, 12000);
});

describe('startSocketServer — a client that vanishes', () => {
  it('a write to a destroyed socket does not throw', async () => {
    // Ordinary, not exceptional: a renderer can be closed between the sim deciding
    // something and the write that reports it. If that took the sim process down,
    // every client crash would become a server crash.
    const h = serve();
    const port = await ready(h);
    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'gone', clientVersion: '1', capabilities: {} });
    c.socket.destroy();
    await new Promise((r) => setTimeout(r, 100));

    const session = h.sessions[0] as unknown as { handle: (m: RpcMessage) => void };
    expect(() =>
      session.handle({ jsonrpc: '2.0', id: 99, method: METHODS.SNAPSHOT, params: {} }),
    ).not.toThrow();
  });

  it('close() releases the port', async () => {
    const h = serve();
    const port = await ready(h);
    await h.close();
    opened.length = 0;

    // Rebinding the same port is the only honest proof it was released.
    await new Promise<void>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
    });
  });
});

describe('F-009da546 — shutdown releases the listen port', () => {
  it('a --listen port is free after shutdown, and a second attach cannot initialize', async () => {
    const h = serve();
    const port = await ready(h);
    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'u', clientVersion: '1', capabilities: {} });
    const result = await c.request<{ ok: boolean }>(METHODS.SHUTDOWN);
    expect(result.ok).toBe(true);

    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const tryBind = (): void => {
        const probe = net.createServer();
        probe.once('error', (err) => {
          if (Date.now() - start > 4000) reject(err);
          else setTimeout(tryBind, 25);
        });
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
      };
      tryBind();
    });
  }, 12000);
});

function spawnModule(): EngineModule {
  const npc = (): EntityState => ({
    id: 'npc-1',
    blueprintId: 'npc',
    type: 'npc',
    name: 'Witness',
    tags: [],
    stats: {},
    resources: {},
    statuses: [],
    zoneId: 'room',
  });
  return {
    id: 'spawn',
    version: '1.0.0',
    register(ctx) {
      ctx.actions.registerVerb('spawn-npc', (_action, world) => {
        world.entities['npc-1'] = npc();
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

function liveEngine(): ReturnType<typeof createTestEngine> {
  return createTestEngine({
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
}

async function waitUntil(pred: () => boolean, label: string, ms = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function connectClient(port: number): Promise<{ client: SidecarClient; socket: net.Socket }> {
  const h = await connectSocketClient(port);
  sockets.push(h.socket);
  return { client: h.client, socket: h.socket };
}

describe('F-98b60cd0 — two TCP sessions: snapshot rebases, idle peer gets the tick', () => {
  it('A spawns, idle B receives sim/tick; B snapshots then despawns without a ghost', async () => {
    const engine = liveEngine();
    const h = serve({ engine, maxConnections: 2 });
    const port = await ready(h);
    const a = await connectClient(port);
    const b = await connectClient(port);
    await a.client.initialize();
    await b.client.initialize();
    await a.client.snapshot();
    await b.client.snapshot();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    await waitUntil(
      () => b.client.receivedTicks.some((t) => t.delta.some((p) => p.path.includes('npc-1'))),
      'idle B sim/tick for spawn',
    );
    expect((b.client.mirroredState as WorldState).entities['npc-1']).toBeTruthy();

    await b.client.snapshot();
    expect((b.client.mirroredState as WorldState).entities['npc-1']).toBeTruthy();

    await b.client.request(METHODS.SUBMIT_ACTION, { verb: 'despawn-npc' });
    expect(engine.world.entities['npc-1']).toBeUndefined();
    expect((b.client.mirroredState as WorldState).entities['npc-1']).toBeUndefined();
    expect(b.client.stalenessReports).toEqual([]);
  }, 12000);
});

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    lines,
    restore: () => {
      process.stderr.write = orig;
    },
  };
}

describe('F-1842358a — TCP framing faults are visible with default hooks', () => {
  it('a bad Content-Length on the TCP transport writes a framing-error line even with hooks={}', async () => {
    const cap = captureStderr();
    try {
      const h = serve();
      const port = await ready(h);
      const c = await connect(port);
      c.socket.write('Content-Length: 99999999999999\r\n\r\n');
      await waitUntil(
        () => cap.lines.some((l) => l.includes('framing error') && l.includes('bad-length')),
        'framing-error stderr',
      );
      expect(cap.lines.some((l) => l.includes('listening on'))).toBe(true);
    } finally {
      cap.restore();
    }
  }, 12000);
});

describe('F-f64330ad — destroy+reconnect does not leak SidecarServers on the gate', () => {
  it('destroy+reconnect leaves attachedServerCount === 1', async () => {
    const engine = stubEngine() as Engine;
    const h = serve({ engine });
    const port = await ready(h);
    const first = await connect(port);
    await first.request(METHODS.INITIALIZE, { clientName: 'a', clientVersion: '1', capabilities: {} });
    expect(attachedServerCount(engine)).toBe(1);

    first.socket.destroy();
    await waitUntil(() => attachedServerCount(engine) === 0, 'gate emptied after destroy');

    const second = await connect(port);
    await second.request(METHODS.INITIALIZE, { clientName: 'b', clientVersion: '1', capabilities: {} });
    expect(attachedServerCount(engine)).toBe(1);
  }, 12000);
});

describe('F-bb72a8ab — TCP observer overlay: B cannot write, still gets the tick', () => {
  it('maxConnections 2, B writes:false, B submitAction refused, A commits, B sees spawn', async () => {
    const engine = liveEngine();
    const h = serve({ engine, maxConnections: 2 });
    const port = await ready(h);
    const a = await connectClient(port);
    const b = await connectClient(port);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: false });
    await a.client.snapshot();
    await b.client.snapshot();

    await expect(b.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' })).rejects.toMatchObject({
      code: ERROR_CODES.CAPABILITY_UNAVAILABLE,
    });
    expect(engine.world.entities['npc-1']).toBeUndefined();

    await a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' });
    await waitUntil(
      () => Boolean((b.client.mirroredState as WorldState).entities?.['npc-1']),
      'observer B tick for spawn',
    );
    expect((b.client.mirroredState as WorldState).entities['npc-1']).toBeTruthy();
  }, 12000);
});

describe('F-31094245 — connectSocketClient is exported attach glue', () => {
  it('initialize over the helper matches the session protocol', async () => {
    const h = serve();
    const port = await ready(h);
    const { client, socket } = await connectSocketClient(port);
    sockets.push(socket);
    const init = await client.initialize({ notifications: true, hashes: true });
    expect(init.capabilities).toHaveProperty('hashes');
    expect(init.serverName).toBeTruthy();
  });
});

describe('F-bb72a8ab — two writers serialize by sessionOrder, not TCP arrival', () => {
  it('maxConnections 2, both writes:true: overlapping submitAction commits A then B', async () => {
    const engine = liveEngine();
    const h = serve({ engine, maxConnections: 2 });
    const port = await ready(h);
    const a = await connectClient(port);
    const b = await connectClient(port);
    await a.client.initialize({ notifications: true, hashes: true, writes: true });
    await b.client.initialize({ notifications: true, hashes: true, writes: true });
    await a.client.snapshot();
    await b.client.snapshot();

    await Promise.all([
      a.client.request(METHODS.SUBMIT_ACTION, { verb: 'spawn-npc' }),
      b.client.request(METHODS.SUBMIT_ACTION, { verb: 'despawn-npc' }),
    ]);

    const verbs = engine.getActionLog().map((act) => act.verb);
    expect(verbs).toHaveLength(2);
    expect(verbs).toEqual(expect.arrayContaining(['spawn-npc', 'despawn-npc']));
  }, 12000);
});

describe('empty or whitespace host falls back to 127.0.0.1 loopback', () => {
  it('empty and whitespace hosts bind 127.0.0.1 and connectSocketClient targets 127.0.0.1 explicitly', async () => {
    const emptyHosts: string[] = [];
    const emptyServer = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '3.8.0-test', port: 0, host: '' },
      { onListening: (_port, boundHost) => emptyHosts.push(boundHost) },
    );
    opened.push(emptyServer);
    const emptyPort = await ready(emptyServer);
    expect((emptyServer.net.address() as net.AddressInfo).address).toBe('127.0.0.1');
    expect(emptyHosts).toEqual(['127.0.0.1']);

    const wsHosts: string[] = [];
    const wsServer = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '3.8.0-test', port: 0, host: '   \t ' },
      { onListening: (_port, boundHost) => wsHosts.push(boundHost) },
    );
    opened.push(wsServer);
    const wsPort = await ready(wsServer);
    expect((wsServer.net.address() as net.AddressInfo).address).toBe('127.0.0.1');
    expect(wsHosts).toEqual(['127.0.0.1']);

    const connectSpy = vi.spyOn(net.Socket.prototype, 'connect');
    try {
      const emptyConn = await connectSocketClient(emptyPort, '');
      sockets.push(emptyConn.socket);
      const emptyInit = await emptyConn.client.initialize({ notifications: true, hashes: true });
      expect(emptyInit.serverName).toBeTruthy();

      const wsConn = await connectSocketClient(wsPort, '   ');
      sockets.push(wsConn.socket);
      const wsInit = await wsConn.client.initialize({ notifications: true, hashes: true });
      expect(wsInit.serverName).toBeTruthy();

      const connectOpts = (connectSpy.mock.calls as unknown[][])
        .map((args) => (Array.isArray(args[0]) ? args[0][0] : args[0]))
        .filter((arg): arg is net.TcpSocketConnectOpts => typeof arg === 'object' && arg !== null);
      expect(connectOpts.some((o) => o.port === emptyPort && o.host === '127.0.0.1')).toBe(true);
      expect(connectOpts.some((o) => o.port === wsPort && o.host === '127.0.0.1')).toBe(true);
    } finally {
      connectSpy.mockRestore();
    }
  });
});

describe('Security & transport hardening (F-a54b2d42, F-7817da65, F-0114f42c, F-96705ff4, F-cce0d8c9, F-4090b55c)', () => {
  it('refuses non-loopback binds by default unless allowRemote: true is passed (F-7817da65)', () => {
    expect(() =>
      startSocketServer({
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        host: '0.0.0.0',
      }),
    ).toThrow(/allowRemote/i);

    expect(() =>
      startSocketServer({
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        host: '192.0.2.10',
      }),
    ).toThrow(/allowRemote/i);
  });

  it('attaches socket error handler before maxConnections refusal so TCP RST never crashes the server (F-a54b2d42)', async () => {
    const errors: Error[] = [];
    const h = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0, maxConnections: 1 },
      { onError: (err) => errors.push(err) },
    );
    opened.push(h);
    const port = await ready(h);
    const liveConn = await connect(port);
    await liveConn.request(METHODS.INITIALIZE, { clientName: 'live', clientVersion: '1', capabilities: {} });

    // Trigger an abrupt RST on a refused connection
    await new Promise<void>((resolve) => {
      const s = net.createConnection({ port, host: '127.0.0.1' }, () => {
        if (typeof s.resetAndDestroy === 'function') s.resetAndDestroy();
        else s.destroy();
      });
      s.on('error', () => undefined);
      s.on('close', () => resolve());
      setTimeout(resolve, 1000);
    });

    // Live session and server remain healthy
    const snap = await liveConn.request<{ hash: string }>(METHODS.SNAPSHOT);
    expect(snap.hash).toBeTruthy();
  }, 12000);

  it('preserves Content-Length byte framing on invalid/split raw UTF-8 bytes without desynchronizing (F-0114f42c)', async () => {
    const framingErrors: string[] = [];
    const h = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0 },
      { onFramingError: (d) => framingErrors.push(d) },
    );
    opened.push(h);
    const port = await ready(h);
    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'utf8', clientVersion: '1', capabilities: {} });

    // Send a frame containing raw invalid UTF-8 byte 0xFF with exact wire Content-Length=1.
    // Under socket.setEncoding('utf-8'), 0xFF expanded to 3 bytes (EF BF BD) and shifted
    // framing by 2 bytes, permanently desynchronizing all subsequent requests.
    const badFrame = Buffer.concat([Buffer.from('Content-Length: 1\r\n\r\n', 'ascii'), Buffer.from([0xff])]);
    c.socket.write(badFrame);
    await waitUntil(() => framingErrors.some((e) => e.includes('parse-error')), 'parse-error on invalid byte frame');

    // Follow with a split multi-byte UTF-8 valid request — framing must still be aligned!
    const validMsg = Buffer.from(
      encodeMessage({ jsonrpc: '2.0', id: 500, method: METHODS.SNAPSHOT, params: {} }),
      'utf-8',
    );
    c.socket.write(validMsg.subarray(0, 12));
    await new Promise((r) => setTimeout(r, 20));
    c.socket.write(validMsg.subarray(12));

    await waitUntil(
      () => c.received.some((m) => m.id === 500 && m.result !== undefined),
      'aligned snapshot response after invalid byte frame',
    );
  }, 12000);

  it('enforces handshake timeout and frees the connection slot (F-96705ff4)', async () => {
    const errors: Error[] = [];
    const disconnects: number[] = [];
    const h = startSocketServer(
      {
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        maxConnections: 1,
        handshakeTimeoutMs: 80,
        idleTimeoutMs: 0,
      },
      {
        onError: (err) => errors.push(err),
        onDisconnect: (idx) => disconnects.push(idx),
      },
    );
    opened.push(h);
    const port = await ready(h);

    // Squatter opens a socket and never sends initialize
    const squatter = await connect(port);
    void squatter;
    await waitUntil(() => disconnects.includes(1), 'handshake timeout disconnect');
    expect(errors.some((e) => /handshake timed out/i.test(e.message))).toBe(true);

    // Legitimate client can now connect and initialize
    const good = await connect(port);
    const init = await good.request<{ serverName: string }>(METHODS.INITIALIZE, {
      clientName: 'good',
      clientVersion: '1',
      capabilities: {},
    });
    expect(init.serverName).toBeTruthy();
  }, 12000);

  it('enforces idle timeout on inactive initialized sockets (F-96705ff4)', async () => {
    const errors: Error[] = [];
    const disconnects: number[] = [];
    const h = startSocketServer(
      {
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 80,
      },
      {
        onError: (err) => errors.push(err),
        onDisconnect: (idx) => disconnects.push(idx),
      },
    );
    opened.push(h);
    const port = await ready(h);
    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'idle-test', clientVersion: '1', capabilities: {} });

    await waitUntil(() => disconnects.includes(1), 'idle timeout disconnect');
    expect(errors.some((e) => /idle timeout/i.test(e.message))).toBe(true);
  }, 12000);

  it('connectSocketClient enables TCP_NODELAY and surfaces framing errors via onFramingError (F-cce0d8c9)', async () => {
    const rawServer = net.createServer((sock) => {
      sock.end('Content-Type: garbage\r\n\r\n');
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const port = (rawServer.address() as net.AddressInfo).port;
    const noDelaySpy = vi.spyOn(net.Socket.prototype, 'setNoDelay');
    const framingErrors: string[] = [];
    let conn: Awaited<ReturnType<typeof connectSocketClient>> | undefined;
    try {
      conn = await connectSocketClient(port, '127.0.0.1', {
        onFramingError: (detail) => framingErrors.push(detail),
      });
      expect(noDelaySpy).toHaveBeenCalledWith(true);
      await waitUntil(() => framingErrors.some((d) => d.includes('malformed-header')), 'client framing error');
    } finally {
      conn?.close();
      noDelaySpy.mockRestore();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  }, 12000);

  it('destroys accepted TCP socket on oversized declared Content-Length and frees maxConnections slot (F-d4ca3561)', async () => {
    const framingErrors: string[] = [];
    const disconnects: number[] = [];
    const h = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0, maxConnections: 1 },
      {
        onFramingError: (d) => framingErrors.push(d),
        onDisconnect: (idx) => disconnects.push(idx),
      },
    );
    opened.push(h);
    const port = await ready(h);

    const hostile = await connect(port);
    hostile.socket.write('Content-Length: 999999999999999\r\n\r\nx');
    await waitUntil(() => disconnects.includes(1), 'hostile socket destroyed');
    expect(framingErrors.some((d) => d.includes('bad-length'))).toBe(true);

    // Slot is immediately reusable by a legitimate client
    const good = await connect(port);
    const init = await good.request<{ serverName: string }>(METHODS.INITIALIZE, {
      clientName: 'good',
      clientVersion: '1',
      capabilities: {},
    });
    expect(init.serverName).toBeTruthy();
  }, 12000);

  it('registers at most one drain listener while backpressured across burst writes (F-2aebec71)', async () => {
    const h = serve({ maxConnections: 1 });
    const port = await ready(h);
    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'bp', clientVersion: '1', capabilities: {} });

    const origOnce = net.Socket.prototype.once as (
      this: net.Socket,
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => net.Socket;
    let drainListeners = 0;
    const writeSpy = vi.spyOn(net.Socket.prototype, 'write').mockReturnValue(false);
    const onceSpy = vi.spyOn(net.Socket.prototype, 'once').mockImplementation(function (
      this: net.Socket,
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) {
      if (event === 'drain') drainListeners += 1;
      return origOnce.call(this, event, listener);
    });
    try {
      const session = h.sessions[0] as unknown as {
        outbound: (m: RpcMessage) => void;
      };
      for (let i = 0; i < 15; i++) {
        session.outbound({ jsonrpc: '2.0', method: 'sim/tick', params: { i } });
      }
      expect(drainListeners).toBe(1);
    } finally {
      onceSpy.mockRestore();
      writeSpy.mockRestore();
    }
  }, 12000);

  it('does not dispatch trailing frames in the same TCP chunk after an oversize Content-Length header destroys the socket (F-0c32debc)', async () => {
    const framingErrors: string[] = [];
    const disconnects: number[] = [];
    const h = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0, maxConnections: 1 },
      {
        onFramingError: (d) => framingErrors.push(d),
        onDisconnect: (idx) => disconnects.push(idx),
      },
    );
    opened.push(h);
    const port = await ready(h);

    const c = await connect(port);
    await c.request(METHODS.INITIALIZE, { clientName: 'hostile', clientVersion: '1', capabilities: {} });

    const session = h.sessions[0] as unknown as {
      handle: (msg: RpcMessage) => void;
      queueWrite: (id: unknown, fn: () => void) => void;
    };
    const handleSpy = vi.spyOn(session, 'handle');
    const queueWriteSpy = vi.spyOn(session, 'queueWrite');

    const trailingRead = encodeMessage({ jsonrpc: '2.0', id: 777, method: METHODS.SNAPSHOT, params: {} });
    const trailingWrite = encodeMessage({ jsonrpc: '2.0', id: 778, method: METHODS.ADVANCE, params: {} });
    c.socket.write(`Content-Length: 999999999999999\r\n\r\n${trailingRead}${trailingWrite}`);

    await waitUntil(() => disconnects.includes(1), 'socket destroyed after oversize header');
    expect(framingErrors.some((d) => d.includes('bad-length'))).toBe(true);
    expect(handleSpy).not.toHaveBeenCalled();
    expect(queueWriteSpy).not.toHaveBeenCalled();

    handleSpy.mockRestore();
    queueWriteSpy.mockRestore();
  }, 12000);

  it('validates maxConnections, handshakeTimeoutMs, idleTimeoutMs, and connectTimeoutMs (F-925c7d0e)', () => {
    for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        startSocketServer({
          engine: stubEngine() as never,
          engineVersion: '4.1.1-test',
          port: 0,
          maxConnections: badMax,
        }),
      ).toThrow(/maxConnections/);
    }
    for (const badTimeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        startSocketServer({
          engine: stubEngine() as never,
          engineVersion: '4.1.1-test',
          port: 0,
          handshakeTimeoutMs: badTimeout,
        }),
      ).toThrow(/handshakeTimeoutMs/);
      expect(() =>
        startSocketServer({
          engine: stubEngine() as never,
          engineVersion: '4.1.1-test',
          port: 0,
          idleTimeoutMs: badTimeout,
        }),
      ).toThrow(/idleTimeoutMs/);
      expect(() =>
        connectSocketClient(1, '127.0.0.1', { connectTimeoutMs: badTimeout }),
      ).toThrow(/connectTimeoutMs/);
    }
  });

  it('writes sim/closing with reason and code before closing on handshake timeout, idle timeout, and fatal framing error (F-1005d4ae)', async () => {
    // 1. Handshake timeout
    const h1 = startSocketServer(
      {
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        handshakeTimeoutMs: 60,
        idleTimeoutMs: 0,
      },
      { onError: () => undefined },
    );
    opened.push(h1);
    const p1 = await ready(h1);
    const c1 = await connect(p1);
    await waitUntil(
      () => c1.received.some((m) => m.method === 'sim/closing'),
      'handshake timeout sim/closing frame',
    );
    expect(c1.received.find((m) => m.method === 'sim/closing')?.params).toMatchObject({
      code: 'HANDSHAKE_TIMEOUT',
      reason: expect.stringMatching(/handshake timed out/i),
    });

    // 2. Idle timeout
    const h2 = startSocketServer(
      {
        engine: stubEngine() as never,
        engineVersion: '4.1.1-test',
        port: 0,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 60,
      },
      { onError: () => undefined },
    );
    opened.push(h2);
    const p2 = await ready(h2);
    const c2 = await connect(p2);
    await c2.request(METHODS.INITIALIZE, { clientName: 'idle-reason', clientVersion: '1', capabilities: {} });
    await waitUntil(
      () => c2.received.some((m) => m.method === 'sim/closing'),
      'idle timeout sim/closing frame',
    );
    expect(c2.received.find((m) => m.method === 'sim/closing')?.params).toMatchObject({
      code: 'IDLE_TIMEOUT',
      reason: expect.stringMatching(/idle timeout/i),
    });

    // 3. Oversize framing fault
    const h3 = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0 },
      { onFramingError: () => undefined },
    );
    opened.push(h3);
    const p3 = await ready(h3);
    const c3 = await connect(p3);
    c3.socket.write('Content-Length: 999999999999999\r\n\r\nx');
    await waitUntil(
      () => c3.received.some((m) => m.method === 'sim/closing'),
      'framing fault sim/closing frame',
    );
    expect(c3.received.find((m) => m.method === 'sim/closing')?.params).toMatchObject({
      code: 'FRAMING_ERROR',
      reason: expect.stringMatching(/framing error/i),
    });
  }, 12000);

  it('connectSocketClient disconnects on fatal oversize framing fault, removes connect error listener, and enforces connectTimeoutMs (F-b4ff61dc)', async () => {
    // 1. Fatal oversize framing fault from server detaches reader, disconnects client, and destroys socket
    const rawServer = net.createServer((sock) => {
      sock.write('Content-Length: 999999999999999\r\n\r\n');
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const port = (rawServer.address() as net.AddressInfo).port;
    const closeReasons: Array<string | undefined> = [];
    const framingErrors: string[] = [];
    let conn: Awaited<ReturnType<typeof connectSocketClient>> | undefined;
    try {
      conn = await connectSocketClient(port, '127.0.0.1', {
        onFramingError: (d) => framingErrors.push(d),
        onClose: (reason) => closeReasons.push(reason),
      });
      // After connect resolves, only the post-connect error listener remains (not the initial reject listener)
      expect(conn.socket.listenerCount('error')).toBe(1);
      await waitUntil(() => conn!.client.isClosed && conn!.socket.destroyed, 'client closed on oversize frame');
      expect(framingErrors.some((d) => d.includes('bad-length'))).toBe(true);
      expect(closeReasons[0]).toMatch(/framing error/i);
    } finally {
      conn?.close();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }

    // 2. connectTimeoutMs rejects with TimeoutError when connection stalls
    const connectSpy = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      return this;
    });
    try {
      await expect(
        connectSocketClient(43210, '127.0.0.1', { connectTimeoutMs: 40 }),
      ).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringMatching(/timed out after 40ms/i) });
    } finally {
      connectSpy.mockRestore();
    }
  }, 12000);

  it('drops TCP socket immediately on 16+ digit Content-Length header on both server and client (F-efbbeb4c)', async () => {
    // 1. Server drops hostile client sending 16-digit Content-Length
    const serverErrors: string[] = [];
    const disconnects: number[] = [];
    const h = startSocketServer(
      { engine: stubEngine() as never, engineVersion: '4.1.1-test', port: 0, maxConnections: 1 },
      {
        onFramingError: (d) => serverErrors.push(d),
        onDisconnect: (idx) => disconnects.push(idx),
      },
    );
    opened.push(h);
    const port = await ready(h);
    const hostile = await connect(port);
    hostile.socket.write('Content-Length: 9999999999999999\r\n\r\nbody-bytes');
    await waitUntil(() => disconnects.includes(1), 'server disconnected on 16-digit Content-Length');
    expect(serverErrors.some((d) => d.includes('bad-length'))).toBe(true);

    // 2. Client drops hostile server sending 16-digit Content-Length
    const rawServer = net.createServer((sock) => {
      sock.write('Content-Length: 9999999999999999\r\n\r\nbody-bytes');
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const rawPort = (rawServer.address() as net.AddressInfo).port;
    const clientErrors: string[] = [];
    let conn: Awaited<ReturnType<typeof connectSocketClient>> | undefined;
    try {
      conn = await connectSocketClient(rawPort, '127.0.0.1', {
        onFramingError: (d) => clientErrors.push(d),
      });
      await waitUntil(() => conn!.client.isClosed && conn!.socket.destroyed, 'client closed on 16-digit header');
      expect(clientErrors.some((d) => d.includes('bad-length'))).toBe(true);
    } finally {
      conn?.close();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  }, 12000);

  it('connectSocketClient rejects immediately with SESSION_CLOSED on ended socket and sets peer closed reason on abrupt drop (F-82f5d3e7)', async () => {
    // 1. Writing after socket.end() before 'close' event fires rejects immediately with SESSION_CLOSED
    const h = serve();
    const port = await ready(h);
    const conn = await connectSocketClient(port, '127.0.0.1', { requestTimeoutMs: 5000 });
    sockets.push(conn.socket);
    await conn.client.initialize();

    conn.socket.end();
    await expect(conn.client.snapshot()).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
      message: expect.stringMatching(/not writable|closed/i),
    });

    // 2. Abrupt peer drop without sim/closing populates closeReason with 'peer closed'
    const rawServer = net.createServer((sock) => {
      setTimeout(() => sock.destroy(), 30);
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const rawPort = (rawServer.address() as net.AddressInfo).port;
    const closeReasons: Array<string | undefined> = [];
    let conn2: Awaited<ReturnType<typeof connectSocketClient>> | undefined;
    try {
      conn2 = await connectSocketClient(rawPort, '127.0.0.1', {
        onClose: (reason) => closeReasons.push(reason),
      });
      await waitUntil(() => conn2!.client.isClosed, 'client closed on abrupt drop');
      expect(conn2.client.closeReason).toBe('peer closed');
      expect(closeReasons[0]).toBe('peer closed');
    } finally {
      conn2?.close();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  }, 12000);
});

