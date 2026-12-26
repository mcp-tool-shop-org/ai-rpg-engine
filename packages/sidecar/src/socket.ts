// socket.ts — ATTACH transport: the sim as a listening TCP server.
//
// C1 shipped launch (stdio) and DESIGNED attach in, and `stdio.ts` says exactly
// what that was supposed to mean: "`SidecarServer` and `attachFraming` take their
// streams as arguments, so a socket server is the same two calls with a different
// pair of streams — no protocol change, no serializer change, no server change."
// This file is that claim being cashed. It contains no protocol, no serializer and
// no game logic; it is a `net.Server`, a per-connection `SidecarServer`, and the
// decisions listed below.
//
// WHY ATTACH AT ALL, when launch already works. Godot's client-side reality
// decides it, not preference. GDScript's subprocess pipes are documented-buggy
// upstream (godot#102340: `FileAccess` pipe wrappers mis-report eof/length and
// crash; `execute_with_pipe` only became non-blocking in 4.4), while JSON-RPC over
// a localhost socket is Godot's OWN editor wire — the GDScript language server is
// JSON-RPC over TCP and the engine ships a `JSONRPC` helper class. Driving the sim
// over a socket is the supported path on that side; piping stdio is the one with
// open engine bugs under it.
//
// THREE DECISIONS, each a refusal with a reason:
//
//   1. LOOPBACK BY DEFAULT. Binds `127.0.0.1` and refuses non-loopback binds
//      unless `allowRemote: true` is explicitly passed. An authoritative game
//      simulation accepting commands over plaintext unauthenticated TCP must
//      not expose itself to a LAN by accident.
//
//   2. ONE WRITER AT A TIME, by default. The protocol's topology is one server
//      to N clients, and this transport could trivially accept N — but two WRITERS
//      submitting actions interleave in SOCKET ARRIVAL ORDER, and arrival order is
//      not deterministic. A second connection is REFUSED with a message that says
//      why when maxConnections is 1 (the default). Write arbitration is now a
//      negotiated session role (`capabilities.writes` / `role: observer|writer`):
//      raise maxConnections for observer overlays; observers cannot SUBMIT_ACTION,
//      ADVANCE, SHUTDOWN, SAVE, or LOAD. Two writers:true sessions serialize
//      mutations through a per-Engine queue (sessionOrder then JSON-RPC id), so
//      commit order is not TCP arrival order.
//
//   3. DIAGNOSTICS STILL GO TO STDERR. Under this transport stdout is not the
//      protocol, so writing to it would be harmless — which is precisely the
//      reasoning that produces a codebase where the rule holds in one file and not
//      its neighbour. The rule is unconditional (`stdio.ts:11-14`).

import * as net from 'node:net';
import type { ByteWritable, RpcMessage } from './framing.js';
import { MessageReader, encodeMessage } from './framing.js';
import { SidecarClient, type SidecarClientOptions } from './client.js';
import { SidecarServer, type SidecarServerOptions } from './server.js';
import { ERROR_CODES, NOTIFICATIONS, WRITE_METHODS, type MethodName } from './protocol.js';

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export type SocketServerOptions = {
  /** TCP port. `0` binds an ephemeral port; read the real one from `address()`. */
  port: number;
  /**
   * Interface to bind. Defaults to loopback (`127.0.0.1`). Non-loopback hosts
   * are refused unless {@link allowRemote} is explicitly set to `true`.
   */
  host?: string;
  /**
   * Explicit opt-in required to bind a non-loopback host (`0.0.0.0`, `::`, LAN IP).
   * Default `false`. Sidecar TCP has no TLS or built-in auth; terminate both
   * externally when enabling remote binds (F-7817da65).
   */
  allowRemote?: boolean;
  /**
   * How many clients may be connected at once. Defaults to 1 — see decision 2.
   * Raise this for observer overlays (`capabilities.writes: false`) or two
   * writers. N writers serialize through SidecarServer.queueWrite.
   */
  maxConnections?: number;
  /**
   * Destroy an accepted socket that does not complete `initialize` within this
   * many milliseconds. Default 30_000. Pass `0` to disable (F-96705ff4).
   */
  handshakeTimeoutMs?: number;
  /**
   * Destroy an idle socket after this many milliseconds of inactivity.
   * Default 300_000. Pass `0` to disable (F-96705ff4).
   */
  idleTimeoutMs?: number;
};

