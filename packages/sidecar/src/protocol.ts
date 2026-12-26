// protocol.ts — the wire contract between the authoritative sim and any client.
//
// Charter §3 (RG-A, binding) is the shape: commands in, events out; a hard
// boundary; per-tick state hashes; idempotent presentation keyed to tick ids;
// the sim is NEVER ported. RG-C1 Lane 4 supplies the transport decisions:
//
//   - LSP (Microsoft, 2016→): one authoritative server per N clients, JSON-RPC,
//     an `initialize` handshake exchanging CAPABILITIES so partial
//     implementations interoperate.
//   - DAP (2017→): capabilities INSTEAD of protocol version numbers; launch
//     (spawn over stdio) and attach (connect to a running process) both
//     first-class.
//   - matklad (rust-analyzer lead, 2023): LSP's core defect is serving DERIVED
//     state as request/response with ambiguous causality. The fix is tick-stamped
//     server PUSH — which is exactly the shape the engine's event stream already
//     has.
//   - Screeps: clients never gate tick advancement. Events are notifications.
//   - Quake 3 (Sanglard, 2012): a snapshot is a delta from an EMPTY baseline over
//     the same serializer as incremental updates. One code path.
//   - protobuf practice: additive-only evolution, with a reserved graveyard so a
//     removed field's name can never be recycled with a new meaning.
//   - RFC 9413 (IETF, 2023), applied ASYMMETRICALLY: strict commands IN, tolerant
//     additive events OUT. A silently dropped command field is a divergent
//     simulation — the one failure a deterministic core cannot absorb. A client
//     that ignores an event field it does not know loses nothing.

// --- Methods (client → server, request/response) --------------------------

/**
 * Every method this protocol accepts. The list is CLOSED — an unknown method is
 * refused with `METHOD_NOT_FOUND`, never ignored.
 */
export const METHODS = {
  /** Capability handshake. Must be first; every other method fails before it. */
  INITIALIZE: 'initialize',
  /** Full world state, as a delta from empty. */
  SNAPSHOT: 'snapshot',
  /** Submit a player intent. The sim validates; the client never decides. */
  SUBMIT_ACTION: 'submitAction',
  /** Advance the world one round without a player action. */
  ADVANCE: 'advance',
  /** Side-effect-free: run on a state copy, return the events, discard. */
  PREVIEW: 'preview',
  /** Re-emit a closed tick window. Idempotent by (tick, event id). */
  REPLAY: 'replay',
  /** Legal-action catalog for a HUD. Observers may call it. */
  LIST_ACTIONS: 'listActions',
  /** Engine.serialize checkpoint (rngState + actionLog). Not a SNAPSHOT delta. */
  SAVE: 'save',
  /** Engine.deserialize, then rebase every live session. Writers only. */
  LOAD: 'load',
  /** Orderly stop. */
  SHUTDOWN: 'shutdown',
} as const;

export type MethodName = (typeof METHODS)[keyof typeof METHODS];

export const ALL_METHODS: readonly MethodName[] = Object.values(METHODS);

/**
 * Canonical cross-language digest specification version announced on
 * `initialize`. Increments whenever the canonical pre-image rules change
 * (v2: scaled 1e6 half-away-from-zero integers, null key retention, ASCII keys).
 */
export const DIGEST_SPEC_VERSION = 2;

/**
 * The parameter fields each method accepts, exactly.
 *
 * Strict-in is enforced against THIS table: a field not listed here is refused
 * with `INVALID_PARAMS` naming the offending field. Tolerating an unknown
 * command field would mean accepting an intent whose meaning the server does not
 * share with the client — a divergence the sim cannot detect and cannot undo.
 */
export const METHOD_PARAMS: Record<MethodName, readonly string[]> = {
  [METHODS.INITIALIZE]: ['clientName', 'clientVersion', 'capabilities'],
  [METHODS.SNAPSHOT]: ['omitEventLog', 'collections'],
  [METHODS.SUBMIT_ACTION]: ['verb', 'targetIds', 'toolId', 'parameters', 'actorId'],
  [METHODS.ADVANCE]: ['rounds'],
  [METHODS.PREVIEW]: ['verb', 'targetIds', 'toolId', 'parameters'],
  [METHODS.REPLAY]: ['fromTick', 'toTick', 'typePrefix', 'actorId', 'limit', 'type'],
  [METHODS.LIST_ACTIONS]: ['actorId'],
  [METHODS.SAVE]: [],
  [METHODS.LOAD]: ['serialized'],
  [METHODS.SHUTDOWN]: [],
};

