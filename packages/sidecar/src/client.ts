// client.ts — the rendering side of the wire.
//
// Small on purpose. Clients RENDER; they never decide (charter §3). This one
// submits intents, accumulates pushed state, verifies per-tick hashes, and
// reports staleness — it never corrects the sim, because a client that "fixes"
// authoritative state is how two processes quietly stop being one simulation.
//
// It is also the tolerant half of RFC 9413's asymmetry, and the conformance
// harness uses it to prove that: an event carrying a field this client has never
// heard of must be harmless, which is what makes additive-only evolution real
// rather than aspirational.

import type { WorldState } from '@ai-rpg-engine/core';
import type { RpcMessage } from './framing.js';
import {
  DIGEST_SPEC_VERSION,
  ERROR_CODES,
  METHODS,
  NOTIFICATIONS,
  type ClientCapabilities,
  type InitializeResult,
  type ListActionsResult,
  type LoadResult,
  type ReplayParams,
  type ReplayResult,
  type ResyncRequiredNotification,
  type SaveResult,
  type SnapshotParams,
  type SnapshotResult,
  type SubmitActionResult,
  type TickNotification,
  type WireEvent,
} from './protocol.js';
import { applyPatches, canonicalStateHash, stateHash } from './serializer.js';

function defaultHashState(state: unknown): string {
  return stateHash(state as WorldState);
}

function defaultCanonicalHashState(state: unknown): string {
  return canonicalStateHash(state);
}

function sessionClosedError(reason?: string): Error & { code: number } {
  const message =
    reason && reason.length > 0
      ? `session is closed: ${reason}`
      : 'session is closed; further methods are refused.';
  const e = new Error(message) as Error & { code: number };
  e.code = ERROR_CODES.SESSION_CLOSED;
  return e;
}

function timeoutError(method: string, timeoutMs: number): Error & { code: number } {
  const e = new Error(`request "${method}" timed out after ${timeoutMs}ms`) as Error & { code: number };
  e.code = ERROR_CODES.INTERNAL_ERROR;
  e.name = 'TimeoutError';
  return e;
}

export type PendingResolver = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export type StalenessReport = {
  tick: number;
  expected: string;
  actual: string;
  kind?: 'canonical_error' | 'hash_error';
  code?: string;
  message?: string;
};

