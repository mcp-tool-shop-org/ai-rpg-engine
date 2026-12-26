// gdscript-kit.test.ts — the shipped Godot attach kit shares framing vectors
// with Node MessageReader. Godot itself is not on this path; the pin is that
// a fixture of split Content-Length frames reconstructs the same RpcMessage.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { MessageReader, type FramingError, type RpcMessage } from './framing.js';
import { DIGEST_SPEC_VERSION } from './protocol.js';

const fixturePath = join(fileURLToPath(dirname(import.meta.url)), '..', 'gdscript', 'fixtures', 'split-frames.json');

type FixtureCase = {
  name: string;
  chunks: string[];
  messages: RpcMessage[];
  errors: string[];
};

type FixtureFile = {
  maxMessageBytes: number;
  cases: FixtureCase[];
};

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as FixtureFile;

describe('F-31094245 — GDScript framing fixture matches Node MessageReader', () => {
  it('ships the Godot attach kit next to the JS client', () => {
    const repoRoot = join(fileURLToPath(dirname(import.meta.url)), '..', '..', '..');
    const kitDir = join(repoRoot, 'packages', 'sidecar', 'gdscript');
    const gdClient = readFileSync(join(kitDir, 'sidecar_client.gd'), 'utf8');
    const vectorRunner = readFileSync(join(repoRoot, 'fixtures', 'verify_state_digest_vectors.gd'), 'utf8');

    expect(readFileSync(join(kitDir, 'framing.gd'), 'utf8')).toMatch(/Content-Length/);
    expect(readFileSync(join(kitDir, 'framing.gd'), 'utf8')).toMatch(/MAX_MESSAGE_BYTES/);
    expect(gdClient).toMatch(/SidecarAttachClient/);
    expect(gdClient).toMatch(/apply_patches/);
    expect(gdClient).toMatch(/canonical_state_hash/);
    expect(gdClient).toMatch(/try_canonical_json/);
    expect(gdClient).toMatch(/_escape_json_codepoints/);
    expect(gdClient).not.toMatch(/push_error[^\n]+\n\s*return ""/);
    expect(gdClient).toMatch(new RegExp(`const DIGEST_SPEC_VERSION := ${DIGEST_SPEC_VERSION}\\b`));
    expect(gdClient).not.toMatch(/%\.\*f/);
    expect(gdClient).not.toMatch(/\b_quantize\b/);
    expect(gdClient).toMatch(/connect_to_host/);

    // Behavioral parity checks live in fixtures/verify_state_digest_vectors.gd (executed by Godot CI).
    expect(vectorRunner).toContain('SidecarClient.new()');
    expect(vectorRunner).toContain('digest_version_warnings');
  });

  for (const c of fixture.cases) {
    it(`fixture "${c.name}" reconstructs the same RpcMessage`, () => {
      const messages: RpcMessage[] = [];
      const errors: FramingError[] = [];
      const reader = new MessageReader(
        (m) => messages.push(m),
        (e) => errors.push(e),
      );
      for (const chunk of c.chunks) reader.push(chunk);
      expect(messages).toEqual(c.messages);
      expect(errors.map((e) => e.kind)).toEqual(c.errors);
    });
  }
});

