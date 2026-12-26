# framing.gd — Content-Length framed JSON-RPC, matching packages/sidecar/src/framing.ts.
#
# Godot's JSONRPC helper class does not speak Content-Length, does not reassemble
# split TCP chunks, and does not honor the 16 MiB ceiling / resync-on-bad-header
# behaviour. This is that layer. Shared test vectors: fixtures/split-frames.json.
extends RefCounted
class_name SidecarFraming

const MAX_MESSAGE_BYTES := 16 * 1024 * 1024
const MAX_HEADER_BYTES := 8 * 1024
const _CONTENT_LENGTH_PREFIX := "content-length:"

signal message_received(msg: Dictionary)
signal framing_error(kind: String, detail: String)

var _chunks: Array[PackedByteArray] = []
var _buffered_bytes: int = 0
var _expected_body_length: int = -1
var _discard_remaining: int = 0
var _discard_just_started: bool = false
var _scan_offset: int = 0
var _header_buf: PackedByteArray = PackedByteArray()
## True when the most recently emitted framing_error declared a body length > MAX_MESSAGE_BYTES.
var last_error_oversize_body: bool = false


func push(chunk: PackedByteArray) -> void:
	if chunk.is_empty():
		return
	_chunks.append(chunk)
	_buffered_bytes += chunk.size()
	_drain()


func push_text(chunk: String) -> void:
	push(chunk.to_utf8_buffer())


func reset() -> void:
	_clear_buffer()
	_discard_remaining = 0
	_discard_just_started = false
	last_error_oversize_body = false


func encode_message(message: Dictionary) -> PackedByteArray:
	var body := JSON.stringify(message)
	var body_bytes := body.to_utf8_buffer()
	if body_bytes.size() > MAX_MESSAGE_BYTES:
		var method := str(message.get("method", ""))
		if method == "snapshot":
			push_error("SNAPSHOT_TOO_LARGE: encoded snapshot message is %d bytes; ceiling is %d. Retry snapshot with omitEventLog: true or collections." % [body_bytes.size(), MAX_MESSAGE_BYTES])
		elif method == "replay":
			push_error("SNAPSHOT_TOO_LARGE: encoded replay message is %d bytes; ceiling is %d. Retry replay with a narrower fromTick/toTick range or a smaller limit." % [body_bytes.size(), MAX_MESSAGE_BYTES])
		elif not method.is_empty():
			push_error("SNAPSHOT_TOO_LARGE: encoded %s message is %d bytes; ceiling is %d. Reduce the message payload size and retry." % [method, body_bytes.size(), MAX_MESSAGE_BYTES])
		else:
			push_error("SNAPSHOT_TOO_LARGE: encoded message is %d bytes; ceiling is %d. Reduce the message payload size and retry." % [body_bytes.size(), MAX_MESSAGE_BYTES])
		return PackedByteArray()
	var header := "Content-Length: %d\r\n\r\n" % body_bytes.size()
	var out := header.to_utf8_buffer()
	out.append_array(body_bytes)
	return out


func _clear_buffer() -> void:
	_chunks.clear()
	_buffered_bytes = 0
	_expected_body_length = -1
	_scan_offset = 0
	_header_buf = PackedByteArray()


func _peek_prefix(max_len: int) -> PackedByteArray:
	var need := mini(max_len, _buffered_bytes)
	var out := PackedByteArray()
	if need <= 0:
		return out
	for c in _chunks:
		if need <= 0:
			break
		if c.size() <= need:
			out.append_array(c)
			need -= c.size()
		else:
			out.append_array(c.slice(0, need))
			need = 0
	return out


func _take_bytes(n: int) -> PackedByteArray:
	var out := PackedByteArray()
	if n <= 0:
		return out
	var remaining := n
	while remaining > 0 and not _chunks.is_empty():
		var head: PackedByteArray = _chunks[0]
		if head.size() <= remaining:
			_chunks.pop_front()
			out.append_array(head)
			remaining -= head.size()
		else:
			out.append_array(head.slice(0, remaining))
			_chunks[0] = head.slice(remaining)
			remaining = 0
	_buffered_bytes -= n
	return out


func _drop_bytes(max_bytes: int) -> int:
	var dropped := 0
	var remaining := max_bytes
	while remaining > 0 and not _chunks.is_empty():
		var head: PackedByteArray = _chunks[0]
		if head.size() <= remaining:
			_chunks.pop_front()
			_buffered_bytes -= head.size()
			remaining -= head.size()
			dropped += head.size()
		else:
			_chunks[0] = head.slice(remaining)
			_buffered_bytes -= remaining
			dropped += remaining
			remaining = 0
	return dropped


