// framing.ts — Content-Length framed JSON-RPC over any duplex byte stream.
//
// LSP's framing, chosen because it is unambiguous over a byte stream (a JSON
// document can contain newlines; a length prefix cannot be confused by content)
// and because every client ecosystem already has a reader for it. The Godot
// attach kit (`packages/sidecar/gdscript/framing.gd`) reimplements these same
// resync rules; shared vectors live in `gdscript/fixtures/split-frames.json`.
//
// ⚠ TRANSPORT-AGNOSTIC ON PURPOSE. This module knows about `Readable`/`Writable`
// and nothing else — not stdio, not sockets. DAP makes launch (spawn over stdio)
// and attach (connect to a running process) both first-class, and C1 was asked
// to design attach INTO the framing even where v1 only ships launch. That design
// is this: a socket implementation supplies a different pair of streams to the
// same constructor. There is nothing here to rewrite for it, which is the test
// of whether "designed in" meant anything.

/** The minimum surface this module needs from a readable byte stream. */
export interface ByteReadable {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  off?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off?(event: 'end', listener: () => void): unknown;
  removeListener?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  removeListener?(event: 'end', listener: () => void): unknown;
  /** Present on Node streams; used to stop stdin after an orderly shutdown. */
  pause?(): unknown;
}

/** The minimum surface this module needs from a writable byte stream. */
export interface ByteWritable {
  write(chunk: string): unknown;
}

/** A framed JSON-RPC message — request, response, or notification. */
export type RpcMessage = Record<string, unknown>;

export type FramingErrorKind = 'malformed-header' | 'bad-length' | 'parse-error' | 'oversize';

export type FramingError = {
  kind: FramingErrorKind;
  detail: string;
  /** True when a declared Content-Length exceeded MAX_MESSAGE_BYTES and the reader entered discard mode. */
  oversizeBody?: boolean;
};

/**
 * Hard ceiling on one message, so a hostile or broken peer cannot make the
 * process buffer without bound. 16 MiB is far above any real snapshot and far
 * below anything that threatens the process.
 */
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/**
 * Hard ceiling on the header block preceding `\r\n\r\n` (8 KiB). Prevents a
 * peer that never terminates headers from holding up to `MAX_MESSAGE_BYTES`
 * per connection slot before rejection (F-3c5ffd9f).
 */
export const MAX_HEADER_BYTES = 8 * 1024;

/**
 * Thrown when {@link encodeMessage} would emit a frame the peer's
 * {@link MessageReader} refuses (`Content-Length > MAX_MESSAGE_BYTES`).
 * The transport must not write the frame; fail the RPC instead.
 */
export class MessageTooLargeError extends Error {
  readonly code = 'SNAPSHOT_TOO_LARGE';
  readonly byteLength: number;
  constructor(byteLength: number) {
    super(
      `encoded message is ${byteLength} bytes; ceiling is ${MAX_MESSAGE_BYTES}. ` +
        'Refusing to write a frame the peer cannot parse. ' +
        'Retry snapshot with omitEventLog: true (clients already have replay for presentation), ' +
        'or pass collections: [\'entities\',\'zones\',...] to window the resync.',
    );
    this.name = 'MessageTooLargeError';
    this.byteLength = byteLength;
  }
}

/** Encode one message with its Content-Length header. */
export function encodeMessage(message: RpcMessage): string {
  const body = JSON.stringify(message);
  // Byte length, not character length — a multi-byte character would otherwise
  // under-declare the frame and desynchronise the reader permanently.
  const length = Buffer.byteLength(body, 'utf-8');
  if (length > MAX_MESSAGE_BYTES) {
    throw new MessageTooLargeError(length);
  }
  return `Content-Length: ${length}\r\n\r\n${body}`;
}

const CONTENT_LENGTH_PREFIX = 'content-length:';

type ParsedHeader =
  | { ok: true; length: number }
  | {
      ok: false;
      kind: 'malformed-header' | 'bad-length';
      detail: string;
      oversizeLength?: number;
      oversizeBody?: boolean;
    };

function parseContentLength(header: string): ParsedHeader {
  const lines = header.split('\r\n');
  let found: number | null = null;
  for (const line of lines) {
    if (!/^content-length:/i.test(line)) continue;
    if (found !== null) {
      return {
        ok: false,
        kind: 'malformed-header',
        detail: 'duplicate Content-Length header',
      };
    }
    const match = /^content-length:\s*(\d+)$/i.exec(line);
    if (!match) {
      return {
        ok: false,
        kind: 'bad-length',
        detail: `invalid Content-Length header: ${JSON.stringify(line)}`,
      };
    }
    const rawDigits = match[1];
    const normalizedDigits = rawDigits.replace(/^0+/, '') || '0';
    if (normalizedDigits.length > 15) {
      return {
        ok: false,
        kind: 'bad-length',
        detail: `Content-Length ${rawDigits} is out of range`,
        oversizeLength: Number.MAX_SAFE_INTEGER,
        oversizeBody: true,
      };
    }
    const length = Number(normalizedDigits);
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) {
      const oversize = Number.isSafeInteger(length) && length > MAX_MESSAGE_BYTES;
      return {
        ok: false,
        kind: 'bad-length',
        detail: `Content-Length ${rawDigits} is out of range`,
        ...(oversize ? { oversizeLength: length, oversizeBody: true } : {}),
      };
    }
    found = length;
  }
  if (found === null) {
    return {
      ok: false,
      kind: 'malformed-header',
      detail: `no Content-Length in header: ${JSON.stringify(header)}`,
    };
  }
  return { ok: true, length: found };
}