export type SidecarClientOptions = {
  /**
   * Called when a tick or snapshot hash does not match the mirrored state.
   * Hosts must `snapshot()` and re-render from that delta — never "fix" the
   * mirror locally (charter §3.3: detect, never correct).
   */
  onStale?: (report: StalenessReport) => void;
  /**
   * Called when the server skipped a tick or load-time rebase for this session.
   * Hosts must call `snapshot()` to resync their mirror.
   */
  onResyncRequired?: (notice: ResyncRequiredNotification) => void;
  /**
   * Called when the client emits a diagnostic warning (e.g. digest spec
   * version mismatch). Defaults to writing one line to stderr.
   */
  onWarning?: (warning: string) => void;
  /**
   * Called once when the session closes via `sim/closing` or transport
   * disconnect (F-aba2a72d, F-a45957f0). `reason` carries the server's
   * `params.reason` when provided or the transport error message, and `code`
   * carries the structured `params.code` from `sim/closing` when provided.
   */
  onClose?: (reason: string | undefined, err?: Error, code?: string) => void;
  /**
   * Reject a request that gets no reply within this many milliseconds.
   * Default 30_000 so a quiet socket cannot stall the renderer forever.
   * Pass 0 to wait indefinitely.
   */
  requestTimeoutMs?: number;
  /**
   * Maximum number of entries retained in each history buffer (`receivedTicks`,
   * `stalenessReports`, `resyncRequiredNotices`, `warningMessages`).
   * Default 1_000 so long-running clients stay bounded in memory (F-304e8b20).
   * Pass 0 or Infinity for unbounded retention.
   */
  maxHistory?: number;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_HISTORY = 1_000;
const SIDECAR_CLIENT_VERSION = '4.1.1';

export class SidecarClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingResolver>();
  /** The client's mirror of world state, rebuilt purely from patches. */
  private state: unknown = {};
  private readonly ticks: TickNotification[] = [];
  private readonly staleness: StalenessReport[] = [];
  private readonly resyncNotices: ResyncRequiredNotification[] = [];
  private readonly warnings: string[] = [];
  private serverInfo?: InitializeResult;
  private closed = false;
  private closeReasonValue: string | undefined;
  private closeCodeValue: string | undefined;
  private hashesEnabled = true;
  private notificationsEnabled = true;
  private canonicalHashesEnabled = false;
  /** Applied SNAPSHOT generation. Ticks with a lower seq are dropped. */
  private appliedSnapshotSeqValue = 0;
  /** False until a SNAPSHOT result has rebuilt the mirror from empty. */
  private hasBaselineValue = false;
  private snapshotInFlight = 0;
  private readonly queuedTicks: TickNotification[] = [];
  private readonly send: (msg: RpcMessage) => void;
  private readonly hashState: ((state: unknown) => string) | undefined;
  private readonly hashCanonical: ((state: unknown) => string) | undefined;
  private readonly onStale?: (report: StalenessReport) => void;
  private readonly onResyncRequired?: (notice: ResyncRequiredNotification) => void;
  private readonly onWarning?: (warning: string) => void;
  private readonly onClose?: (reason: string | undefined, err?: Error, code?: string) => void;
  private readonly requestTimeoutMs: number;
  private readonly maxHistory: number;

  constructor(
    send: (msg: RpcMessage) => void,
    hashStateOrOptions?: ((state: unknown) => string) | SidecarClientOptions,
    options?: SidecarClientOptions,
  ) {
    this.send = send;
    if (typeof hashStateOrOptions === 'function') {
      this.hashState = hashStateOrOptions;
      this.hashCanonical = defaultCanonicalHashState;
      this.onStale = options?.onStale;
      this.onResyncRequired = options?.onResyncRequired;
      this.onWarning = options?.onWarning;
      this.onClose = options?.onClose;
      this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      this.maxHistory = normalizeMaxHistory(options?.maxHistory);
    } else {
      this.hashState = defaultHashState;
      this.hashCanonical = defaultCanonicalHashState;
      const opts = hashStateOrOptions ?? options ?? {};
      this.onStale = opts.onStale;
      this.onResyncRequired = opts.onResyncRequired;
      this.onWarning = opts.onWarning;
      this.onClose = opts.onClose;
      this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      this.maxHistory = normalizeMaxHistory(opts.maxHistory);
    }
  }

  /** Feed one inbound message (response or notification). */
  handle(message: RpcMessage): void {
    if (typeof message.method === 'string') {
      this.handleNotification(message.method, (message.params ?? {}) as Record<string, unknown>);
      return;
    }
    const id = message.id;
    if (typeof id !== 'number') return;
    const resolver = this.pending.get(id);
    if (!resolver) return;
    this.pending.delete(id);
    if (resolver.timer) clearTimeout(resolver.timer);
    if (message.error !== undefined) {
      const rawErr = message.error;
      if (rawErr !== null && typeof rawErr === 'object' && !Array.isArray(rawErr)) {
        const err = rawErr as Record<string, unknown>;
        const code = typeof err.code === 'number' ? err.code : ERROR_CODES.INTERNAL_ERROR;
        const msg =
          typeof err.message === 'string' && err.message.length > 0
            ? err.message
            : `JSON-RPC error ${code}`;
        const e = new Error(msg) as Error & { code?: number; data?: unknown };
        e.code = code;
        if (err.data !== undefined) {
          e.data = err.data;
        }
        resolver.reject(e);
      } else {
        const e = new Error(String(rawErr)) as Error & { code?: number };
        e.code = ERROR_CODES.INTERNAL_ERROR;
        resolver.reject(e);
      }
      return;
    }
    resolver.resolve(message.result);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === NOTIFICATIONS.CLOSING) {
      const wasClosed = this.closed;
      this.closed = true;
      const reason =
        typeof params.reason === 'string' && params.reason.length > 0 ? params.reason : undefined;
      const code =
        typeof params.code === 'string' && params.code.length > 0 ? params.code : undefined;
      if (reason !== undefined && this.closeReasonValue === undefined) {
        this.closeReasonValue = reason;
      }
      if (code !== undefined && this.closeCodeValue === undefined) {
        this.closeCodeValue = code;
      }
      this.failPending(sessionClosedError(this.closeReasonValue));
      if (!wasClosed) {
        this.onClose?.(this.closeReasonValue, undefined, this.closeCodeValue);
      }
      return;
    }
    if (method === NOTIFICATIONS.RESYNC_REQUIRED) {
      if (!this.notificationsEnabled) return;
      const notice = params as unknown as ResyncRequiredNotification;
      this.pushBounded(this.resyncNotices, notice);
      this.onResyncRequired?.(notice);
      return;
    }
    if (method !== NOTIFICATIONS.TICK) {
      // TOLERANT OUT: an unknown notification is ignored, not an error. The
      // server may add channels this client predates.
      return;
    }
    if (!this.notificationsEnabled) return;
    const tick = params as unknown as TickNotification;
    this.pushBounded(this.ticks, tick);
    if (this.snapshotInFlight > 0) {
      this.queuedTicks.push(tick);
      return;
    }
    this.applyTick(tick);
  }

  private applyTick(tick: TickNotification): void {
    // Never patch an empty mirror with an incremental delta. A late joiner
    // that has not snapshotted stays {} until SNAPSHOT rebuilds from empty.
    if (!this.hasBaselineValue) return;
    if (tick.snapshotSeq !== undefined && tick.snapshotSeq < this.appliedSnapshotSeqValue) return;
    try {
      const delta = Array.isArray(tick.delta) ? tick.delta : [];
      this.state = applyPatches(this.state, delta);
      this.noteHash(tick.tick, tick.hash, tick.canonicalHash);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emitWarning(`failed to apply tick ${String(tick.tick)}: ${message}`);
    }
  }

  /**
   * Transport-close (TCP `close`/`error` without a `sim/closing` frame).
   * Rejects every in-flight request so the renderer cannot hang on a dead peer.
   */
  disconnect(err?: Error): void {
    const wasClosed = this.closed;
    this.closed = true;
    if (this.closeReasonValue === undefined && err && typeof err.message === 'string' && err.message.length > 0) {
      this.closeReasonValue = err.message;
    }
    if (err && (err as Error & { code?: number }).code === undefined) {
      (err as Error & { code?: number }).code = ERROR_CODES.SESSION_CLOSED;
    }
    this.failPending(err ?? sessionClosedError(this.closeReasonValue));
    if (!wasClosed) {
      this.onClose?.(this.closeReasonValue, err, this.closeCodeValue);
    }
  }

  private failPending(err: Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const resolver of waiting) {
      if (resolver.timer) clearTimeout(resolver.timer);
      resolver.reject(err);
    }
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) {
      return Promise.reject(sessionClosedError(this.closeReasonValue));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = this.requestTimeoutMs;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return;
              reject(timeoutError(method, timeoutMs));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        resolve: (value: unknown) => {
          if (timer) clearTimeout(timer);
          try {
            this.ingestResult(method, value);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          resolve(value as T);
        },
        reject: (reason: Error) => {
          if (timer) clearTimeout(timer);
          reject(reason);
        },
        timer,
      });
      // F-a88a6267: clean up pending entry and timer if send() throws synchronously.
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(capabilities: ClientCapabilities = { notifications: true, hashes: true }): Promise<InitializeResult> {
    const requestedHashes = capabilities.hashes !== false;
    const requestedNotifications = capabilities.notifications !== false;
    const requestedCanonical = capabilities.canonicalHashes === true;
    const result = await this.request<InitializeResult>(METHODS.INITIALIZE, {
      clientName: '@ai-rpg-engine/sidecar client',
      clientVersion: SIDECAR_CLIENT_VERSION,
      capabilities,
    });
    // F-3fdd4c82: commit capability toggles only after the handshake resolves.
    this.hashesEnabled = requestedHashes;
    this.notificationsEnabled = requestedNotifications;
    this.serverInfo = result;
    const serverVer =
      typeof result?.digest_spec_version === 'number' && Number.isInteger(result.digest_spec_version)
        ? result.digest_spec_version
        : null;
    if (requestedCanonical && serverVer !== DIGEST_SPEC_VERSION) {
      this.canonicalHashesEnabled = false;
      this.emitWarning(
        `digest_spec_version mismatch (client=${DIGEST_SPEC_VERSION}, server=${serverVer ?? 'missing'}); ` +
          'disabling canonicalHashes verification.',
      );
    } else {
      this.canonicalHashesEnabled = requestedCanonical;
    }
    return result;
  }

  /** Load the world as a delta from empty — the same path as a tick. */
  async snapshot(params: SnapshotParams = {}): Promise<SnapshotResult> {
    // F-7610d24e: clear queuedTicks only on 0->1 transition, and flush only
    // when snapshotInFlight returns to 0 so overlapping snapshots do not drop
    // or prematurely drain queued ticks.
    if (this.snapshotInFlight === 0) {
      this.queuedTicks.length = 0;
    }
    this.snapshotInFlight += 1;
    try {
      const result = await this.request<SnapshotResult>(METHODS.SNAPSHOT, params as Record<string, unknown>);
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        const kind = result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result;
        throw new Error(`invalid snapshot response: expected a plain JSON object, received ${kind}`);
      }
      const seq =
        typeof result.snapshotSeq === 'number' && Number.isSafeInteger(result.snapshotSeq)
          ? result.snapshotSeq
          : this.appliedSnapshotSeqValue + 1;
      if (!this.hasBaselineValue || seq >= this.appliedSnapshotSeqValue) {
        const delta = Array.isArray(result.delta) ? result.delta : [];
        this.state = applyPatches({}, delta);
        this.hasBaselineValue = true;
        this.appliedSnapshotSeqValue = seq;
        this.noteHash(result.tick, result.hash, result.canonicalHash);
      }
      return result;
    } finally {
      this.snapshotInFlight = Math.max(0, this.snapshotInFlight - 1);
      if (this.snapshotInFlight === 0) {
        const queued = this.queuedTicks.splice(0);
        for (const tick of queued) this.applyTick(tick);
      }
    }
  }

  private ingestResult(method: string, value: unknown): void {
    if (this.notificationsEnabled) return;
    if (method !== METHODS.SUBMIT_ACTION && method !== METHODS.ADVANCE) return;
    // F-3fdd4c82: enforce the same baseline & snapshotSeq fences as applyTick().
    if (!this.hasBaselineValue) return;
    const result = value as SubmitActionResult;
    if (!result || typeof result !== 'object' || !Array.isArray(result.delta)) return;
    if (result.snapshotSeq !== undefined && result.snapshotSeq < this.appliedSnapshotSeqValue) return;
    this.state = applyPatches(this.state, result.delta);
    this.noteHash(result.tick, result.hash, result.canonicalHash);
  }

  private noteHash(tick: number, expected: string, canonical?: string): void {
    if (this.canonicalHashesEnabled && canonical !== undefined && this.hashCanonical) {
      let actual: string | undefined;
      try {
        actual = this.hashCanonical(this.state);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'CANONICAL_ERROR';
        this.emitWarning(`canonical hash failed at tick ${tick} (${code}): ${message}`);
        this.reportStale(tick, canonical, '', { kind: 'canonical_error', code, message });
      }
      if (actual !== undefined && actual !== canonical) {
        this.reportStale(tick, canonical, actual);
      }
    }
    if (!this.hashesEnabled || !this.hashState) return;
    let actual: string | undefined;
    try {
      actual = this.hashState(this.state);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emitWarning(`state hash failed at tick ${tick}: ${message}`);
      this.reportStale(tick, expected, '', { kind: 'hash_error', message });
    }
    if (actual !== undefined && actual !== expected) {
      this.reportStale(tick, expected, actual);
    }
  }

  private pushBounded<T>(arr: T[], item: T): void {
    arr.push(item);
    if (this.maxHistory > 0 && arr.length > this.maxHistory) {
      arr.splice(0, arr.length - this.maxHistory);
    }
  }

  /** Clear buffered tick history (F-304e8b20). */
  clearTicks(): void {
    this.ticks.length = 0;
  }

  /** Clear all retained tick and diagnostic buffers (F-304e8b20). */
  clearHistory(): void {
    this.ticks.length = 0;
    this.staleness.length = 0;
    this.resyncNotices.length = 0;
    this.warnings.length = 0;
  }

  /** Trim all retained tick and diagnostic buffers to at most `maxEntries` newest items. */
  trimHistory(maxEntries: number): void {
    const cap = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 0;
    for (const arr of [this.ticks, this.staleness, this.resyncNotices, this.warnings] as unknown[][]) {
      if (arr.length > cap) {
        arr.splice(0, arr.length - cap);
      }
    }
  }

  private reportStale(
    tick: number,
    expected: string,
    actual: string,
    extra?: Pick<StalenessReport, 'kind' | 'code' | 'message'>,
  ): void {
    const report: StalenessReport = extra ? { tick, expected, actual, ...extra } : { tick, expected, actual };
    this.pushBounded(this.staleness, report);
    if (this.onStale) {
      this.onStale(report);
    } else {
      process.stderr.write(
        `[sidecar] stale mirror at tick ${tick}: expected ${expected}, got ${actual}. ` +
          'Call snapshot() to resync; do not correct the mirror locally.\n',
      );
    }
  }

  private emitWarning(warning: string): void {
    this.pushBounded(this.warnings, warning);
    if (this.onWarning) {
      this.onWarning(warning);
    } else {
      process.stderr.write(`[sidecar] ${warning}\n`);
    }
  }

  get mirroredState(): unknown {
    return this.state;
  }

  get receivedTicks(): readonly TickNotification[] {
    return this.ticks;
  }

  /** Every event the client saw, in arrival order. */
  get receivedEvents(): WireEvent[] {
    return this.ticks.flatMap((t) => t.events);
  }

  get stalenessReports(): readonly StalenessReport[] {
    return this.staleness;
  }

  get resyncRequiredNotices(): readonly ResyncRequiredNotification[] {
    return this.resyncNotices;
  }

  get server(): InitializeResult | undefined {
    return this.serverInfo;
  }

  get digestSpecVersion(): number | undefined {
    return this.serverInfo?.digest_spec_version;
  }

  get canonicalHashesActive(): boolean {
    return this.canonicalHashesEnabled;
  }

  get warningMessages(): readonly string[] {
    return this.warnings;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Reason supplied by the server's `sim/closing` frame or transport error, if any. */
  get closeReason(): string | undefined {
    return this.closeReasonValue;
  }

  /** Structured code supplied by the server's `sim/closing` frame, if any. */
  get closeCode(): string | undefined {
    return this.closeCodeValue;
  }

  /** True once at least one `snapshot()` baseline has been applied to the mirror. */
  get hasBaseline(): boolean {
    return this.hasBaselineValue;
  }

  /** True while one or more `snapshot()` requests are currently in flight. */
  get isSnapshotInFlight(): boolean {
    return this.snapshotInFlight > 0;
  }

  /** Snapshot generation currently applied to the mirror (0 before first snapshot). */
  get appliedSnapshotSeq(): number {
    return this.appliedSnapshotSeqValue;
  }

  listActions(actorId?: string): Promise<ListActionsResult> {
    return this.request<ListActionsResult>(
      METHODS.LIST_ACTIONS,
      actorId !== undefined ? { actorId } : {},
    );
  }

  save(): Promise<SaveResult> {
    return this.request<SaveResult>(METHODS.SAVE, {});
  }

  load(serialized: string): Promise<LoadResult> {
    return this.request<LoadResult>(METHODS.LOAD, { serialized });
  }

  replay(params: ReplayParams = {}): Promise<ReplayResult> {
    return this.request<ReplayResult>(METHODS.REPLAY, params as Record<string, unknown>);
  }

  preview(verb: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.request(METHODS.PREVIEW, { ...extra, verb });
  }

  advance(rounds = 1): Promise<unknown> {
    return this.request(METHODS.ADVANCE, { rounds });
  }

  shutdown(): Promise<unknown> {
    return this.request(METHODS.SHUTDOWN, {});
  }
}

function normalizeMaxHistory(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_HISTORY;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return 0;
  if (!Number.isFinite(value) || value < 0) return DEFAULT_MAX_HISTORY;
  return Math.floor(value);
}