/** Mutation methods that contend for one Engine when two writers are live. */
export const WRITE_METHODS: readonly MethodName[] = [
  METHODS.SUBMIT_ACTION,
  METHODS.ADVANCE,
  METHODS.SAVE,
  METHODS.LOAD,
  METHODS.SHUTDOWN,
];

/** Optional SNAPSHOT window. Same serializer, possibly projected baseline. */
export type SnapshotParams = {
  /**
   * Drop `eventLog` from the delta. Clients already have `replay` for
   * presentation; omitting the log is how a long session stays under the
   * 16 MiB frame ceiling.
   */
  omitEventLog?: boolean;
  /**
   * Restrict the snapshot (and this session's subsequent incremental diffs)
   * to these top-level WorldState keys, e.g. `['entities', 'zones']`.
   */
  collections?: string[];
};

/** How a session projects the world onto the wire after SNAPSHOT. */
export type SnapshotView = {
  omitEventLog?: boolean;
  collections?: readonly string[];
};

/** Session mutation role. Observers receive ticks; they do not command. */
export type SessionRole = 'writer' | 'observer';

// --- Notifications (server → client, push) --------------------------------

export const NOTIFICATIONS = {
  /**
   * One advanced tick: what happened, and the state hash after it.
   *
   * A NOTIFICATION, never a response, and never solicited by a request for
   * derived state (matklad). The client cannot gate tick advancement (Screeps).
   */
  TICK: 'sim/tick',
  /** The server is going away. */
  CLOSING: 'sim/closing',
  /**
   * Peer tick or load-time rebase was skipped for this session; the client's
   * mirror is now stale until it calls `snapshot`.
   */
  RESYNC_REQUIRED: 'sim/resyncRequired',
} as const;

export type ResyncRequiredReason = 'tick_skipped' | 'rebase_skipped';

export type ResyncRequiredNotification = {
  tick: number;
  snapshotSeq: number;
  reason: ResyncRequiredReason;
  code?: string;
  message: string;
};

export type NotificationName = (typeof NOTIFICATIONS)[keyof typeof NOTIFICATIONS];

// --- Capabilities ---------------------------------------------------------

/**
 * What each side can do. DAP's lesson: capabilities, not a protocol version
 * number. A partial client and a fuller server interoperate without either
 * bumping a number, and adding a capability never invalidates an old client.
 */
export type ServerCapabilities = {
  /** `preview` is available (side-effect-free command evaluation). */
  preview: boolean;
  /** Tick notifications carry a state hash. */
  hashes: boolean;
  /** `replay` is available (idempotent re-emission of a closed tick window). */
  replay: boolean;
  /** `snapshot` is available. */
  snapshot: boolean;
  /**
   * Echoed when the client requested `canonicalHashes`. The JS `hash` is
   * unchanged; `canonicalHash` is additive.
   */
  canonicalHashes?: boolean;
  /**
   * Echoed when the client negotiated `writes` or `role`. `false` means this
   * session is an observer: snapshot/replay/preview/ticks only.
   */
  writes?: boolean;
  /** Echoed when the client requested `listActions`. Catalog is always served. */
  listActions?: boolean;
  /**
   * Echoed when the client requested `presentation`. Tick/replay events are
   * `engine.presentAll` output (channel + filtered); hidden events are dropped.
   */
  presentation?: boolean;
  /**
   * Echoed when the client requested `audio`. Submit/advance results (and the
   * matching `sim/tick`) carry a `felt` payload — AudioCommand[] + optional
   * SpeakerCue + UiEffects. Presentation-only; never hashed.
   */
  audio?: boolean;
  /**
   * Echoed when the client requested `combatTimeline`. Snapshot, submitAction,
   * advance, and `sim/tick` carry a read-only `combatTimeline` projection of
   * active telegraphs, interruptions, shields, and Break-stun states.
   * Presentation-only; never hashed.
   */
  combatTimeline?: boolean;
};