export type SocketServerHooks = {
  /** Called once the port is bound, with the port actually assigned. */
  onListening?: (port: number, host: string) => void;
  /** Called per accepted connection, with a 1-based index. */
  onConnection?: (index: number) => void;
  /** A connection was refused by the cap, with the reason already formatted. */
  onRefused?: (reason: string) => void;
  /** Per-connection framing fault. Never fatal to the server. */
  onFramingError?: (detail: string) => void;
  /** Transport-level error (bind failure, socket error). */
  onError?: (err: Error) => void;
  /** A connection ended. */
  onDisconnect?: (index: number) => void;
};

export type SocketServerHandles = {
  /** The underlying listener, for tests and for orderly shutdown. */
  net: net.Server;
  /** The bound port. `0` until the `onListening` hook has fired. */
  port: () => number;
  /** Sessions created so far, newest last. One per accepted connection. */
  sessions: readonly SidecarServer[];
  /** Stop listening and drop live connections. */
  close: () => Promise<void>;
};

function logStderr(line: string): void {
  process.stderr.write(`[sidecar] ${line}\n`);
}

function closeSocketWithReason(
  socket: net.Socket,
  code: string,
  reason: string,
  fallbackMs = 150,
): void {
  if (socket.destroyed) return;
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, fallbackMs);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
  try {
    const frame = encodeMessage({
      jsonrpc: '2.0',
      method: NOTIFICATIONS.CLOSING,
      params: { reason, code },
    });
    if (!socket.writableEnded) {
      socket.end(frame);
    } else {
      clearTimeout(timer);
      socket.destroy();
    }
  } catch {
    clearTimeout(timer);
    if (!socket.destroyed) socket.destroy();
  }
}

function resolveLoopbackHost(host: string | undefined): string {
  const trimmed = host?.trim();
  return trimmed ? trimmed : '127.0.0.1';
}

/** True when `host` resolves exclusively to a loopback interface. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1') {
    return true;
  }
  if (net.isIPv4(normalized) && normalized.startsWith('127.')) {
    return true;
  }
  if (normalized.startsWith('::ffff:127.') && net.isIPv4(normalized.slice(7))) {
    return true;
  }
  return false;
}

/**
 * Bind a listening socket and serve a {@link SidecarServer} per connection.
 *
 * Every session shares the ONE `options.engine`. That is the point of the
 * topology — there is a single authoritative world — and it is also why the
 * connection cap matters: sharing a world between two writers whose commands
 * arrive in network order is not the same world twice.
 */