/**
 * Trim a subarray slice into a fresh Buffer when its backing ArrayBuffer is
 * significantly larger than the retained remainder, preventing large incoming
 * allocations from being pinned in memory by a small trailing slice (F-79f618cd).
 */
function trimRemainder(parent: Buffer, start: number): Buffer {
  const rest = parent.subarray(start);
  if (rest.length === 0) return Buffer.alloc(0);
  if (parent.buffer.byteLength > Math.max(4096, rest.length * 4)) {
    return Buffer.from(rest);
  }
  return rest;
}

/**
 * Incremental reader. Feed it bytes; it emits whole messages.
 *
 * Deliberately a class with an explicit chunk queue rather than a stream
 * transform: the conformance harness drives it directly with byte slices to
 * prove that a message split across arbitrary chunk boundaries still arrives
 * intact, without O(N^2) buffer concatenation (F-79f618cd).
 */
export class MessageReader {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private expectedBodyLength: number | null = null;
  private discardRemaining = 0;
  private discardJustStarted = false;
  private headerScanChunkIdx = 0;
  private headerScanByteIdx = 0;
  private headerScanTotal = 0;
  private headerScanState = 0;

  constructor(
    private readonly onMessage: (msg: RpcMessage) => void,
    private readonly onError: (err: FramingError) => void,
  ) {}

  /** Feed bytes. Any number of whole messages may come out; possibly none. */
  push(chunk: Buffer | string): void {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.bufferedBytes += bytes.length;
    this.drain();
  }

  private resetHeaderScan(): void {
    this.headerScanChunkIdx = 0;
    this.headerScanByteIdx = 0;
    this.headerScanTotal = 0;
    this.headerScanState = 0;
  }

  private clearBuffer(): void {
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    this.expectedBodyLength = null;
    this.resetHeaderScan();
  }

  /**
   * Incrementally scan queued chunks for `\r\n\r\n` using a 4-state automaton
   * (O(1) per byte, zero copies). Returns:
   *  - `>= 0`: byte offset of `\r\n\r\n` (header byte length)
   *  - `-1`: not found yet (within `MAX_HEADER_BYTES`)
   *  - `-2`: header exceeded `MAX_HEADER_BYTES` without a terminator
   */
  private findHeaderEnd(): number {
    while (this.headerScanChunkIdx < this.chunks.length) {
      const chunk = this.chunks[this.headerScanChunkIdx];
      while (this.headerScanByteIdx < chunk.length) {
        const b = chunk[this.headerScanByteIdx++];
        this.headerScanTotal += 1;
        if (this.headerScanState === 0) {
          if (b === 13) this.headerScanState = 1;
        } else if (this.headerScanState === 1) {
          if (b === 10) this.headerScanState = 2;
          else if (b === 13) this.headerScanState = 1;
          else this.headerScanState = 0;
        } else if (this.headerScanState === 2) {
          if (b === 13) this.headerScanState = 3;
          else this.headerScanState = 0;
        } else if (this.headerScanState === 3) {
          if (b === 10) {
            const headerEnd = this.headerScanTotal - 4;
            return headerEnd > MAX_HEADER_BYTES ? -2 : headerEnd;
          }
          if (b === 13) this.headerScanState = 1;
          else this.headerScanState = 0;
        }
        if (this.headerScanTotal >= MAX_HEADER_BYTES + 4) {
          return -2;
        }
      }
      this.headerScanChunkIdx += 1;
      this.headerScanByteIdx = 0;
    }
    return this.bufferedBytes >= MAX_HEADER_BYTES + 4 ? -2 : -1;
  }

  private peekPrefix(maxLen: number): Buffer {
    const len = Math.min(maxLen, this.bufferedBytes);
    if (len === 0) return Buffer.alloc(0);
    if (this.chunks[0].length >= len) {
      return this.chunks[0].subarray(0, len);
    }
    const parts: Buffer[] = [];
    let remaining = len;
    for (const c of this.chunks) {
      if (remaining <= 0) break;
      if (c.length <= remaining) {
        parts.push(c);
        remaining -= c.length;
      } else {
        parts.push(c.subarray(0, remaining));
        remaining = 0;
      }
    }
    return Buffer.concat(parts, len);
  }

