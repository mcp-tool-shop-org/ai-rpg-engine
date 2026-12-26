// stdio.ts — LAUNCH transport: the sim as a spawned child process.
//
// DAP makes launch and attach both first-class. C1 ships launch and DESIGNS
// attach in, and this file is the evidence that the design is real rather than a
// promise: it is the only module in the package that names stdio, it is ~40
// lines, and every one of them is stream plumbing. `SidecarServer` and
// `attachFraming` take their streams as arguments, so a socket server is the
// same two calls with a different pair of streams — no protocol change, no
// serializer change, no server change.
//
// One rule that is easy to get wrong and fatal when you do: NOTHING may write to
// stdout except framed protocol messages. A stray console.log corrupts the frame
// stream and the client desynchronises permanently, with a symptom (garbled JSON)
// that looks nothing like the cause. Diagnostics go to stderr.

import type { ByteReadable, ByteWritable, RpcMessage } from './framing.js';
import { MessageReader, encodeMessage } from './framing.js';
import { SidecarServer, type SidecarServerOptions } from './server.js';

export type StdioServerHandles = {
  server: SidecarServer;
  /** Push a message out of band (tests; a real host rarely needs this). */
  send: (msg: RpcMessage) => void;
  /** Detach listeners from stdin/stdout and unregister the session from the sim gate. */
  detach: () => void;
};

type EventStreamLike = {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

function removeEventListener(
  stream: EventStreamLike,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof stream.off === 'function') {
    stream.off(event, listener);
  } else if (typeof stream.removeListener === 'function') {
    stream.removeListener(event, listener);
  }
}

/**
 * Bind a {@link SidecarServer} to a duplex byte pair.
 *
 * Defaults to `process.stdin`/`process.stdout`, but takes them as arguments so
 * tests can drive a real server over in-memory streams — and so a socket
 * transport is a call site, not a rewrite.
 */
export function startStdioServer(
  options: SidecarServerOptions,
  input: ByteReadable = process.stdin,
  output: ByteWritable = process.stdout,
  onFramingError: (detail: string) => void = (d) => process.stderr.write(`[sidecar] framing error: ${d}\n`),
): StdioServerHandles {
  // Built in dependency order rather than with a forward reference: the writer
  // needs nothing, the server needs the writer, the reader needs the server.
  // `attachFraming` would invert that and force a `let server!` the linter is
  // right to dislike.
  let detached = false;
  let outputFailed = false;
  const inputEvents = input as unknown as EventStreamLike;
  const outputEvents = output as unknown as EventStreamLike;

  const send = (msg: RpcMessage): void => {
    if (outputFailed) return;
    // encodeMessage runs outside the write catch so MessageTooLargeError still
    // reaches SidecarServer.outbound() for SNAPSHOT_TOO_LARGE / sim/resyncRequired.
    const frame = encodeMessage(msg);
    try {
      output.write(frame);
    } catch (err) {
      outputFailed = true;
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[sidecar] stdout write error: ${detail}\n`);
      detach();
    }
  };
  const server = new SidecarServer(options, send);
  const reader = new MessageReader(
    (msg) => {
      if (detached || server.isClosed) return;
      server.handle(msg);
      if (server.isClosed) {
        input.pause?.();
        detach();
      }
    },
    (err) => {
      if (detached || server.isClosed) return;
      onFramingError(`${err.kind}: ${err.detail}`);
    },
  );
  const onData = (chunk: Buffer | string): void => {
    if (detached || server.isClosed) return;
    reader.push(chunk);
  };
  const onInputEndOrClose = (): void => {
    detach();
  };
  const onInputError = (err: unknown): void => {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[sidecar] stdin error: ${detail}\n`);
    detach();
  };
  const onOutputError = (err: unknown): void => {
    outputFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[sidecar] stdout error: ${detail}\n`);
    detach();
  };

  function detach(): void {
    if (detached) return;
    detached = true;
    removeEventListener(inputEvents, 'data', onData as (...args: unknown[]) => void);
    removeEventListener(inputEvents, 'end', onInputEndOrClose);
    removeEventListener(inputEvents, 'close', onInputEndOrClose);
    removeEventListener(inputEvents, 'error', onInputError);
    removeEventListener(outputEvents, 'error', onOutputError);
    server.detach();
  }

  input.on('data', onData);
  input.on('end', onInputEndOrClose);
  inputEvents.on?.('close', onInputEndOrClose);
  inputEvents.on?.('error', onInputError);
  outputEvents.on?.('error', onOutputError);
  return { server, send, detach };
}