export function startSocketServer(
  options: SidecarServerOptions & SocketServerOptions,
  hooks: SocketServerHooks = {},
): SocketServerHandles {
  const host = resolveLoopbackHost(options.host);
  if (!isLoopbackHost(host)) {
    if (options.allowRemote !== true) {
      throw new Error(
        `[sidecar] refusing to bind non-loopback host "${host}" without explicit allowRemote: true. ` +
          'Sidecar TCP is plaintext and unauthenticated; bind loopback (127.0.0.1, ::1, localhost) ' +
          'or pass allowRemote: true behind an external TLS/auth boundary.',
      );
    }
    logStderr(
      `WARNING: binding plaintext unauthenticated sidecar to non-loopback host "${host}" (allowRemote: true). ` +
        'Terminate TLS and authentication externally.',
    );
  }

  const maxConnections = options.maxConnections ?? 1;
  if (typeof maxConnections !== 'number' || !Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new RangeError(
      `[sidecar] maxConnections must be a finite integer >= 1 (received ${String(options.maxConnections)})`,
    );
  }
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  if (typeof handshakeTimeoutMs !== 'number' || !Number.isFinite(handshakeTimeoutMs) || handshakeTimeoutMs < 0) {
    throw new RangeError(
      `[sidecar] handshakeTimeoutMs must be a finite number >= 0 (received ${String(options.handshakeTimeoutMs)})`,
    );
  }
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (typeof idleTimeoutMs !== 'number' || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
    throw new RangeError(
      `[sidecar] idleTimeoutMs must be a finite number >= 0 (received ${String(options.idleTimeoutMs)})`,
    );
  }
  const sessions: SidecarServer[] = [];
  const live = new Set<net.Socket>();
  const liveSessions = new Map<net.Socket, SidecarServer>();
  let accepted = 0;

  // Same visibility stdio already has for framing: a hook replaces the
  // default, it does not have to opt the library into logging.
  const onFramingError = hooks.onFramingError ?? ((detail: string) => logStderr(`framing error: ${detail}`));
  const onListening = hooks.onListening ?? ((port: number, boundHost: string) => logStderr(`listening on ${boundHost}:${port}`));
  const onConnection = hooks.onConnection ?? ((index: number) => logStderr(`accepted connection ${index}`));
  const onRefused = hooks.onRefused ?? ((reason: string) => logStderr(reason));
  const onDisconnect = hooks.onDisconnect ?? ((index: number) => logStderr(`disconnected ${index}`));
  const onError = hooks.onError ?? ((err: Error) => logStderr(err.message));

  const server = net.createServer((socket) => {
    // F-a54b2d42: attach 'error' IMMEDIATELY before maxConnections or any write
    // so a refused peer disconnecting with TCP RST never throws an unhandled
    // socket error and crashes the simulation process.
    socket.on('error', (err) => onError(err));

    if (live.size >= maxConnections) {
      // Refused, with the reason on the wire rather than a silent hangup. A client
      // that cannot tell "refused" from "crashed" will retry forever.
      const reason =
        `refused: this sidecar serves ${maxConnections} client${maxConnections === 1 ? '' : 's'} at a time. ` +
        'Concurrent writers would interleave in socket arrival order, which is not deterministic — ' +
        'the one property this wire exists to preserve. Disconnect the other client, or start a second sidecar.';
      onRefused(reason);
      closeSocketWithReason(socket, 'MAX_CONNECTIONS', reason);
      return;
    }

    // Small frames, sent immediately. Nagle would coalesce a command with whatever
    // came next and add latency no interactive client wants.
    // F-0114f42c: DO NOT call socket.setEncoding('utf-8') — MessageReader consumes
    // raw Buffer bytes directly so split/invalid UTF-8 sequences cannot shift byte
    // counts relative to wire Content-Length headers.
    socket.setNoDelay(true);

    live.add(socket);
    accepted += 1;
    const index = accepted;

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHandshakeTimer = (): void => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
    };

    let awaitingDrain = false;
    const send = (msg: RpcMessage): void => {
      // A client can vanish between the sim deciding something and the write. That
      // is ordinary, not an error, and must not take the sim down.
      if (socket.destroyed || socket.writableEnded) return;
      const frame = encodeMessage(msg);
      const ok = socket.write(frame);
      if (!ok && !socket.destroyed && !awaitingDrain) {
        awaitingDrain = true;
        socket.pause();
        socket.once('drain', () => {
          awaitingDrain = false;
          if (!socket.destroyed) socket.resume();
        });
      }
    };

    // The two calls `stdio.ts` promised, with a different pair of streams.
    const session = new SidecarServer(
      {
        ...options,
        onWorldCommitted: () => {
          options.onWorldCommitted?.();
          for (const [sock, peer] of liveSessions) {
            if (peer === session || peer.isClosed || sock.destroyed) continue;
            peer.replicatePeerCommit();
          }
        },
      },
      send,
    );
    const afterHandle = (): void => {
      if (session.isInitialized) {
        clearHandshakeTimer();
      }
      if (!session.isClosed) return;
      // Reply + sim/closing are already written. End the connection and drop
      // the listener so a second attach cannot initialize on a stopped sim.
      if (!socket.destroyed && !socket.writableEnded) socket.end();
      for (const other of [...live]) {
        if (other !== socket && !other.destroyed && !other.writableEnded) other.end();
      }
      if (server.listening) server.close();
    };
    let readerDetached = false;
    const onData = (chunk: Buffer): void => {
      if (readerDetached || socket.destroyed || session.isClosed) return;
      reader.push(chunk);
    };
    const reader = new MessageReader(
      (msg) => {
        // F-0c32debc: MessageReader.drain() can continue past an oversizeBody error
        // in the same chunk and emit a trailing frame synchronously after socket.destroy().
        if (readerDetached || socket.destroyed || session.isClosed) return;
        const method = msg.method;
        const isWrite =
          typeof method === 'string' && (WRITE_METHODS as readonly string[]).includes(method as MethodName);
        if (isWrite) {
          session.queueWrite(msg.id, () => {
            if (readerDetached || socket.destroyed || session.isClosed) return;
            session.handle(msg);
            afterHandle();
          });
          return;
        }
        session.handle(msg);
        afterHandle();
      },
      (err) => {
        if (readerDetached) return;
        const detail = `${err.kind}: ${err.detail}`;
        onFramingError(detail);
        if (err.kind === 'oversize' || err.oversizeBody) {
          readerDetached = true;
          socket.off('data', onData);
          clearHandshakeTimer();
          closeSocketWithReason(socket, 'FRAMING_ERROR', `framing error: ${detail}`);
        }
      },
    );

    if (handshakeTimeoutMs > 0) {
      handshakeTimer = setTimeout(() => {
        handshakeTimer = undefined;
        if (socket.destroyed) return;
        const reason = `handshake timed out after ${handshakeTimeoutMs}ms without initialize`;
        readerDetached = true;
        socket.off('data', onData);
        onError(new Error(reason));
        closeSocketWithReason(socket, 'HANDSHAKE_TIMEOUT', reason);
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();
    }

    if (idleTimeoutMs > 0) {
      socket.setTimeout(idleTimeoutMs, () => {
        if (socket.destroyed) return;
        const reason = `socket idle timeout after ${idleTimeoutMs}ms`;
        readerDetached = true;
        socket.off('data', onData);
        clearHandshakeTimer();
        onError(new Error(reason));
        closeSocketWithReason(socket, 'IDLE_TIMEOUT', reason);
      });
    }

    socket.on('data', onData);
    sessions.push(session);
    liveSessions.set(socket, session);
    onConnection(index);

    socket.on('close', () => {
      readerDetached = true;
      socket.off('data', onData);
      clearHandshakeTimer();
      live.delete(socket);
      liveSessions.delete(socket);
      session.detach();
      onDisconnect(index);
    });
  });

  server.on('error', (err) => onError(err));
  server.listen(options.port, host, () => {
    const addr = server.address();
    const bound = typeof addr === 'object' && addr !== null ? addr.port : options.port;
    onListening(bound, host);
  });

  return {
    net: server,
    port: () => {
      const addr = server.address();
      return typeof addr === 'object' && addr !== null ? addr.port : 0;
    },
    sessions,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of [...live]) {
          if (!s.destroyed) s.destroy();
        }
        live.clear();
        server.close(() => resolve());
      }),
  };
}

