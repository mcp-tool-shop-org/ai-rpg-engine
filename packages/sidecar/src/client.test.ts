// client.test.ts — the official client must treat hashes as consequential.
//
// Snapshot is the documented resync path; a hasher that never runs there is how
// a stale mirror goes unnoticed. capabilities.hashes=false is the off switch.

import { describe, it, expect } from 'vitest';
import { SidecarClient, type SidecarClientOptions } from './client.js';
import { ERROR_CODES, METHODS, NOTIFICATIONS, type RpcMessage, type StatePatch } from './protocol.js';
import { snapshotDelta, stateHash } from './serializer.js';
import type { WorldState } from '@ai-rpg-engine/core';

const world = {
  locationId: 'chapel',
  playerId: 'hero',
  entities: {},
  zones: {},
  eventLog: [],
} as unknown as WorldState;

function loopback(hashStateOrOptions?: ((state: unknown) => string) | SidecarClientOptions): {
  client: SidecarClient;
  replyWith: (handler: (msg: RpcMessage) => RpcMessage | void) => void;
} {
  let handler: ((msg: RpcMessage) => RpcMessage | void) | undefined;
  const client = new SidecarClient((msg) => {
    const reply = handler?.(msg);
    if (reply) client.handle(reply);
  }, hashStateOrOptions);
  return {
    client,
    replyWith(h) {
      handler = h;
    },
  };
}

function initOk(msg: RpcMessage): RpcMessage {
  return {
    jsonrpc: '2.0',
    id: msg.id,
    result: {
      serverName: 'test',
      engineVersion: '3.8.0-test',
      capabilities: { preview: true, hashes: true, replay: true, snapshot: true },
      tick: 0,
    },
  };
}

describe('F-21521435 — hashes are consequential on the official client', () => {
  it('defaults to the package hasher and reports staleness from snapshot() on mismatch', async () => {
    const { client, replyWith } = loopback(() => 'not-the-real-hash');
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 3, hash: 'server-hash', delta: snapshotDelta(world) },
        };
      }
      return undefined;
    });

    const init = await client.initialize();
    expect(init.capabilities.hashes).toBe(true);
    await client.snapshot();
    expect(client.stalenessReports).toEqual([
      { tick: 3, expected: 'server-hash', actual: 'not-the-real-hash' },
    ]);
  });

  it('an honest default hasher agrees with snapshot() and records nothing', async () => {
    const { client, replyWith } = loopback();
    const delta = snapshotDelta(world);
    const hash = stateHash(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, delta } };
      }
      return undefined;
    });

    await client.initialize();
    await client.snapshot();
    expect(client.stalenessReports).toEqual([]);
    expect(stateHash(client.mirroredState as WorldState)).toBe(hash);
  });

  it('honors capabilities.hashes=false: snapshot mismatch is not a staleness report', async () => {
    const { client, replyWith } = loopback(() => 'nope');
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 1, hash: 'server-hash', delta: snapshotDelta(world) },
        };
      }
      return undefined;
    });

    await client.initialize({ hashes: false, notifications: true });
    await client.snapshot();
    expect(client.stalenessReports).toEqual([]);
  });

  it('when notifications are off, submitAction result.delta updates the mirror after snapshot()', async () => {
    const { client, replyWith } = loopback();
    const delta: StatePatch[] = [{ op: 'set', path: ['locationId'], value: 'elsewhere' }];
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 1, hash: 'h0', snapshotSeq: 1, delta: snapshotDelta(world) },
        };
      }
      if (msg.method === METHODS.SUBMIT_ACTION) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 2, hash: 'h', snapshotSeq: 1, events: [], delta },
        };
      }
      return undefined;
    });

    await client.initialize({ hashes: false, notifications: false });
    await client.snapshot();
    await client.request(METHODS.SUBMIT_ACTION, { verb: 'look' });
    expect(client.mirroredState).toMatchObject({ locationId: 'elsewhere' });

    // A TICK the client said it cannot take must not also apply (double-patch).
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.TICK,
      params: { tick: 2, hash: 'h', events: [], delta: [{ op: 'set', path: ['leaked'], value: true }] },
    });
    expect(client.receivedTicks).toEqual([]);
    expect(client.mirroredState).not.toMatchObject({ leaked: true });
  });
});