func _drain() -> void:
	while true:
		if _discard_remaining > 0:
			if _discard_just_started:
				if _buffered_bytes == 0:
					return
				var prefix_len := mini(_buffered_bytes, _CONTENT_LENGTH_PREFIX.length())
				var prefix_str := _peek_prefix(prefix_len).get_string_from_ascii().to_lower()
				if _CONTENT_LENGTH_PREFIX.begins_with(prefix_str):
					if prefix_len < _CONTENT_LENGTH_PREFIX.length():
						return
					# Peer resynchronised directly with a new Content-Length header.
					_discard_remaining = 0
					_discard_just_started = false
					_scan_offset = 0
					continue
				_discard_just_started = false
			var dropped := _drop_bytes(_discard_remaining)
			_discard_remaining -= dropped
			if _discard_remaining > 0:
				return
			_scan_offset = 0
			continue

		if _expected_body_length < 0:
			# Pull at most MAX_HEADER_BYTES + 4 bytes into _header_buf while searching for \r\n\r\n.
			var header_budget := MAX_HEADER_BYTES + 4 - _header_buf.size()
			if header_budget > 0 and _buffered_bytes > 0:
				var pull := mini(header_budget, _buffered_bytes)
				_header_buf.append_array(_take_bytes(pull))

			var header_end := _find_crlfcrlf(_header_buf, _scan_offset)
			if header_end < 0:
				if _header_buf.size() >= MAX_HEADER_BYTES + 4:
					last_error_oversize_body = false
					framing_error.emit("oversize", "header exceeded %d bytes without a terminator" % MAX_HEADER_BYTES)
					_clear_buffer()
					return
				_scan_offset = maxi(0, _header_buf.size() - 3)
				return

			if header_end > MAX_HEADER_BYTES:
				last_error_oversize_body = false
				framing_error.emit("oversize", "header exceeded %d bytes without a terminator" % MAX_HEADER_BYTES)
				_clear_buffer()
				return

			var header := _header_buf.slice(0, header_end).get_string_from_utf8()
			var leftover := _header_buf.slice(header_end + 4)
			_header_buf = PackedByteArray()
			_scan_offset = 0
			if not leftover.is_empty():
				_chunks.push_front(leftover)
				_buffered_bytes += leftover.size()

			var parsed_header := _parse_content_length(header)
			if not bool(parsed_header.get("ok", false)):
				var oversize_len := int(parsed_header.get("oversize_length", -1))
				var is_oversize_body := bool(parsed_header.get("oversize_body", false)) or oversize_len > MAX_MESSAGE_BYTES
				last_error_oversize_body = is_oversize_body
				if is_oversize_body:
					_discard_remaining = oversize_len if oversize_len > MAX_MESSAGE_BYTES else 9007199254740991
					_discard_just_started = true
				framing_error.emit(str(parsed_header.get("kind", "malformed-header")), str(parsed_header.get("detail", "")))
				continue

			_expected_body_length = int(parsed_header["length"])

		if _buffered_bytes < _expected_body_length:
			return

		var body_length := _expected_body_length
		_expected_body_length = -1
		var body := _take_bytes(body_length).get_string_from_utf8()

		var parsed: Variant = JSON.parse_string(body)
		if typeof(parsed) != TYPE_DICTIONARY:
			last_error_oversize_body = false
			framing_error.emit("parse-error", "message body must be a JSON object")
			continue
		message_received.emit(parsed as Dictionary)


func _parse_content_length(header: String) -> Dictionary:
	var lines := header.split("\r\n")
	var found: int = -1
	var re := RegEx.new()
	re.compile("^(?i)content-length:\\s*(\\d+)$")
	for line in lines:
		var lower := line.to_lower()
		if not lower.begins_with(_CONTENT_LENGTH_PREFIX):
			continue
		if found >= 0:
			return {
				"ok": false,
				"kind": "malformed-header",
				"detail": "duplicate Content-Length header",
			}
		var m := re.search(line)
		if m == null:
			return {
				"ok": false,
				"kind": "bad-length",
				"detail": "invalid Content-Length header: %s" % line,
			}
		var raw_digits := m.get_string(1)
		var normalized := raw_digits.lstrip("0")
		if normalized.is_empty():
			normalized = "0"
		# Guard against 64-bit integer overflow before calling int().
		if normalized.length() > 15:
			return {
				"ok": false,
				"kind": "bad-length",
				"detail": "Content-Length %s is out of range" % raw_digits,
				"oversize_length": 9007199254740991,
				"oversize_body": true,
			}
		var n := int(normalized)
		if n < 0 or n > MAX_MESSAGE_BYTES:
			var is_oversize := n > MAX_MESSAGE_BYTES
			return {
				"ok": false,
				"kind": "bad-length",
				"detail": "Content-Length %s is out of range" % raw_digits,
				"oversize_length": n if is_oversize else -1,
				"oversize_body": is_oversize,
			}
		found = n
	if found < 0:
		return {
			"ok": false,
			"kind": "malformed-header",
			"detail": "no Content-Length in header: %s" % header,
		}
	return { "ok": true, "length": found }


func _find_crlfcrlf(buf: PackedByteArray, start_offset: int = 0) -> int:
	var n := buf.size()
	if n < 4:
		return -1
	var start := maxi(0, start_offset)
	for i in range(start, n - 3):
		if buf[i] == 13 and buf[i + 1] == 10 and buf[i + 2] == 13 and buf[i + 3] == 10:
			return i
	return -1
