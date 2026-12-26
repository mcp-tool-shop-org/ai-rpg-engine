// Shared diagnostic text sanitization (zero circular deps between gate.ts and intake.ts).

/** Default length cap when echoing untrusted ids into diagnostic paths and messages. */
export const MAX_DIAGNOSTIC_ID_LENGTH = 64;

/**
 * Escape control, ANSI escape, and Unicode line/bidi characters and cap length
 * so untrusted pack ids or keys cannot inject raw terminal sequences or log lines.
 */
export function sanitizeDiagnosticText(raw: unknown, maxLength = MAX_DIAGNOSTIC_ID_LENGTH): string {
  const text = typeof raw === 'string' ? raw : String(raw);
  const capped = text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
  let out = '';
  for (let i = 0; i < capped.length; i++) {
    const code = capped.charCodeAt(i);
    if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, '0')}`;
    } else if (
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += capped[i];
    }
  }
  return out;
}