describe('F-84846da1 — a dead peer must not hang the official client', () => {
  it('initialize, then CLOSING, then an in-flight SNAPSHOT rejects; a later submitAction does not send', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => {
      sent.push(msg);
      if (msg.method === METHODS.INITIALIZE) client.handle(initOk(msg));
    });

    await client.initialize();
    const snap = client.snapshot();
    expect(sent.some((m) => m.method === METHODS.SNAPSHOT)).toBe(true);

    client.handle({ jsonrpc: '2.0', method: NOTIFICATIONS.CLOSING, params: {} });
    await expect(snap).rejects.toMatchObject({ code: ERROR_CODES.SESSION_CLOSED });
    expect(client.isClosed).toBe(true);

    const sentAfterClose = sent.length;
    await expect(client.request(METHODS.SUBMIT_ACTION, { verb: 'look' })).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
    });
    expect(sent.length).toBe(sentAfterClose);
  });

  it('disconnect() rejects in-flight requests and refuses later ones without sending', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => sent.push(msg), undefined, { requestTimeoutMs: 0 });
    const pending = client.request(METHODS.SNAPSHOT);
    expect(sent).toHaveLength(1);
    client.disconnect();
    await expect(pending).rejects.toMatchObject({ code: ERROR_CODES.SESSION_CLOSED });
    const n = sent.length;
    await expect(client.request(METHODS.SUBMIT_ACTION, { verb: 'look' })).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
    });
    expect(sent.length).toBe(n);
  });

  it('a finite request timeout rejects rather than hanging on a quiet socket', async () => {
    const client = new SidecarClient(
      () => undefined,
      undefined,
      { requestTimeoutMs: 30 },
    );
    await expect(client.request(METHODS.SNAPSHOT)).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('F-8cf8ccfe — staleness is reported to the host, not only an array', () => {
  it('a doctored hasher fires onStale on snapshot() mismatch, not only populating the array', async () => {
    const hooked: { tick: number; expected: string; actual: string }[] = [];
    const hookedClient = new SidecarClient(
      (msg) => {
        if (msg.method === METHODS.INITIALIZE) hookedClient.handle(initOk(msg));
        if (msg.method === METHODS.SNAPSHOT) {
          hookedClient.handle({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tick: 3, hash: 'server-hash', delta: snapshotDelta(world) },
          });
        }
      },
      () => 'not-the-real-hash',
      { onStale: (report) => hooked.push(report) },
    );

    await hookedClient.initialize();
    await hookedClient.snapshot();
    expect(hooked).toEqual([{ tick: 3, expected: 'server-hash', actual: 'not-the-real-hash' }]);
    expect(hookedClient.stalenessReports).toEqual(hooked);
  });
});

describe('F-071522b2 — SidecarClient drops pre-baseline ticks', () => {
  it('a tick before snapshot() leaves the mirror {} and a later snapshot is clean', async () => {
    const { client, replyWith } = loopback();
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, snapshotSeq: 1, delta } };
      }
      return undefined;
    });

    await client.initialize();
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.TICK,
      params: {
        tick: 1,
        hash: 'pre-baseline',
        snapshotSeq: 0,
        events: [],
        delta: [{ op: 'set', path: ['entities', 'ghost'], value: { id: 'ghost' } }],
      },
    });
    expect(client.mirroredState).toEqual({});

    await client.snapshot();
    expect((client.mirroredState as WorldState).locationId).toBe('chapel');
    expect((client.mirroredState as { entities?: Record<string, unknown> }).entities?.ghost).toBeUndefined();
  });

  it('ticks queued while snapshot() is in flight with seq < applied snapshot are ignored', async () => {
    const { client, replyWith } = loopback();
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        client.handle({
          jsonrpc: '2.0',
          method: NOTIFICATIONS.TICK,
          params: {
            tick: 1,
            hash: 'stale-seq',
            snapshotSeq: 0,
            events: [],
            delta: [{ op: 'set', path: ['ghost'], value: true }],
          },
        });
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, snapshotSeq: 1, delta } };
      }
      return undefined;
    });

    await client.initialize();
    await client.snapshot();
    expect((client.mirroredState as { ghost?: boolean }).ghost).toBeUndefined();
    expect((client.mirroredState as WorldState).locationId).toBe('chapel');
  });
});

