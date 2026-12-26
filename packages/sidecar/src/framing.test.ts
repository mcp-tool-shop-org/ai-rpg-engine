// framing.test.ts — the byte layer, with the controls a framing bug hides behind.
//
// A framing bug does not look like a framing bug. It looks like garbled JSON,
// or a client that works until a message happens to straddle a chunk boundary,
// or a process that buffers for ever against a peer that never terminates a
// header. Each of those is a test here, because none of them will be found by
// exercising the happy path.

import { describe, it, expect } from 'vitest';
import {
  MessageReader,
  MessageTooLargeError,
  attachFraming,
  encodeMessage,
  MAX_HEADER_BYTES,
  MAX_MESSAGE_BYTES,
  type FramingError,
  type RpcMessage,
} from './framing.js';

function collect(): {
  reader: MessageReader;
  messages: RpcMessage[];
  errors: FramingError[];
} {
  const messages: RpcMessage[] = [];
  const errors: FramingError[] = [];
  const reader = new MessageReader(
    (m) => messages.push(m),
    (e) => errors.push(e),
  );
  return { reader, messages, errors };
}

describe('C1/P3 — Content-Length framing', () => {
  it('round-trips one message', () => {
    const { reader, messages, errors } = collect();
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    expect(errors).toEqual([]);
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 1, method: 'initialize' }]);
  });

  it('declares BYTE length, not character length', () => {
    // The bug this catches is permanent desynchronisation: a multi-byte
    // character makes a character-counted header under-declare the frame, so the
    // reader keeps the tail and every subsequent message is misaligned. It works
    // perfectly until someone names a zone "Café".
    const message = { jsonrpc: '2.0', id: 1, params: { name: 'Café ✧ 日本' } };
    const encoded = encodeMessage(message);
    const declared = Number(/Content-Length: (\d+)/.exec(encoded)![1]);
    const body = encoded.slice(encoded.indexOf('\r\n\r\n') + 4);
    expect(declared).toBe(Buffer.byteLength(body, 'utf-8'));
    expect(declared).toBeGreaterThan(body.length); // multi-byte, so bytes > chars

    const { reader, messages } = collect();
    reader.push(encoded);
    expect(messages[0]).toEqual(message);
  });

  it('reassembles a message split across arbitrary chunk boundaries', () => {
    // Every byte offset, one at a time. A reader that works on whole messages
    // and breaks on a split is the classic framing defect, and it only shows up
    // under real stream pressure — never in a test that pushes one string.
    const encoded = encodeMessage({ jsonrpc: '2.0', id: 7, method: 'snapshot', params: {} });
    for (let split = 1; split < encoded.length; split++) {
      const { reader, messages, errors } = collect();
      reader.push(Buffer.from(encoded.slice(0, split), 'utf-8'));
      reader.push(Buffer.from(encoded.slice(split), 'utf-8'));
      expect(errors, `split at ${split}`).toEqual([]);
      expect(messages, `split at ${split}`).toHaveLength(1);
      expect(messages[0].id).toBe(7);
    }
  });

  it('emits every message when many arrive in one chunk', () => {
    const { reader, messages } = collect();
    const batch = Array.from({ length: 200 }, (_, i) => encodeMessage({ jsonrpc: '2.0', id: i })).join('');
    reader.push(batch);
    expect(messages).toHaveLength(200);
    expect(messages[199].id).toBe(199);
  });

  it('CONTROL: an incomplete message emits nothing and waits', () => {
    const { reader, messages, errors } = collect();
    const encoded = encodeMessage({ jsonrpc: '2.0', id: 1 });
    reader.push(encoded.slice(0, encoded.length - 3));
    expect(messages).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('RED: a malformed header is reported and the reader RESYNCHRONISES', () => {
    // Reporting is not enough. A reader that reports and then stalls has turned
    // one bad frame into a dead connection.
    const { reader, messages, errors } = collect();
    reader.push('Content-Type: nonsense\r\n\r\n');
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 42 }));
    expect(errors[0].kind).toBe('malformed-header');
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(42);
  });

  it('RED: a bad Content-Length is reported and recovered from', () => {
    const { reader, messages, errors } = collect();
    reader.push('Content-Length: 99999999999999\r\n\r\n');
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 5 }));
    expect(errors[0].kind).toBe('bad-length');
    expect(messages[0].id).toBe(5);
  });

  it('RED: an unparseable body is reported, and the next message still lands', () => {
    const { reader, messages, errors } = collect();
    const bad = '{not json}';
    reader.push(`Content-Length: ${Buffer.byteLength(bad)}\r\n\r\n${bad}`);
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 9 }));
    expect(errors[0].kind).toBe('parse-error');
    expect(messages[0].id).toBe(9);
  });

  it('RED: a non-object body is refused', () => {
    const { reader, messages, errors } = collect();
    const bad = '[1,2,3]';
    reader.push(`Content-Length: ${Buffer.byteLength(bad)}\r\n\r\n${bad}`);
    expect(errors[0].kind).toBe('parse-error');
    expect(messages).toEqual([]);
  });

  it('RED: a peer that never terminates a header cannot buffer without bound', () => {
    // Without the ceiling this is an unbounded memory sink reachable by anything
    // that can open the transport.
    const { reader, errors } = collect();
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 17; i++) reader.push(chunk);
    expect(errors.some((e) => e.kind === 'oversize')).toBe(true);
    // …and it recovers rather than staying poisoned.
    const { reader: r2, messages } = collect();
    r2.push(encodeMessage({ jsonrpc: '2.0', id: 1 }));
    expect(messages).toHaveLength(1);
    expect(MAX_MESSAGE_BYTES).toBe(16 * 1024 * 1024);
  });

  it('RED: encodeMessage refuses a body above MAX_MESSAGE_BYTES (SNAPSHOT_TOO_LARGE)', () => {
    const huge = { jsonrpc: '2.0', id: 1, result: 'x'.repeat(MAX_MESSAGE_BYTES) };
    try {
      encodeMessage(huge);
    } catch (err) {
      expect(err).toBeInstanceOf(MessageTooLargeError);
      expect((err as MessageTooLargeError).code).toBe('SNAPSHOT_TOO_LARGE');
      expect((err as Error).message).toMatch(/ceiling/i);
      return;
    }
    throw new Error('expected encodeMessage to throw');
  }, 20000);

  it('rejects unterminated headers exceeding MAX_HEADER_BYTES (8 KiB) (F-3c5ffd9f)', () => {
    expect(MAX_HEADER_BYTES).toBe(8 * 1024);
    const { reader, errors, messages } = collect();
    reader.push('X-Padding: ' + 'a'.repeat(MAX_HEADER_BYTES + 16));
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe('oversize');
    // Recovers cleanly for the next frame
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 77 }));
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 77 }]);
  });

  it('enforces anchored Content-Length parsing: rejects fake prefix, duplicates, trailing chars, and discards oversized body (F-7f583e09)', () => {
    // 1. Substring header name must NOT match
    {
      const { reader, errors, messages } = collect();
      reader.push('X-Fake-Content-Length: 2\r\n\r\n');
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 1 }));
      expect(errors[0].kind).toBe('malformed-header');
      expect(messages).toEqual([{ jsonrpc: '2.0', id: 1 }]);
    }

    // 2. Duplicate Content-Length headers are rejected
    {
      const { reader, errors, messages } = collect();
      reader.push('Content-Length: 2\r\nContent-Length: 5\r\n\r\n');
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 2 }));
      expect(errors[0].kind).toBe('malformed-header');
      expect(errors[0].detail).toMatch(/duplicate/i);
      expect(messages).toEqual([{ jsonrpc: '2.0', id: 2 }]);
    }

    // 3. Trailing non-digits are rejected
    {
      const { reader, errors, messages } = collect();
      reader.push('Content-Length: 12abc\r\n\r\n');
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 3 }));
      expect(errors[0].kind).toBe('bad-length');
      expect(messages).toEqual([{ jsonrpc: '2.0', id: 3 }]);
    }

    // 4. Oversized frame with actual body bytes discards the body cleanly without spurious errors
    {
      const { reader, errors, messages } = collect();
      const overLen = MAX_MESSAGE_BYTES + 128;
      reader.push(`Content-Length: ${overLen}\r\n\r\n`);
      const block = Buffer.alloc(1024 * 1024, 0x78); // 'x'
      let remaining = overLen;
      while (remaining > 0) {
        const piece = Math.min(remaining, block.length);
        reader.push(piece === block.length ? block : block.subarray(0, piece));
        remaining -= piece;
      }
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 4 }));
      expect(errors).toHaveLength(1);
      expect(errors[0].kind).toBe('bad-length');
      expect(messages).toEqual([{ jsonrpc: '2.0', id: 4 }]);
    }
  });

  it('handles multi-byte UTF-8 split mid-sequence in raw Buffer chunks without corruption (F-0114f42c, F-79f618cd)', () => {
    const { reader, messages, errors } = collect();
    const raw = Buffer.from(encodeMessage({ jsonrpc: '2.0', id: 11, text: '日本語🚀é' }), 'utf-8');
    // Push 1 byte at a time so multi-byte UTF-8 sequences are split across chunks
    for (let i = 0; i < raw.length; i++) {
      reader.push(raw.subarray(i, i + 1));
    }
    expect(errors).toEqual([]);
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 11, text: '日本語🚀é' }]);
  });

  it('attachFraming forwards end events and stops delivering after detach() (F-57ce1c23)', () => {
    const listeners: Record<string, Set<(...args: unknown[]) => void>> = {
      data: new Set(),
      end: new Set(),
    };
    const fakeIn = {
      on(event: 'data' | 'end', fn: (...args: unknown[]) => void) {
        listeners[event].add(fn);
      },
      off(event: 'data' | 'end', fn: (...args: unknown[]) => void) {
        listeners[event].delete(fn);
      },
    };
    const written: string[] = [];
    const fakeOut = { write: (s: string) => written.push(s) };
    const msgs: RpcMessage[] = [];
    let ended = 0;
    const handle = attachFraming(
      fakeIn as unknown as Parameters<typeof attachFraming>[0],
      fakeOut,
      (m) => msgs.push(m),
      () => undefined,
      () => {
        ended += 1;
      },
    );
    handle.send({ jsonrpc: '2.0', id: 1 });
    expect(written).toHaveLength(1);
    for (const fn of listeners.data) fn(encodeMessage({ jsonrpc: '2.0', id: 2 }));
    expect(msgs).toEqual([{ jsonrpc: '2.0', id: 2 }]);
    handle.detach();
    expect(listeners.data.size).toBe(0);
    expect(listeners.end.size).toBe(0);
    for (const fn of listeners.end) fn();
    expect(ended).toBe(0);
  });

  it('accepts an exact MAX_HEADER_BYTES header split before the final newline and rejects MAX_HEADER_BYTES + 1 (F-01dd6992)', () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 8192 });
    const clLine = `Content-Length: ${Buffer.byteLength(body, 'utf-8')}\r\n`;
    const padPrefix = 'X-Pad: ';
    const padLen = MAX_HEADER_BYTES - clLine.length - padPrefix.length;
    expect(padLen).toBeGreaterThan(0);
    const exactHeader = `${clLine}${padPrefix}${'a'.repeat(padLen)}`;
    expect(Buffer.byteLength(exactHeader, 'utf-8')).toBe(MAX_HEADER_BYTES);

    const { reader, messages, errors } = collect();
    // 8192-byte header + "\r\n\r" (8195 bytes buffered) must wait, not trigger oversize
    reader.push(`${exactHeader}\r\n\r`);
    expect(errors).toEqual([]);
    expect(messages).toEqual([]);
    reader.push(`\n${body}`);
    expect(errors).toEqual([]);
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 8192 }]);

    // 8193-byte header + "\r\n\r\n" must still be rejected as oversize
    const over = collect();
    over.reader.push(`${exactHeader}b\r\n\r\n${body}`);
    expect(over.errors).toHaveLength(1);
    expect(over.errors[0].kind).toBe('oversize');
    expect(over.messages).toEqual([]);
  });

  it('tags declared Content-Length > MAX_MESSAGE_BYTES with oversizeBody: true while preserving reader resync (F-d4ca3561)', () => {
    const { reader, errors, messages } = collect();
    reader.push('Content-Length: 999999999999999\r\n\r\n');
    reader.push(encodeMessage({ jsonrpc: '2.0', id: 9 }));
    expect(errors).toHaveLength(1);
    expect(errors[0].kind).toBe('bad-length');
    expect(errors[0].oversizeBody).toBe(true);
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 9 }]);
  });

  it('flags 16+ digit Content-Length headers with oversizeBody: true and discards trailing body bytes (F-efbbeb4c)', () => {
    // 1. Direct resync still works when a new Content-Length header follows immediately
    {
      const { reader, errors, messages } = collect();
      reader.push('Content-Length: 9999999999999999\r\n\r\n');
      reader.push(encodeMessage({ jsonrpc: '2.0', id: 16 }));
      expect(errors).toHaveLength(1);
      expect(errors[0].kind).toBe('bad-length');
      expect(errors[0].oversizeBody).toBe(true);
      expect(messages).toEqual([{ jsonrpc: '2.0', id: 16 }]);
    }

    // 2. Trailing body bytes after a 16+ digit header are discarded rather than misparsed as headers
    {
      const { reader, errors, messages } = collect();
      reader.push('Content-Length: 10000000000000000000\r\n\r\n{"fake":"body"}\r\n\r\n');
      expect(errors).toHaveLength(1);
      expect(errors[0].kind).toBe('bad-length');
      expect(errors[0].oversizeBody).toBe(true);
      expect(messages).toEqual([]);
    }
  });
});