export type ClientCapabilities = {
  /** The client can accept `sim/tick` notifications. */
  notifications?: boolean;
  /** The client verifies per-tick hashes and reports staleness. */
  hashes?: boolean;
  /**
   * Request the capability-negotiated canonical hash (sorted keys, integers
   * stay integers). Never a replacement for `hashes` / `hash`.
   */
  canonicalHashes?: boolean;
  /**
   * `false` = observer. Omitted defaults to writer so existing clients keep
   * commanding. `role: 'observer'` is the same switch.
   */
  writes?: boolean;
  /** Explicit session role; `observer` forces `writes: false`. */
  role?: SessionRole;
  /** Request `capabilities.listActions` on the handshake. */
  listActions?: boolean;
  /**
   * Request presented ticks (FOW / channel routing). Default raw WireEvent so
   * existing exact-match ticks stay stable.
   */
  presentation?: boolean;
  /**
   * Request the felt payload on submit/advance/tick. Default omitted so
   * existing exact-match results stay stable.
   */
  audio?: boolean;
  /**
   * Request the read-only C2 combatTimeline projection on snapshot,
   * submitAction, advance, and `sim/tick`. Default omitted so existing
   * exact-match results stay stable.
   */
  combatTimeline?: boolean;
};

/**
 * Why one field from an authored content pack did not make it into this
 * world. DUPLICATED from content-schema's `DropReason` (intake.ts:80-85),
 * not imported: sidecar does not take a content-schema dependency
 * (package.json), and pulling a content-schema type across that
 * boundary for a five-value closed union is not worth the layering leak.
 * Same structural-typing precedent as `IntentProfileRef` (intake.ts:114-121).
 */
export type PackIntakeDrop = {
  /** Source path, e.g. `entities[2](guard).aiProfile`. */
  path: string;
  reason:
    | 'no-runtime-field'
    | 'needs-module-vocabulary'
    | 'inert-without-pack-code'
    | 'session-scoped'
    | 'evaluated-not-mapped';
  /** Why, in one sentence a content author can act on. */
  detail: string;
};

/** One non-fatal note the content-pack gate raised while loading this world. */
export type PackIntakeNote = { path: string; message: string };

/**
 * One structured intake warning surfaced alongside dropped/advisories (for hosts calling
 * `applyContentPack` with `unresolvedAiProfile: 'warn'`, including `ai-rpg-engine sidecar --unresolved-ai-profile warn`;
 * the CLI defaults to `'fail'` and refuses instead of relaying `warnings`).
 */
export type PackIntakeWarning = {
  code: string;
  path: string;
  entityId?: string;
  profileId?: string;
  message: string;
};

/**
 * What the content-pack gate (`runLoadGate` / `applyContentPack`, both in
 * content-schema) dropped or advised while this world was built. Carried on
 * `SidecarServerOptions` and stamped onto `initialize`'s result only when
 * there is something to report (F-9b3f6d21).
 *
 * Boot-time provenance, not a live property of the world: it describes the
 * pack that was loaded when the wrapping SidecarServer was constructed, and
 * is NOT re-derived the way `packId`/`playerId`/`locationId` are (those read
 * `world.meta`/`world.playerId`/`world.locationId` live on every initialize).
 * The server invalidates its own copy the first time any session sharing the
 * Engine issues a LOAD (`rebaseAfterLoad`, server.ts) precisely because LOAD
 * can swap in a save built from a different pack, or none — a client must
 * never read a `packIntake` it received before a LOAD as describing the
 * world after it (F-9bb888dc, composes F-7d41ae63).
 */
export type PackIntakeSummary = {
  dropped: PackIntakeDrop[];
  advisories: PackIntakeNote[];
  warnings?: PackIntakeWarning[];
};

export type InitializeResult = {
  serverName: string;
  /** The engine's version — informational. Compatibility is by capability. */
  engineVersion: string;
  /** Cross-language canonical state digest specification version. */
  digest_spec_version: number;
  capabilities: ServerCapabilities;
  /** The tick the world is at right now. */
  tick: number;
  /** Pack / game id from world.meta.gameId. Additive. */
  packId?: string;
  /** Current player entity id. Additive. */
  playerId?: string;
  /** Current player location (zone) id. Additive; stamped in lockstep with playerId. */
  locationId?: string;
  /**
   * Additive (F-9b3f6d21). Present only when there is something to report.
   * Boot-time snapshot, invalidated by the first LOAD any session issues —
   * see `PackIntakeSummary` above (F-9bb888dc).
   */
  packIntake?: PackIntakeSummary;
};

// --- Errors ---------------------------------------------------------------