/**
 * The `ByteWritable` a socket satisfies, named so the structural compatibility is
 * asserted by the compiler rather than assumed by a comment.
 */
export type SocketAsWritable = ByteWritable;

export type SocketClientOptions = SidecarClientOptions & {
  /** Per-connection framing fault callback. Defaults to logging to stderr (F-cce0d8c9). */
  onFramingError?: (detail: string) => void;
  /**
   * Abort and reject the TCP connect attempt if it does not establish within
   * this many milliseconds. Default 0 (disabled). Must be a finite number >= 0 (F-b4ff61dc).
   */
  connectTimeoutMs?: number;
};

export type SocketClientHandles = {
  client: SidecarClient;
  socket: net.Socket;
  close: () => void;
};

/**
 * Official TCP attach helper. The same glue `socket.test.ts` used to keep
 * private as `connectClient` — a Godot host has the GDScript kit; a JS host
 * should not have to copy the test harness.
 */
export function connectSocketClient(
  port: number,
  host = '127.0.0.1',
  options?: SocketClientOptions,
): Promise<SocketClientHandles> {
  const targetHost = resolveLoopbackHost(host);
  const connectTimeoutMs = options?.connectTimeoutMs ?? 0;
  if (typeof connectTimeoutMs !== 'number' || !Number.isFinite(connectTimeoutMs) || connectTimeoutMs < 0) {
    throw new RangeError(
      `[sidecar] connectTimeoutMs must be a finite number >= 0 (received ${String(options?.connectTimeoutMs)})`,
    );
  }
  const onFramingError =
    options?.onFramingError ?? ((detail: string) => logStderr(`framing error: ${detail}`));
  return new Promise((resolve, reject) => {
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const clearConnectTimer = (): void => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const onConnectError = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearConnectTimer();
      reject(err);
    };

    const socket = net.createConnection({ port, host: targetHost }, () => {
      if (settled) return;
      settled = true;
      clearConnectTimer();
      socket.off('error', onConnectError);
      socket.setNoDelay(true);
      const client = new SidecarClient((msg) => {
        if (socket.destroyed || socket.writableEnded) {
          const err = new Error('session is closed: socket is not writable') as Error & { code: number };
          err.code = ERROR_CODES.SESSION_CLOSED;
          throw err;
        }
        socket.write(encodeMessage(msg));
      }, options);
      let readerDetached = false;
      const onData = (c: Buffer): void => {
        if (readerDetached || socket.destroyed) return;
        reader.push(c);
      };
      const reader = new MessageReader(
        (msg) => {
          if (readerDetached || socket.destroyed) return;
          client.handle(msg);
        },
        (err) => {
          if (readerDetached) return;
          const detail = `${err.kind}: ${err.detail}`;
          onFramingError(detail);
          if (err.kind === 'oversize' || err.oversizeBody) {
            readerDetached = true;
            socket.off('data', onData);
            const fatalErr = new Error(`framing error: ${detail}`);
            client.disconnect(fatalErr);
            if (!socket.destroyed) socket.destroy();
          }
        },
      );
      socket.on('data', onData);
      socket.on('close', () => {
        readerDetached = true;
        socket.off('data', onData);
        client.disconnect(new Error('peer closed'));
      });
      socket.on('error', (err) => {
        readerDetached = true;
        socket.off('data', onData);
        client.disconnect(err);
      });
      resolve({
        client,
        socket,
        close: () => {
          readerDetached = true;
          socket.off('data', onData);
          client.disconnect();
          if (!socket.destroyed) socket.destroy();
        },
      });
    });
    socket.once('error', onConnectError);

    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        if (settled) return;
        settled = true;
        socket.off('error', onConnectError);
        socket.on('error', () => undefined);
        const timeoutErr = new Error(
          `connect to ${targetHost}:${port} timed out after ${connectTimeoutMs}ms`,
        );
        timeoutErr.name = 'TimeoutError';
        if (!socket.destroyed) socket.destroy();
        reject(timeoutErr);
      }, connectTimeoutMs);
      connectTimer.unref?.();
    }
  });
}