  private takeBytes(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first.length === n) {
      this.chunks.shift();
      this.bufferedBytes -= n;
      return first;
    }
    if (first.length > n) {
      const out = first.subarray(0, n);
      this.chunks[0] = trimRemainder(first, n);
      this.bufferedBytes -= n;
      return out;
    }
    const parts: Buffer[] = [];
    let remaining = n;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= remaining) {
        this.chunks.shift();
        parts.push(head);
        remaining -= head.length;
      } else {
        parts.push(head.subarray(0, remaining));
        this.chunks[0] = trimRemainder(head, remaining);
        remaining = 0;
      }
    }
    this.bufferedBytes -= n;
    return Buffer.concat(parts, n);
  }

  private dropBytes(maxBytes: number): number {
    let dropped = 0;
    let remaining = maxBytes;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      if (head.length <= remaining) {
        this.chunks.shift();
        this.bufferedBytes -= head.length;
        remaining -= head.length;
        dropped += head.length;
      } else {
        this.chunks[0] = trimRemainder(head, remaining);
        this.bufferedBytes -= remaining;
        dropped += remaining;
        remaining = 0;
      }
    }
    return dropped;
  }

  private drain(): void {
    // Loop rather than recurse: a batch of 10k messages in one chunk must not
    // grow the stack.
    for (;;) {
      if (this.discardRemaining > 0) {
        if (this.discardJustStarted) {
          if (this.bufferedBytes === 0) return;
          const prefixLen = Math.min(this.bufferedBytes, CONTENT_LENGTH_PREFIX.length);
          const prefix = this.peekPrefix(prefixLen).toString('latin1').toLowerCase();
          if (CONTENT_LENGTH_PREFIX.startsWith(prefix)) {
            if (prefixLen < CONTENT_LENGTH_PREFIX.length) return;
            // Peer resynchronised directly with a new Content-Length header
            // rather than sending an oversized body.
            this.discardRemaining = 0;
            this.discardJustStarted = false;
            this.resetHeaderScan();
            continue;
          }
          this.discardJustStarted = false;
        }
        const dropped = this.dropBytes(this.discardRemaining);
        this.discardRemaining -= dropped;
        if (this.discardRemaining > 0) return;
        this.resetHeaderScan();
        continue;
      }

      if (this.expectedBodyLength === null) {
        const headerEnd = this.findHeaderEnd();
        if (headerEnd === -1) return;
        if (headerEnd === -2) {
          this.onError({
            kind: 'oversize',
            detail: `header exceeded ${MAX_HEADER_BYTES} bytes without a terminator`,
          });
          this.clearBuffer();
          return;
        }

        const headerBuf = this.takeBytes(headerEnd + 4);
        this.resetHeaderScan();
        const header = headerBuf.subarray(0, headerEnd).toString('utf-8');
        const parsedHeader = parseContentLength(header);
        if (!parsedHeader.ok) {
          const oversizeBody = Boolean(parsedHeader.oversizeBody) || parsedHeader.oversizeLength !== undefined;
          this.onError({
            kind: parsedHeader.kind,
            detail: parsedHeader.detail,
            ...(oversizeBody ? { oversizeBody: true } : {}),
          });
          if (parsedHeader.oversizeLength !== undefined) {
            this.discardRemaining = parsedHeader.oversizeLength;
            this.discardJustStarted = true;
          }
          continue;
        }
        this.expectedBodyLength = parsedHeader.length;
      }

      if (this.bufferedBytes < this.expectedBodyLength) return; // wait for more bytes

      const bodyLength = this.expectedBodyLength;
      this.expectedBodyLength = null;
      const body = this.takeBytes(bodyLength).toString('utf-8');
      this.resetHeaderScan();

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        this.onError({ kind: 'parse-error', detail: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.onError({ kind: 'parse-error', detail: 'message body must be a JSON object' });
        continue;
      }
      this.onMessage(parsed as RpcMessage);
    }
  }
}

/**
 * Bind a reader/writer pair to a duplex stream. The one place a transport is
 * named — and it takes the streams as arguments, so stdio and a socket differ
 * only in what is passed here.
 */
export function attachFraming(
  input: ByteReadable,
  output: ByteWritable,
  onMessage: (msg: RpcMessage) => void,
  onError: (err: FramingError) => void,
  onEnd?: () => void,
): { send: (msg: RpcMessage) => void; detach: () => void } {
  let detached = false;
  const reader = new MessageReader(
    (msg) => {
      if (!detached) onMessage(msg);
    },
    (err) => {
      if (!detached) onError(err);
    },
  );
  const onData = (chunk: Buffer | string): void => {
    if (!detached) reader.push(chunk);
  };
  const handleEnd = (): void => {
    if (!detached) onEnd?.();
  };
  input.on('data', onData);
  input.on('end', handleEnd);
  const detach = (): void => {
    if (detached) return;
    detached = true;
    input.off?.('data', onData);
    input.off?.('end', handleEnd);
    if (!input.off) {
      input.removeListener?.('data', onData);
      input.removeListener?.('end', handleEnd);
    }
  };
  return {
    send: (msg) => output.write(encodeMessage(msg)),
    detach,
  };
}