/** JSON-RPC 2.0 reserved codes, plus this protocol's own above -32000. */
export const ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** A method arrived before `initialize`. */
  NOT_INITIALIZED: -32000,
  /** `initialize` arrived twice. */
  ALREADY_INITIALIZED: -32001,
  /** The method exists but this server does not advertise the capability. */
  CAPABILITY_UNAVAILABLE: -32002,
  /** The sim refused the intent (an ordinary game outcome, not a wire fault). */
  ACTION_REJECTED: -32003,
  /** The session has shut down; further methods are refused. */
  SESSION_CLOSED: -32004,
  /**
   * An outbound snapshot or tick exceeded `MAX_MESSAGE_BYTES`. The frame is
   * not written — a peer that received it could not parse it.
   */
  SNAPSHOT_TOO_LARGE: -32005,
  /**
   * World state or parameters violated always-on JSON rules or (for sessions
   * that negotiated `canonicalHashes`) canonical digest rules (`error.data.code`
   * names the rule).
   */
  STATE_DIGEST_INVALID: -32006,
} as const;

// --- The reserved graveyard ----------------------------------------------

/**
 * Field names that have been REMOVED from this protocol and must never be
 * reused with a different meaning (protobuf's reserved practice).
 *
 * Empty at v1 — that is the point. It is started on day one, because a graveyard
 * added after the first removal is a graveyard missing its first occupant, and
 * the whole value of the thing is that it is never incomplete.
 *
 * Recycling a name is uniquely nasty across a process boundary: an old client
 * and a new server both accept the field and disagree about what it means, with
 * no version mismatch to catch it.
 */
export const RESERVED_FIELD_NAMES: readonly string[] = [];

/** Re-export the framed JSON-RPC envelope so tests/clients import one module. */
export type { RpcMessage } from './framing.js';

/**
 * Assert a field name is not a recycled tombstone. Called by the server when
 * building outbound payloads, so a mistake fails in this repo's tests rather
 * than in a client's rendering.
 */
export function assertNotReserved(name: string): void {
  if (RESERVED_FIELD_NAMES.includes(name)) {
    throw new Error(
      `Protocol field "${name}" is reserved: it was removed from a previous version and must not be reused. ` +
        'Pick a new name. Recycling a field name means an old client and a new server can both accept it and ' +
        'disagree about what it means, with no version mismatch to catch it.',
    );
  }
}

// --- Payload shapes -------------------------------------------------------

/**
 * One advanced tick, pushed to every client.
 *
 * `hash` is the per-tick state hash (charter §3.3, AoE/SupCom): clients DETECT
 * staleness and never correct the sim.
 */
export type TickNotification = {
  tick: number;
  hash: string;
  /**
   * Canonical cross-language hash. Present only when this session requested
   * `capabilities.canonicalHashes`.
   */
  canonicalHash?: string;
  /**
   * Snapshot generation. Ticks with `snapshotSeq` less than the last applied
   * snapshot are pre-baseline and must be dropped.
   */
  snapshotSeq?: number;
  /** Events resolved during this tick, in emission order. */
  events: WireEvent[];
  /** State changes since the previous tick, same serializer as `snapshot`. */
  delta: StatePatch[];
  /**
   * Felt presentation for this tick. Present only when this session
   * negotiated `capabilities.audio`. Never hashed.
   */
  felt?: FeltPayload;
  /**
   * Read-only C2 combat timeline projection for this tick. Present only when
   * this session negotiated `capabilities.combatTimeline`. Never hashed.
   */
  combatTimeline?: CombatTimelineSummary;
};

/**
 * A `ResolvedEvent` as it crosses the boundary.
 *
 * Numbers are QUANTIZED on the way out (charter §3.2, Overwatch) so a process
 * boundary cannot introduce float drift between the sim's value and the client's.
 */
export type WireEvent = {
  id: string;
  tick: number;
  type: string;
  actorId?: string;
  targetIds?: string[];
  payload: Record<string, unknown>;
  tags?: string[];
  visibility?: string;
  presentation?: Record<string, unknown>;
  causedBy?: string;
  /** Present only on presentation-negotiated sessions (`engine.presentAll`). */
  _channel?: string;
  /** Present only on presentation-negotiated sessions. */
  _filtered?: boolean;
};

/** One state change. `remove` carries no value; `set` carries the new one. */
export type StatePatch =
  | { op: 'set'; path: readonly (string | number)[]; value: unknown }
  | { op: 'remove'; path: readonly (string | number)[] };

export type SnapshotResult = {
  tick: number;
  hash: string;
  /** Canonical hash; present only when `capabilities.canonicalHashes`. */
  canonicalHash?: string;
  /** Snapshot generation; ticks with a lower seq are pre-baseline. */
  snapshotSeq: number;
  /** The whole world (or a projection), as a delta from an EMPTY baseline. */
  delta: StatePatch[];
  /**
   * Read-only C2 combat timeline projection. Present only when this session
   * negotiated `capabilities.combatTimeline`. Never hashed.
   */
  combatTimeline?: CombatTimelineSummary;
};