describe('F-c53b68ee — GDScript kit is awaitable and watches transport liveness', () => {
  const kitDir = join(fileURLToPath(dirname(import.meta.url)), '..', 'gdscript');
  const src = readFileSync(join(kitDir, 'sidecar_client.gd'), 'utf8');

  it('documents advance(1) as METHOD_ADVANCE with a request id', () => {
    expect(src).toMatch(/func advance\(rounds: int = 1\) -> int:/);
    expect(src).toMatch(/METHOD_ADVANCE/);
    expect(src).toMatch(/_request\(METHOD_ADVANCE,\s*\{\s*"rounds":\s*rounds\s*\}\)/);
    expect(src).toMatch(/func preview\(/);
    expect(src).toMatch(/func replay\(/);
    expect(src).toMatch(/func shutdown\(/);
    expect(src).toMatch(/signal completed\(id: int, result: Variant\)/);
  });

  it('poll watches get_status and fails _pending on NONE/ERROR without leaving it growing', () => {
    expect(src).toMatch(/get_status\(\)/);
    expect(src).toMatch(/STATUS_NONE/);
    expect(src).toMatch(/STATUS_ERROR/);
    expect(src).toMatch(/func _fail_pending\(\)/);
    expect(src).toMatch(/_pending\.clear\(\)/);
    expect(src).toMatch(/func disconnect_from_host\(\)/);
    expect(src).toContain('_fail_transport("peer closed")');
  });

  it('enforces GDScript framing and client safety guards (F-c117f0dc, F-25cd9b62, F-7610d24e)', () => {
    const framingSrc = readFileSync(join(kitDir, 'framing.gd'), 'utf8');
    expect(framingSrc).toMatch(/const MAX_HEADER_BYTES := 8 \* 1024/);
    expect(framingSrc).toContain('^(?i)content-length:\\\\s*(\\\\d+)$');
    expect(framingSrc).toContain('_discard_remaining');
    expect(framingSrc).toContain('_scan_offset');
    expect(framingSrc).toContain('duplicate Content-Length header');

    expect(src).toMatch(/const MAX_PATCH_ARRAY_SIZE := 65536/);
    expect(src).toMatch(/static func _to_array_index\(/);
    expect(src).toMatch(/if _closed:/);
    expect(src).toMatch(/var err := _socket\.put_data\(frame\)/);
    expect(src).toContain('typeof(raw_err) == TYPE_DICTIONARY');
    expect(src).toContain('if _snapshot_in_flight == 0:');
    expect(framingSrc).toContain('if _header_buf.size() >= MAX_HEADER_BYTES + 4:');
    expect(src).toContain('"requested_canonical_hashes"');
    expect(src).toContain('"requested_writes"');
  });

  it('preserves closing reasons, emits framing_fault/disconnects on oversize, checks get_data errors, and resets state on reconnect (F-039fe265, F-ed48f8e9)', () => {
    const framingSrc = readFileSync(join(kitDir, 'framing.gd'), 'utf8');
    expect(framingSrc).toMatch(/func reset\(\) -> void:/);
    expect(framingSrc).toContain('_discard_remaining = 0');
    expect(framingSrc).toContain('_discard_just_started = false');

    expect(src).toMatch(/signal closing_with_reason\(reason: String\)/);
    expect(src).toMatch(/signal framing_fault\(kind: String, detail: String\)/);
    expect(src).toContain('if got[0] != OK:');
    expect(src).toContain('_fail_transport("read error %d" % int(got[0]))');
    expect(src).toContain('framing_fault.emit(kind, detail)');
    expect(src).toContain('if kind == "oversize":');
    expect(src).toContain('closing_with_reason.emit(reason)');
    expect(src).toContain('framing.reset()');
    expect(src).toContain('_queued_ticks.clear()');
    expect(src).toContain('has_baseline = false');
    expect(src).toContain('applied_snapshot_seq = 0');
    expect(src).toContain('last_tick = -1');
    expect(src).toContain('last_hash = ""');
  });

  it('disconnects on oversize bad-length/16+ digit headers and includes last_close_reason in _fail_pending (F-4e172890, F-efbbeb4c, F-ea20ba5f)', () => {
    const framingSrc = readFileSync(join(kitDir, 'framing.gd'), 'utf8');
    expect(framingSrc).toContain('var last_error_oversize_body: bool = false');
    expect(framingSrc).toContain('"oversize_body": true');
    expect(framingSrc).toContain('"oversize_length": 9007199254740991');
    expect(framingSrc).toContain('last_error_oversize_body = is_oversize_body');

    expect(src).toContain('elif framing.last_error_oversize_body:');
    expect(src).toContain('func _session_closed_message() -> String:');
    expect(src).toContain('return "session is closed: %s" % last_close_reason');
    expect(src).toContain('var message := _session_closed_message()');
  });

  it('guards GDScript request/response, connect lifecycle, close codes, timeouts, and patch/seq types (F-12f74353, F-2e50b933, F-8f816734, F-a340b4f8, F-a45957f0, F-a80350b6, F-ba112e4c)', () => {
    const framingSrc = readFileSync(join(kitDir, 'framing.gd'), 'utf8');

    // F-12f74353: method-tailored oversize message in framing.gd
    expect(framingSrc).toContain('if method == "snapshot":');
    expect(framingSrc).toContain('elif method == "replay":');
    expect(framingSrc).toContain('Reduce the message payload size');

    // F-2e50b933: single rpc_error emission when _send() fails
    expect(src).toContain('if _pending.has(id):');

    // F-8f816734: drop unsolicited/stale non-error responses while preserving error emission
    expect(src).toContain('if pending_rec == null:');

    // F-a340b4f8: connection lifecycle signal, connect_timeout_ms, and connect-failure distinction
    expect(src).toMatch(/signal connected\(\)/);
    expect(src).toMatch(/var connect_timeout_ms: int = 0/);
    expect(src).toContain('connected.emit()');
    expect(src).toContain('_fail_transport("connection failed")');
    expect(src).toContain('connect timed out after %dms');
    expect(src).toContain('StreamPeerTCP.STATUS_CONNECTING');

    // F-a45957f0: preserve sim/closing code
    expect(src).toMatch(/signal closing_with_code\(code: String, reason: String\)/);
    expect(src).toMatch(/var last_close_code: String = ""/);
    expect(src).toContain('closing_with_code.emit(code, reason)');

    // F-a80350b6: rich timeout message, method in _fail_pending, readable error fallbacks
    expect(src).toContain('request "%s" timed out after %dms');
    expect(src).toContain('{ "id": item[0], "method": item[1] }');
    expect(src).toContain('JSON-RPC error %d');

    // F-ba112e4c: safe TYPE_ARRAY path check and safe integer checks for snapshotSeq/tick
    expect(src).toContain('if typeof(raw_path) != TYPE_ARRAY:');
    expect(src).toContain('static func _safe_int(');
  });

  it('guards non-Dictionary snapshots and drops stale/duplicate numeric-id errors (F-22ac12f9, F-689b09e7)', () => {
    // F-689b09e7: stale/duplicate non-null id guard must precede msg.has("error"),
    // while preserving id: null protocol error emission via rpc_error.
    const onMsgStart = src.indexOf('func _on_message(msg: Dictionary) -> void:');
    const staleGuardIdx = src.indexOf('if id != null and pending_rec == null:', onMsgStart);
    const errorBranchIdx = src.indexOf('if msg.has("error"):', onMsgStart);
    expect(staleGuardIdx).toBeGreaterThan(onMsgStart);
    expect(errorBranchIdx).toBeGreaterThan(staleGuardIdx);

    // F-22ac12f9: _apply_snapshot must validate TYPE_DICTIONARY before mutating state,
    // emit rpc_error(-32603, ...), and drain _snapshot_in_flight / queued ticks.
    const snapStart = src.indexOf('func _apply_snapshot(result: Variant) -> void:');
    const dictCheckIdx = src.indexOf('if typeof(result) != TYPE_DICTIONARY:', snapStart);
    const mutateIdx = src.indexOf('mirrored_state = apply_patches({},', snapStart);
    const snapEnd = src.indexOf('func _flush_queued_ticks()', snapStart);
    const snapBody = src.slice(snapStart, snapEnd);
    expect(dictCheckIdx).toBeGreaterThan(snapStart);
    expect(mutateIdx).toBeGreaterThan(dictCheckIdx);
    expect(snapBody).toContain('rpc_error.emit(-32603, "invalid snapshot response: expected Dictionary, received %s" % kind, null)');
    expect(snapBody).toContain('if _snapshot_in_flight > 0:');
    expect(snapBody).toContain('if _snapshot_in_flight == 0:');
    expect(snapBody).toContain('_flush_queued_ticks()');
  });

  it('exposes opt-in combat_timeline signal/accessor parity while preserving DIGEST_SPEC_VERSION := 2 and default initialize capabilities (F-41d318c8)', () => {
    expect(src).toMatch(/const DIGEST_SPEC_VERSION := 2\b/);
    expect(src).toContain(
      'func initialize(capabilities: Dictionary = { "notifications": true, "hashes": true, "canonicalHashes": true, "audio": true }) -> int:',
    );
    expect(src).toMatch(/signal combat_timeline_updated\(timeline: Dictionary\)/);
    expect(src).toMatch(/var last_combat_timeline: Dictionary = \{\}/);
    expect(src).toContain('func _note_combat_timeline(container: Variant) -> void:');
    expect(src).toContain('if not d.has("combatTimeline"):');
    expect(src).toContain('last_combat_timeline = (raw_tl as Dictionary).duplicate(true)');
    expect(src).toContain('combat_timeline_updated.emit(last_combat_timeline)');

    // Reset on reconnect
    const connectStart = src.indexOf('func connect_to_host(');
    const connectEnd = src.indexOf('func poll()', connectStart);
    expect(src.slice(connectStart, connectEnd)).toContain('last_combat_timeline = {}');

    // Wired into snapshot, submitAction/advance, and sim/tick
    const snapStart = src.indexOf('func _apply_snapshot(');
    const snapEnd = src.indexOf('func _flush_queued_ticks()', snapStart);
    expect(src.slice(snapStart, snapEnd)).toContain('_note_combat_timeline(snap)');

    const tickStart = src.indexOf('func _apply_tick(');
    const tickEnd = src.indexOf('func _note_position(', tickStart);
    expect(src.slice(tickStart, tickEnd)).toContain('_note_combat_timeline(tick_msg)');

    const onMsgStart = src.indexOf('func _on_message(');
    const onMsgEnd = src.indexOf('func _handle_notification(', onMsgStart);
    expect(src.slice(onMsgStart, onMsgEnd)).toContain('_note_combat_timeline(result)');
  });
});
