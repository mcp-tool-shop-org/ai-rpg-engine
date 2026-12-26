// stdio.test.ts — launch-transport teardown. Protocol lives in server.test.ts.

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createTestEngine } from '@ai-rpg-engine/core';
import { startStdioServer } from './stdio.js';
import { attachedServerCount } from './server.js';
import {
  MessageReader,
  encodeMessage,
  type ByteReadable,
  type ByteWritable,
  type RpcMessage,
} from './framing.js';
import { METHODS, NOTIFICATIONS } from './protocol.js';

function stubEngine(): unknown {
  return {
    world: { tick: 0, locationId: 'nowhere', eventLog: [] as unknown[] },
    store: { tick: 0 },
    submitAction: () => [],
    shutdown: () => {},
    moduleManager: { getModules: () => [] },
  };
}

function livingEngine() {
  return createTestEngine({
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
}

function stdioPipe(): {
  input: ByteReadable;
  output: ByteWritable;
  push: (msg: RpcMessage) => void;
  replies: () => RpcMessage[];
} {
  let onData: ((chunk: Buffer | string) => void) | undefined;
  const chunks: string[] = [];
  const input: ByteReadable = {
    on(event, listener) {
      if (event === 'data') onData = listener;
      return input;
    },
  };
  const output: ByteWritable = { write: (c) => chunks.push(c) };
  return {
    input,
    output,
    push(msg) {
      onData?.(encodeMessage(msg));
    },
    replies() {
      const messages: RpcMessage[] = [];
      const reader = new MessageReader(
        (m) => messages.push(m),
        () => undefined,
      );
      reader.push(chunks.join(''));
      return messages;
    },
  };
}

describe('F-009da546 — shutdown pauses stdin', () => {
  it('pauses the input stream after a successful shutdown', () => {
    let paused = 0;
    let onData: ((chunk: Buffer | string) => void) | undefined;
    const input: ByteReadable = {
      on(event, listener) {
        if (event === 'data') onData = listener;
        return input;
      },
      pause() {
        paused += 1;
      },
    };
    const chunks: string[] = [];
    const output: ByteWritable = { write: (c) => chunks.push(c) };

    startStdioServer({ engine: stubEngine() as never, engineVersion: '3.8.0-test' }, input, output);
    onData?.(encodeMessage({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} }));
    onData?.(encodeMessage({ jsonrpc: '2.0', id: 2, method: METHODS.SHUTDOWN, params: {} }));

    expect(paused).toBeGreaterThan(0);
    expect(chunks.join('')).toContain(NOTIFICATIONS.CLOSING);
  });
});

describe('F-5a967dc1 — omitted advanceRound defaults to Engine.advanceRound(1)', () => {
  it('startStdioServer({ engine, engineVersion }) ADVANCE 1 runs and tick moves', () => {
    const engine = livingEngine();
    const tickBefore = engine.store.tick;
    const pipe = stdioPipe();
    startStdioServer({ engine, engineVersion: '3.8.0-test' }, pipe.input, pipe.output);
    pipe.push({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    pipe.push({ jsonrpc: '2.0', id: 2, method: METHODS.ADVANCE, params: { rounds: 1 } });

    const reply = pipe.replies().find((m) => m.id === 2);
    expect(reply?.error).toBeUndefined();
    expect((reply?.result as { tick?: number } | undefined)?.tick).toBe(tickBefore + 1);
    expect(engine.store.tick).toBe(tickBefore + 1);
  });

  it('a host-supplied advanceRound callback still wins over the default', () => {
    const engine = livingEngine();
    const tickBefore = engine.store.tick;
    let hostCalls = 0;
    const pipe = stdioPipe();
    startStdioServer(
      {
        engine,
        engineVersion: '3.8.0-test',
        advanceRound: () => {
          hostCalls += 1;
        },
      },
      pipe.input,
      pipe.output,
    );
    pipe.push({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} });
    pipe.push({ jsonrpc: '2.0', id: 2, method: METHODS.ADVANCE, params: { rounds: 1 } });

    const reply = pipe.replies().find((m) => m.id === 2);
    expect(reply?.error).toBeUndefined();
    expect(hostCalls).toBe(1);
    expect(engine.store.tick).toBe(tickBefore);
  });
});

describe('F-095bf4c1 — startStdioServer lifecycle, EPIPE safety, trailing frame fence, and detach handle', () => {
  it('detaches server on stdin end/close and via returned detach() handle', () => {
    const engine = livingEngine();
    const input = new EventEmitter() as unknown as ByteReadable & EventEmitter;
    const output = new EventEmitter() as unknown as ByteWritable & EventEmitter;
    output.write = () => true;

    const handle = startStdioServer({ engine, engineVersion: '4.1.1-test' }, input, output);
    expect(attachedServerCount(engine)).toBe(1);

    input.emit('end');
    expect(attachedServerCount(engine)).toBe(0);
    expect(handle.server.isClosed).toBe(true);
    expect(input.listenerCount('data')).toBe(0);
    expect(output.listenerCount('error')).toBe(0);

    // Explicit detach() works identically on a fresh session
    const input2 = new EventEmitter() as unknown as ByteReadable & EventEmitter;
    const output2 = new EventEmitter() as unknown as ByteWritable & EventEmitter;
    output2.write = () => true;
    const handle2 = startStdioServer({ engine, engineVersion: '4.1.1-test' }, input2, output2);
    expect(attachedServerCount(engine)).toBe(1);
    handle2.detach();
    expect(attachedServerCount(engine)).toBe(0);
    expect(input2.listenerCount('data')).toBe(0);
  });

  it('catches input/output error events (including EPIPE) and logs to stderr without writing to stdout', () => {
    const engine = livingEngine();
    const input = new EventEmitter() as unknown as ByteReadable & EventEmitter;
    const stdoutWrites: string[] = [];
    const output = new EventEmitter() as unknown as ByteWritable & EventEmitter;
    output.write = (chunk: string) => {
      stdoutWrites.push(chunk);
      return true;
    };

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write);
    try {
      startStdioServer({ engine, engineVersion: '4.1.1-test' }, input, output);
      expect(() => output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
      expect(attachedServerCount(engine)).toBe(0);
      expect(stdoutWrites).toEqual([]);
      expect(stderrLines.some((l) => l.includes('EPIPE'))).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('ignores trailing frames in the same chunk after SHUTDOWN', () => {
    const engine = livingEngine();
    const tickBefore = engine.store.tick;
    const chunks: string[] = [];
    const input = new EventEmitter() as unknown as ByteReadable & EventEmitter;
    const output: ByteWritable = { write: (c) => chunks.push(c) };
    startStdioServer({ engine, engineVersion: '4.1.1-test' }, input, output);

    const combined =
      encodeMessage({ jsonrpc: '2.0', id: 1, method: METHODS.INITIALIZE, params: {} }) +
      encodeMessage({ jsonrpc: '2.0', id: 2, method: METHODS.SHUTDOWN, params: {} }) +
      encodeMessage({ jsonrpc: '2.0', id: 3, method: METHODS.ADVANCE, params: { rounds: 1 } });
    input.emit('data', combined);

    expect(engine.store.tick).toBe(tickBefore);
    const messages: RpcMessage[] = [];
    const reader = new MessageReader((m) => messages.push(m), () => undefined);
    reader.push(chunks.join(''));
    expect(messages.some((m) => m.id === 2)).toBe(true);
    expect(messages.some((m) => m.id === 3)).toBe(false);
  });
});