export type SubmitActionResult = {
  tick: number;
  hash: string;
  canonicalHash?: string;
  snapshotSeq?: number;
  events: WireEvent[];
  delta: StatePatch[];
  /**
   * Felt presentation for the committed turn. Present only when this session
   * negotiated `capabilities.audio`. Omitted (not `{}`) when the capability
   * is off, so existing exact-match clients stay byte-stable.
   */
  felt?: FeltPayload;
  /**
   * Read-only C2 combat timeline projection for the committed turn. Present
   * only when this session negotiated `capabilities.combatTimeline`. Omitted
   * when off; never hashed.
   */
  combatTimeline?: CombatTimelineSummary;
};

/** One scheduled cue for a renderer that owns speakers. */
export type FeltAudioCommand = {
  domain: 'voice' | 'sfx' | 'ambient' | 'music';
  action: string;
  resourceId: string;
  priority: number;
  timing: number;
  params: Record<string, unknown>;
};

/** Dialogue-only spoken line. Asides stay visual. */
export type FeltSpeaker = {
  entityId: string;
  voiceId: string;
  emotion: string;
  speed: number;
  text: string;
};

export type FeltUiEffect = {
  type: string;
  durationMs: number;
  color?: string;
};

/**
 * One composed beat for a felt client. `audio` is the cue-id contract;
 * `speaker` is the spoken line exactly once; `uiEffects` is the lie budget.
 * `tone`, `urgency`, and `interruptibility` are additive narration signals
 * (RFC 9413 tolerant-out; never hashed).
 */
export type FeltPayload = {
  audio: FeltAudioCommand[];
  speaker?: FeltSpeaker;
  uiEffects?: FeltUiEffect[];
  tone?: string;
  urgency?: string;
  interruptibility?: string;
};

export type CombatTimelineTelegraphWire = {
  intentId: string;
  actorId: string;
  label: string;
  targetIds: string[];
  countdown: number;
  interruptTags: string[];
  damageMultiplierQ?: number;
};

export type CombatTimelineInterruptedWire = {
  intentId: string;
  targetId: string;
  byActorId: string;
  label: string;
  matchedTag: string;
  tick: number;
};

export type CombatTimelineShieldWire = {
  current: number;
  max: number;
  weaknesses: string[];
};

export type CombatTimelineBrokenWire = {
  stunTurnsRemaining: number;
  brokenAtTick: number;
  restoreShieldTo: number;
};

/**
 * Presentation-only, read-only projection of C2 combat state (telegraphs,
 * interruptions, shields, and Break-stun states). Present only when the
 * session negotiated `capabilities.combatTimeline`. Never hashed.
 */
export type CombatTimelineSummary = {
  activeTelegraphs: Record<string, CombatTimelineTelegraphWire>;
  interruptedTelegraphs: CombatTimelineInterruptedWire[];
  shieldStates: Record<string, CombatTimelineShieldWire>;
  brokenEntities: Record<string, CombatTimelineBrokenWire>;
};

export type PreviewResult = {
  /** The tick the preview ran FROM. The world is unchanged at this tick. */
  tick: number;
  /** The hash BEFORE, which must equal the hash after — proven, not asserted. */
  hash: string;
  events: WireEvent[];
};

export type ReplayParams = {
  fromTick?: number;
  toTick?: number;
  type?: string;
  typePrefix?: string;
  actorId?: string;
  limit?: number;
};

export type ReplayResult = {
  fromTick: number;
  toTick: number;
  events: WireEvent[];
};

export type AvailableActionExpansionWire = {
  targetIds?: string[];
  toolId?: string;
  parameters?: Record<string, string | number | boolean>;
  label?: string;
};

export type AvailableActionWire = {
  verb: string;
  available: boolean;
  reason?: string;
  expansions?: AvailableActionExpansionWire[];
};

export type ListActionsResult = {
  actorId: string;
  actions: AvailableActionWire[];
};

export type SaveResult = {
  /** `Engine.serialize()` — rngState + actionLog. Not a SNAPSHOT delta. */
  serialized: string;
  tick: number;
};

export type LoadResult = {
  tick: number;
  hash: string;
  canonicalHash?: string;
  snapshotSeq: number;
};

export type RebaseAfterLoadResult =
  | { ok: true; snapshotSeq: number }
  | { ok: false; snapshotSeq: number; code?: string; error: string };