describe('digest_spec_version enforcement in SidecarClient', () => {
  it('disables canonicalHashes verification with one clear warning when server digest_spec_version mismatches', async () => {
    const warnings: string[] = [];
    const { client, replyWith } = loopback({ onWarning: (w) => warnings.push(w) });
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            serverName: 'old-sidecar',
            engineVersion: '3.12.0',
            digest_spec_version: 1,
            capabilities: { preview: true, hashes: true, replay: true, snapshot: true, canonicalHashes: true },
            tick: 0,
          },
        };
      }
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tick: 0,
            hash,
            canonicalHash: 'deadbeefdeadbeefdeadbeefdeadbeef',
            snapshotSeq: 1,
            delta,
          },
        };
      }
      return undefined;
    });

    await client.initialize({ notifications: true, hashes: true, canonicalHashes: true });
    expect(client.canonicalHashesActive).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('digest_spec_version mismatch');
    expect(client.warningMessages).toEqual(warnings);

    await client.snapshot();
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.TICK,
      params: {
        tick: 1,
        hash,
        canonicalHash: 'cafebabecafebabecafebabecafebabe',
        snapshotSeq: 1,
        events: [],
        delta: [],
      },
    });
    expect(client.stalenessReports).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('disables canonicalHashes with one warning when an older server omits digest_spec_version', async () => {
    const warnings: string[] = [];
    const { client, replyWith } = loopback({ onWarning: (w) => warnings.push(w) });
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 0, hash, canonicalHash: '0000', snapshotSeq: 1, delta },
        };
      }
      return undefined;
    });

    await client.initialize({ notifications: true, hashes: true, canonicalHashes: true });
    expect(client.canonicalHashesActive).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('server=missing');
    await client.snapshot();
    expect(client.stalenessReports).toEqual([]);
  });
});

describe('SidecarClient resilience (F-304e8b20, F-7610d24e, F-a88a6267, F-3fdd4c82)', () => {
  it('bounds retained ticks/staleness/resync/warnings with maxHistory and exposes clear/trim helpers (F-304e8b20)', async () => {
    const { client, replyWith } = loopback({ maxHistory: 3 });
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, snapshotSeq: 1, delta } };
      }
      return undefined;
    });
    await client.initialize();
    await client.snapshot();
    for (let i = 1; i <= 5; i++) {
      client.handle({
        jsonrpc: '2.0',
        method: NOTIFICATIONS.TICK,
        params: { tick: i, hash, snapshotSeq: 1, events: [], delta: [] },
      });
    }
    expect(client.receivedTicks.map((t) => t.tick)).toEqual([3, 4, 5]);
    client.trimHistory(1);
    expect(client.receivedTicks.map((t) => t.tick)).toEqual([5]);
    client.clearHistory();
    expect(client.receivedTicks).toEqual([]);
  });

  it('overlapping snapshot() calls retain queued ticks until the last snapshot finishes (F-7610d24e)', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => {
      sent.push(msg);
      if (msg.method === METHODS.INITIALIZE) client.handle(initOk(msg));
    });
    await client.initialize();

    const p1 = client.snapshot();
    const snap1Id = sent.at(-1)!.id;
    // Tick arrives while snap1 is in flight (for seq 2)
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.TICK,
      params: {
        tick: 5,
        hash: stateHash({ ...world, locationId: 'final-zone' }),
        snapshotSeq: 2,
        events: [],
        delta: [{ op: 'set', path: ['locationId'], value: 'final-zone' }],
      },
    });
    // Second overlapping snapshot starts — must NOT wipe queuedTicks!
    const p2 = client.snapshot();
    const snap2Id = sent.at(-1)!.id;

    // First snapshot resolves (seq 1) — must NOT flush queuedTicks prematurely while snap2 is still in flight
    client.handle({
      jsonrpc: '2.0',
      id: snap1Id,
      result: { tick: 4, hash: stateHash(world), snapshotSeq: 1, delta: snapshotDelta(world) },
    });
    await p1;
    expect((client.mirroredState as WorldState).locationId).toBe('chapel');

    // Second snapshot resolves (seq 2) — now queued tick flushes cleanly onto seq 2 baseline!
    client.handle({
      jsonrpc: '2.0',
      id: snap2Id,
      result: { tick: 4, hash: stateHash(world), snapshotSeq: 2, delta: snapshotDelta(world) },
    });
    await p2;
    expect((client.mirroredState as WorldState).locationId).toBe('final-zone');
    expect(client.stalenessReports).toEqual([]);
  });

  it('cleans up pending entry and timer if send() throws synchronously (F-a88a6267)', async () => {
    const client = new SidecarClient(
      () => {
        throw new Error('frame too large');
      },
      undefined,
      { requestTimeoutMs: 50 },
    );
    await expect(client.request(METHODS.SNAPSHOT)).rejects.toThrow(/frame too large/);
    // Pending map must already be empty so no dangling timer fires later
    expect((client as unknown as { pending: Map<number, unknown> }).pending.size).toBe(0);
  });

  it('enforces baseline/snapshotSeq fences in ingestResult, defers capability mutation until initialize resolves, and sends clientVersion 4.1.1 (F-3fdd4c82)', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => {
      sent.push(msg);
      if (msg.method === METHODS.INITIALIZE) {
        client.handle({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: ERROR_CODES.INVALID_PARAMS, message: 'rejected' },
        });
      }
    });
    // Failed initialize must NOT have flipped notificationsEnabled to false
    await expect(client.initialize({ notifications: false, hashes: false })).rejects.toThrow(/rejected/);
    expect((sent[0].params as { clientVersion?: string }).clientVersion).toBe('4.1.1');
    expect((client as unknown as { notificationsEnabled: boolean }).notificationsEnabled).toBe(true);

    // Pre-baseline and stale-seq ingestResult must be ignored when notificationsEnabled is false
    const { client: c2, replyWith } = loopback();
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) return initOk(msg);
      if (msg.method === METHODS.SNAPSHOT) {
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 1, hash: stateHash(world), snapshotSeq: 2, delta: snapshotDelta(world) } };
      }
      if (msg.method === METHODS.SUBMIT_ACTION) {
        const seq = (msg.params as { seq?: number }).seq ?? 0;
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 2, hash: 'h', snapshotSeq: seq, events: [], delta: [{ op: 'set', path: ['locationId'], value: `z-${seq}` }] },
        };
      }
      return undefined;
    });
    await c2.initialize({ notifications: false, hashes: false });
    // Before snapshot: must NOT patch {}
    await c2.request(METHODS.SUBMIT_ACTION, { seq: 1 });
    expect(c2.mirroredState).toEqual({});
    // Snapshot establishes seq=2
    await c2.snapshot();
    // Stale seq=1 response must be ignored
    await c2.request(METHODS.SUBMIT_ACTION, { seq: 1 });
    expect((c2.mirroredState as WorldState).locationId).toBe('chapel');
    // Current seq=2 response applies
    await c2.request(METHODS.SUBMIT_ACTION, { seq: 2 });
    expect((c2.mirroredState as WorldState).locationId).toBe('z-2');
  });

  it('rejects malformed JSON-RPC error payloads with INTERNAL_ERROR instead of throwing inside handle() (F-fe56643e)', async () => {
    const cases: Array<{ error: unknown; expectedMsg: string; expectedCode: number }> = [
      { error: null, expectedMsg: 'null', expectedCode: ERROR_CODES.INTERNAL_ERROR },
      { error: 'boom', expectedMsg: 'boom', expectedCode: ERROR_CODES.INTERNAL_ERROR },
      { error: 42, expectedMsg: '42', expectedCode: ERROR_CODES.INTERNAL_ERROR },
      { error: { code: 'bad', message: 123 }, expectedMsg: 'JSON-RPC error -32603', expectedCode: ERROR_CODES.INTERNAL_ERROR },
      { error: { code: -32602, message: 'explicit' }, expectedMsg: 'explicit', expectedCode: -32602 },
    ];

    for (const c of cases) {
      const sent: RpcMessage[] = [];
      const client = new SidecarClient((msg) => sent.push(msg), undefined, { requestTimeoutMs: 0 });
      const pending = client.request(METHODS.SNAPSHOT);
      const reqId = sent[0].id;
      expect(() => client.handle({ jsonrpc: '2.0', id: reqId, error: c.error })).not.toThrow();
      await expect(pending).rejects.toMatchObject({
        code: c.expectedCode,
        message: c.expectedMsg,
      });
    }
  });

  it('preserves sim/closing params.reason in closeReason, pending rejection, and single onClose callback (F-aba2a72d)', async () => {
    const closeCalls: Array<{ reason: string | undefined; err?: Error }> = [];
    const sent: RpcMessage[] = [];
    const client = new SidecarClient(
      (msg) => {
        sent.push(msg);
        if (msg.method === METHODS.INITIALIZE) client.handle(initOk(msg));
      },
      {
        onClose: (reason, err) => closeCalls.push({ reason, err }),
      },
    );

    await client.initialize();
    const pending = client.snapshot();
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.CLOSING,
      params: { reason: 'refused: maxConnections reached', code: 'MAX_CONNECTIONS' },
    });

    await expect(pending).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
      message: expect.stringContaining('refused: maxConnections reached'),
    });
    expect(client.closeReason).toBe('refused: maxConnections reached');
    expect(closeCalls).toEqual([{ reason: 'refused: maxConnections reached', err: undefined }]);

    // Subsequent transport disconnect must not re-fire onClose or overwrite closeReason
    client.disconnect(new Error('tcp close'));
    expect(client.closeReason).toBe('refused: maxConnections reached');
    expect(closeCalls).toHaveLength(1);

    // Subsequent requests carry the preserved close reason
    await expect(client.request(METHODS.SNAPSHOT)).rejects.toMatchObject({
      code: ERROR_CODES.SESSION_CLOSED,
      message: expect.stringContaining('refused: maxConnections reached'),
    });
  });

  it('catches StateDigestError in noteHash(), routes ingestResult errors to reject(), and guards non-array tick.delta (F-ca91d74a)', async () => {
    const warnings: string[] = [];
    const staleReports: Array<{ tick: number; expected: string; actual: string; kind?: string; code?: string }> = [];
    const { client, replyWith } = loopback({
      onWarning: (w) => warnings.push(w),
      onStale: (r) => staleReports.push(r),
    });
    const hash = stateHash(world);
    const delta = snapshotDelta(world);
    replyWith((msg) => {
      if (msg.method === METHODS.INITIALIZE) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            serverName: 'test',
            engineVersion: '4.1.1-test',
            digest_spec_version: 2,
            capabilities: { preview: true, hashes: true, replay: true, snapshot: true, canonicalHashes: true },
            tick: 0,
          },
        };
      }
      if (msg.method === METHODS.SNAPSHOT) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { tick: 0, hash, snapshotSeq: 1, delta },
        };
      }
      if (msg.method === METHODS.SUBMIT_ACTION) {
        // Introduces a non-ASCII key so canonicalStateHash throws StateDigestError(NON_ASCII_KEY)
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tick: 1,
            hash: 'h1',
            canonicalHash: '00000000000000000000000000000000',
            snapshotSeq: 1,
            events: [],
            delta: [{ op: 'set', path: ['café'], value: 1 }],
          },
        };
      }
      return undefined;
    });

    await client.initialize({ notifications: false, hashes: false, canonicalHashes: true });
    await client.snapshot();

    // Must settle cleanly (not hang or throw out of handle()) and report canonical_error
    await expect(client.request(METHODS.SUBMIT_ACTION, { verb: 'look' })).resolves.toMatchObject({ tick: 1 });
    expect(staleReports).toHaveLength(1);
    expect(staleReports[0]).toMatchObject({
      tick: 1,
      expected: '00000000000000000000000000000000',
      actual: '',
      kind: 'canonical_error',
      code: 'NON_ASCII_KEY',
    });
    expect(warnings.some((w) => w.includes('NON_ASCII_KEY'))).toBe(true);

    // If a host callback inside ingestResult throws, request() rejects instead of hanging forever
    const throwingSent: RpcMessage[] = [];
    const throwingClient = new SidecarClient(
      (msg) => {
        throwingSent.push(msg);
        if (msg.method === METHODS.INITIALIZE) throwingClient.handle(initOk(msg));
        if (msg.method === METHODS.SNAPSHOT) {
          throwingClient.handle({ jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, snapshotSeq: 1, delta } });
        }
      },
      undefined,
      {
        onStale: () => {
          throw new Error('host onStale blew up');
        },
      },
    );
    await throwingClient.initialize({ notifications: false, hashes: true });
    await throwingClient.snapshot();
    const pendingAct = throwingClient.request(METHODS.SUBMIT_ACTION, { verb: 'look' });
    const actId = throwingSent.at(-1)!.id;
    expect(() =>
      throwingClient.handle({
        jsonrpc: '2.0',
        id: actId,
        result: { tick: 2, hash: 'mismatch', snapshotSeq: 1, events: [], delta: [] },
      }),
    ).not.toThrow();
    await expect(pendingAct).rejects.toThrow(/host onStale blew up/);

    // applyTick() must guard non-array tick.delta and never throw out of handle()
    const tickWarnings: string[] = [];
    const { client: tickClient, replyWith: tickReply } = loopback({
      onWarning: (w) => tickWarnings.push(w),
    });
    tickReply((msg) => {
      if (msg.method === METHODS.INITIALIZE) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            serverName: 'test',
            engineVersion: '4.1.1-test',
            digest_spec_version: 2,
            capabilities: { preview: true, hashes: true, replay: true, snapshot: true, canonicalHashes: true },
            tick: 0,
          },
        };
      }
      if (msg.method === METHODS.SNAPSHOT) {
        return { jsonrpc: '2.0', id: msg.id, result: { tick: 0, hash, snapshotSeq: 1, delta } };
      }
      return undefined;
    });
    await tickClient.initialize({ notifications: true, hashes: false, canonicalHashes: true });
    await tickClient.snapshot();
    expect(() =>
      tickClient.handle({
        jsonrpc: '2.0',
        method: NOTIFICATIONS.TICK,
        params: { tick: 2, hash: 'h2', snapshotSeq: 1, events: [], delta: 'not-an-array' },
      }),
    ).not.toThrow();
    expect(() =>
      tickClient.handle({
        jsonrpc: '2.0',
        method: NOTIFICATIONS.TICK,
        params: {
          tick: 3,
          hash: 'h3',
          canonicalHash: '11111111111111111111111111111111',
          snapshotSeq: 1,
          events: [],
          delta: [{ op: 'set', path: ['café'], value: 2 }],
        },
      }),
    ).not.toThrow();
    expect(tickClient.stalenessReports.some((r) => r.kind === 'canonical_error' && r.code === 'NON_ASCII_KEY')).toBe(true);
    expect(tickWarnings.some((w) => w.includes('NON_ASCII_KEY'))).toBe(true);
  });

  it('preserves error.data on rejected RPC errors and uses readable fallback when message is missing/non-string (F-6a7c5608)', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => sent.push(msg), undefined, { requestTimeoutMs: 0 });

    const p1 = client.request(METHODS.SUBMIT_ACTION, { verb: 'look' });
    client.handle({
      jsonrpc: '2.0',
      id: sent.at(-1)!.id,
      error: {
        code: ERROR_CODES.STATE_DIGEST_INVALID,
        message: 'resync needed',
        data: { code: 'RESYNC_REQUIRED', path: '$.entities' },
      },
    });
    await expect(p1).rejects.toMatchObject({
      code: ERROR_CODES.STATE_DIGEST_INVALID,
      message: 'resync needed',
      data: { code: 'RESYNC_REQUIRED', path: '$.entities' },
    });

    const p2 = client.request(METHODS.SNAPSHOT);
    client.handle({
      jsonrpc: '2.0',
      id: sent.at(-1)!.id,
      error: {
        code: ERROR_CODES.SNAPSHOT_TOO_LARGE,
        data: { byteLength: 17_000_000, retry: { omitEventLog: true } },
      },
    });
    await expect(p2).rejects.toMatchObject({
      code: ERROR_CODES.SNAPSHOT_TOO_LARGE,
      message: `JSON-RPC error ${ERROR_CODES.SNAPSHOT_TOO_LARGE}`,
      data: { byteLength: 17_000_000, retry: { omitEventLog: true } },
    });
  });

  it('preserves sim/closing params.code as closeCode and passes it to onClose (F-a45957f0)', async () => {
    const closeCalls: Array<{ reason: string | undefined; err: Error | undefined; code: string | undefined }> = [];
    const client = new SidecarClient(
      (msg) => {
        if (msg.method === METHODS.INITIALIZE) client.handle(initOk(msg));
      },
      {
        onClose: (reason, err, code) => closeCalls.push({ reason, err, code }),
      },
    );
    await client.initialize();
    client.handle({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.CLOSING,
      params: { code: 'HANDSHAKE_TIMEOUT', reason: 'handshake timed out' },
    });

    expect(client.closeCode).toBe('HANDSHAKE_TIMEOUT');
    expect(client.closeReason).toBe('handshake timed out');
    expect(closeCalls).toEqual([{ reason: 'handshake timed out', err: undefined, code: 'HANDSHAKE_TIMEOUT' }]);
  });

  it('exposes hasBaseline, isSnapshotInFlight, appliedSnapshotSeq and validates snapshot() result shape (F-be4d9a66)', async () => {
    const sent: RpcMessage[] = [];
    const client = new SidecarClient((msg) => {
      sent.push(msg);
      if (msg.method === METHODS.INITIALIZE) client.handle(initOk(msg));
    });
    await client.initialize();
    expect(client.hasBaseline).toBe(false);
    expect(client.isSnapshotInFlight).toBe(false);
    expect(client.appliedSnapshotSeq).toBe(0);

    const pBad = client.snapshot();
    expect(client.isSnapshotInFlight).toBe(true);
    client.handle({ jsonrpc: '2.0', id: sent.at(-1)!.id, result: null });
    await expect(pBad).rejects.toThrow(/invalid snapshot response.*null/i);
    expect(client.isSnapshotInFlight).toBe(false);
    expect(client.hasBaseline).toBe(false);

    const pOk = client.snapshot();
    expect(client.isSnapshotInFlight).toBe(true);
    client.handle({
      jsonrpc: '2.0',
      id: sent.at(-1)!.id,
      result: { tick: 2, hash: stateHash(world), snapshotSeq: 4, delta: snapshotDelta(world) },
    });
    await pOk;
    expect(client.isSnapshotInFlight).toBe(false);
    expect(client.hasBaseline).toBe(true);
    expect(client.appliedSnapshotSeq).toBe(4);
  });
});

