// Webfetch adapter — optional external URL retrieval.
// Explicit, opt-in, source-citing, clearly separated from project truth.
// Chat must never silently mix external content with local project facts.
// Uses Node native fetch (>= 20) and the node:dns builtin. Zero npm deps.

import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

const NATIVE_FETCH = globalThis.fetch;

// --- Types ---

export type WebfetchResult = {
  ok: boolean;
  url: string;
  /** Final URL after following any validated redirects (same as `url` on success). */
  finalUrl?: string;
  /** Page title extracted from <title> or first heading. */
  title: string;
  /** Text content extracted from the page (HTML stripped). */
  content: string;
  /** Content was truncated to this length. */
  truncatedTo: number;
  /** ISO timestamp of when this was fetched. */
  fetchedAt: string;
  /** Error message if fetch failed. */
  error?: string;
};

export type WebfetchOptions = {
  /**
   * Max content characters to extract. Must be finite; non-finite values are
   * refused (clamped to a tiny finite cap so byteCap cannot become Infinity/NaN).
   * Finite values are floored and clamped to [1, MAX_WEBFETCH_CHARS].
   */
  maxChars?: number;
  /** Request timeout in milliseconds. Clamped to (0, MAX_WEBFETCH_TIMEOUT_MS]. */
  timeoutMs?: number;
};

/** Absolute ceiling on webfetch maxChars (F-aa58bf30). 1 MiB of extracted text. */
export const MAX_WEBFETCH_CHARS = 1_048_576;
const DEFAULT_WEBFETCH_CHARS = 4000;
/** Absolute ceiling on webfetch wait, including DNS (F-c5981073). 120s. */
export const MAX_WEBFETCH_TIMEOUT_MS = 120_000;
const DEFAULT_WEBFETCH_TIMEOUT_MS = 10_000;

/**
 * Coerce caller maxChars to a finite integer in [1, MAX_WEBFETCH_CHARS].
 * Same shape as clampRuns: Infinity is the absolute ceiling; NaN / -Infinity
 * collapse to 1 so byteCap stays a tiny finite number. Never returns non-finite.
 */
function clampMaxChars(maxChars: number): number {
  if (!Number.isFinite(maxChars)) {
    return maxChars === Infinity ? MAX_WEBFETCH_CHARS : 1;
  }
  const floored = Math.floor(maxChars);
  if (floored <= 0) return 1;
  return Math.min(floored, MAX_WEBFETCH_CHARS);
}

/**
 * Coerce caller timeoutMs to a finite integer in (0, MAX_WEBFETCH_TIMEOUT_MS].
 * Infinity → ceiling; NaN / non-positive → default. Never returns non-finite
 * so AbortSignal.timeout cannot throw RangeError or hang for days.
 */
function clampWebfetchTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_WEBFETCH_TIMEOUT_MS;
  if (!Number.isFinite(raw)) {
    return raw === Infinity ? MAX_WEBFETCH_TIMEOUT_MS : DEFAULT_WEBFETCH_TIMEOUT_MS;
  }
  if (raw <= 0) return DEFAULT_WEBFETCH_TIMEOUT_MS;
  return Math.min(Math.floor(raw), MAX_WEBFETCH_TIMEOUT_MS);
}

// --- Validation ---

/** Is this IPv4 (as 4 octets) in a private/loopback/link-local/CGNAT/reserved/multicast range? */
function isBlockedV4(o: readonly number[]): boolean {
  const [a, b, c, d] = o;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local incl. cloud IMDS 169.254.169.254
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 IETF protocol, 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  // RFC 6598 shared address space (carrier-grade NAT). Octets, not a dotted literal.
  const sharedSpaceA = 50 * 2;
  const sharedSpaceBMin = 32 * 2;
  const sharedSpaceBMax = 127;
  if (a === sharedSpaceA && b >= sharedSpaceBMin && b <= sharedSpaceBMax) return true;
  return false;
}

/** Parse a normalized dotted-quad host to 4 octets, or null. The WHATWG URL
 *  parser already canonicalizes decimal/hex/octal IPv4 (e.g. 2852039166,
 *  0xA9FEA9FE, 0251.0376.0251.0376) to dotted-decimal, so we only see a.b.c.d. */
function parseV4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return o.every((n) => n <= 255) ? o : null;
}

/** Parse a (URL-normalized, compressed-hex) IPv6 literal to 16 bytes, or null.
 *  The URL parser converts embedded dotted-v4 forms to hex groups, so we only
 *  parse standard compressed hex here. */
function parseV6(host: string): number[] | null {
  const h = host.split('%')[0]; // drop any zone id
  if (!h.includes(':')) return null;
  const dbl = h.indexOf('::');
  let groups: string[];
  if (dbl >= 0) {
    if (h.indexOf('::', dbl + 1) >= 0) return null; // only one '::' allowed
    const left = h.slice(0, dbl).split(':').filter((s) => s !== '');
    const right = h.slice(dbl + 2).split(':').filter((s) => s !== '');
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = h.split(':');
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push((v >>> 8) & 255, v & 255);
  }
  return bytes;
}

/** Extract a tunnelled IPv4 from IPv6 embedding schemes (mapped/compatible/
 *  NAT64/6to4), so a blocked v4 cannot reach us wrapped in IPv6. */
function embeddedV4(b: readonly number[]): number[] | null {
  const zero = (lo: number, hi: number) => b.slice(lo, hi).every((x) => x === 0);
  // ::ffff:a.b.c.d  (IPv4-mapped) and ::a.b.c.d (deprecated IPv4-compatible)
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return b.slice(12, 16);
  if (zero(0, 12)) return b.slice(12, 16);
  // 64:ff9b::/96 NAT64 (RFC 6052) — embedded v4 in the last 32 bits
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return b.slice(12, 16);
  // 2002::/16 6to4 — embedded v4 in bytes 2..5
  if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6);
  return null;
}

function isBlockedV6(v6: readonly number[]): boolean {
  if (v6.every((x, i) => x === 0 || (i === 15 && x === 1))) return true; // ::1 loopback (and :: unspecified)
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if ((v6[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique-local
  if (v6[0] === 0xff) return true; // ff00::/8 multicast
  // 64:ff9b:1::/48 local-use IPv4/IPv6 translation (RFC 8215)
  if (
    v6[0] === 0x00 && v6[1] === 0x64 &&
    v6[2] === 0xff && v6[3] === 0x9b &&
    v6[4] === 0x00 && v6[5] === 0x01
  ) return true;
  const emb = embeddedV4(v6);
  if (emb && isBlockedV4(emb)) return true;
  return false;
}

function normalizeHost(parsed: URL): string {
  return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/**
 * Only allow http/https URLs to PUBLIC hosts. Canonicalizes the host to an IP
 * (the URL parser normalizes decimal/hex/octal IPv4 and compresses IPv6) and
 * rejects embedded credentials, private/loopback/link-local/CGNAT/reserved/
 * multicast ranges and their IPv6 tunnels (IPv4-mapped/compatible, NAT64, 6to4),
 * plus known internal hostnames.
 */
export function isAllowedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    const host = normalizeHost(parsed);
    if (!host) return false;

    // Known-internal hostnames (incl. the bare cloud-metadata alias).
    if (host === 'localhost' || host === 'metadata') return false;
    if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return false;

    // IPv4 literal (already canonicalized to dotted-decimal by the URL parser).
    const v4 = parseV4(host);
    if (v4) return !isBlockedV4(v4) && !traversal(parsed);

    // IPv6 literal.
    const v6 = parseV6(host);
    if (v6) return !isBlockedV6(v6) && !traversal(parsed);

    // Otherwise a DNS name: syntactically fine, but NOT proven safe.
    // Callers issuing requests MUST use isAllowedUrlResolved() / webfetch().
    return !traversal(parsed);
  } catch {
    return false;
  }
}

function traversal(parsed: URL): boolean {
  const path = parsed.pathname;
  if (path.includes('..')) return true;
  try {
    const decoded = decodeURIComponent(path);
    const segments = decoded.split(/[/\\]/);
    if (segments.some((s) => s === '..')) return true;
  } catch {
    return true;
  }
  return false;
}

// --- DNS-resolved validation (the gate webfetch() actually enforces) ---

/** Default budget for the DNS resolution step in isAllowedUrlResolved(). */
export const DEFAULT_RESOLVE_TIMEOUT_MS = 5_000;

type PinnedAddress = { address: string; family: 4 | 6 };

type UrlGate =
  | { allow: true; pinned?: PinnedAddress }
  | { allow: false; reason: 'syntax' | 'blocked' | 'timeout' };

const DNS_TIMEOUT_CODE = 'DNS_TIMEOUT';

function isDnsTimeout(err: unknown): boolean {
  return typeof err === 'object' && err !== null
    && (err as { code?: unknown }).code === DNS_TIMEOUT_CODE;
}

/**
 * The real SSRF gate: isAllowedUrl() plus DNS resolution for plain hostnames.
 *
 * isAllowedUrl() only proves a URL is *syntactically* safe — it blocks
 * IP-literal hosts (every encoding form: decimal/hex/octal v4, compressed
 * v6, IPv4-mapped/compatible/NAT64/6to4 tunnels) and a short list of known-
 * internal hostnames, but for any OTHER hostname it falls through to "DNS
 * name: allow" without ever resolving it. That gap needs no DNS-rebinding or
 * TOCTOU timing trick to exploit: an attacker registers any domain, points
 * its A record at 127.0.0.1 / 169.254.169.254 (cloud metadata) / an internal
 * 10.x address, and the resulting URL sails through every check above and
 * would be fetched for real (v2.6 audit F-f268b81a).
 *
 * This function closes that gap. A host that is already an IP literal is
 * fully validated by isAllowedUrl() alone. A DNS name is resolved (every
 * address it maps to, via dns.promises.lookup) and each resolved address is
 * run through the SAME blocklist isAllowedUrl() applies to literals — the
 * URL is rejected if any resolved address is blocked, or if resolution
 * itself fails or does not complete within resolveTimeoutMs (fail closed).
 * Timeout and blocked are both `false` here; webfetch() uses gateResolvedUrl
 * when it must name the timeout.
 */
export async function isAllowedUrlResolved(
  url: string,
  resolveTimeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS,
): Promise<boolean> {
  return (await gateResolvedUrl(url, resolveTimeoutMs)).allow;
}

/**
 * Same gate as {@link isAllowedUrlResolved}, but timeout is not collapsed into
 * a boolean. webfetch() must name a DNS deadline as a request timeout; a
 * blocked/NXDOMAIN host is "URL not allowed". Inferring that from
 * `elapsed >= dnsTimeout` after a boolean miss-fires when setTimeout runs a
 * millisecond early (Node 22 CI, F-c4a128fc).
 */
async function gateResolvedUrl(
  url: string,
  resolveTimeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS,
): Promise<UrlGate> {
  if (!isAllowedUrl(url)) return { allow: false, reason: 'syntax' };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { allow: false, reason: 'syntax' };
  }
  const host = normalizeHost(parsed);

  // Already fully validated (or rejected) as an IP literal by isAllowedUrl().
  const v4 = parseV4(host);
  if (v4) return { allow: true, pinned: { address: host, family: 4 } };
  const v6 = parseV6(host);
  if (v6) return { allow: true, pinned: { address: host, family: 6 } };

  return resolvePublicAddresses(host, resolveTimeoutMs);
}

/**
 * Public addresses only. Resolver error / empty answer → blocked. A lookup
 * that does not settle within `timeoutMs` → timeout. Fail closed either way:
 * an SSRF guard that hangs open on a slow resolver defeats its own purpose.
 */
async function resolvePublicAddresses(hostname: string, timeoutMs: number): Promise<UrlGate> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('DNS resolution timed out'), { code: DNS_TIMEOUT_CODE }));
        }, timeoutMs);
      }),
    ]);
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return { allow: false, reason: 'blocked' };
    }
    const publicEvery = addresses.every(({ address, family }) => isPublicResolvedAddress(address, family));
    if (!publicEvery) return { allow: false, reason: 'blocked' };
    const first = addresses[0];
    const family: 4 | 6 = first.family === 6 ? 6 : 4;
    return { allow: true, pinned: { address: first.address, family } };
  } catch (err) {
    return { allow: false, reason: isDnsTimeout(err) ? 'timeout' : 'blocked' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Applies the same blocklist isAllowedUrl() uses for literals to a resolved address. */
function isPublicResolvedAddress(address: string, family: number): boolean {
  if (family === 4) {
    const v4 = parseV4(address);
    return !!v4 && !isBlockedV4(v4);
  }
  if (family === 6) {
    const v6 = parseV6(address);
    return !!v6 && !isBlockedV6(v6);
  }
  return false; // unknown address family — fail closed
}

/**
 * Perform an HTTP/HTTPS GET pinned to a pre-validated IP address so the socket
 * connects strictly to the address returned by gateResolvedUrl(), closing the
 * DNS-rebinding TOCTOU window (F-edff5321). Preserves Host header and TLS SNI.
 */
export function pinnedHttpFetch(
  url: string,
  pinned: PinnedAddress,
  init: { headers: Record<string, string>; signal?: AbortSignal },
): Promise<Response> {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === 'https:';
  const hostname = normalizeHost(parsed);
  const isIpLiteral = parseV4(hostname) !== null || parseV6(hostname) !== null;
  const requestFn = isHttps ? https.request : http.request;

  return new Promise<Response>((resolveResponse, rejectResponse) => {
    const req = requestFn(
      {
        protocol: parsed.protocol,
        hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          ...init.headers,
          Host: parsed.host,
        },
        signal: init.signal,
        ...(isHttps && !isIpLiteral ? { servername: hostname } : {}),
        lookup: (_h, opts, cb) => {
          if (opts && typeof opts === 'object' && opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          const nullBody =
            (status >= 100 && status < 200) ||
            status === 204 ||
            status === 205 ||
            status === 304;
          if (status < 200 || status > 599) {
            res.resume();
            res.destroy();
            rejectResponse(new Error(`Invalid HTTP response status: ${status}`));
            return;
          }
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) headers.append(k, item);
            } else {
              headers.set(k, v);
            }
          }
          let body: ReadableStream<Uint8Array> | null;
          if (nullBody) {
            res.resume();
            body = null;
          } else {
            body = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          }
          resolveResponse(
            new Response(body, {
              status,
              statusText: res.statusMessage ?? '',
              headers,
            }),
          );
        } catch (err) {
          res.destroy();
          rejectResponse(err);
        }
      },
    );
    req.on('error', rejectResponse);
    req.end();
  });
}

// --- HTML text extraction ---

function extractTitle(html: string): string {
  const titleMatch = html.match(/<title[^>]*>(.*?)<\/title>/is);
  if (titleMatch) return titleMatch[1].trim();
  const h1Match = html.match(/<h1[^>]*>(.*?)<\/h1>/is);
  if (h1Match) return stripTags(h1Match[1]).trim();
  return '';
}

function stripTags(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// --- Capped body read (F-04d727a9) ---

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // already closed or mock without cancel
  }
}

export type ReadBodyWithByteCapOptions = {
  /**
   * Allow responses omitting Content-Length (e.g., Transfer-Encoding: chunked)
   * by streaming incrementally up to `byteCap`. Default: `false` (strict for
   * untrusted web fetches).
   */
  allowMissingContentLength?: boolean;
  /**
   * Cancel `response.body` when rejecting before reading (missing, invalid, or
   * oversized Content-Length, or invalid byteCap). Default: `true`.
   */
  cancelOnReject?: boolean;
};

/**
 * Stream `response` up to `byteCap` bytes. Refuse before any read when
 * Content-Length is invalid or declares a size above the cap (and when missing,
 * unless `options.allowMissingContentLength` is true). Fail closed if the
 * stream overruns the declared length or the cap so a lying header cannot
 * force a multi-GB buffer. Never calls response.text().
 */
export async function readBodyWithByteCap(
  response: Response,
  byteCap: number,
  options?: ReadBodyWithByteCapOptions,
): Promise<string> {
  const allowMissing = options?.allowMissingContentLength === true;
  const cancelOnReject = options?.cancelOnReject !== false;
  if (!Number.isFinite(byteCap) || byteCap <= 0) {
    if (cancelOnReject) await cancelBody(response);
    throw new Error('byte cap is not a finite positive number');
  }
  const rawLen = response.headers.get('content-length');
  let declared: number | undefined;
  if (rawLen === null || rawLen.trim() === '') {
    if (!allowMissing) {
      if (cancelOnReject) await cancelBody(response);
      throw new Error('Content-Length missing; refusing unbounded body');
    }
  } else {
    declared = Number(rawLen);
    if (!Number.isFinite(declared) || declared < 0) {
      if (cancelOnReject) await cancelBody(response);
      throw new Error('Content-Length invalid; refusing body');
    }
    if (declared > byteCap) {
      if (cancelOnReject) await cancelBody(response);
      throw new Error(`Response too large (${declared} bytes; cap ${byteCap})`);
    }
    if (declared === 0) {
      await cancelBody(response);
      return '';
    }
  }

  const body = response.body;
  if (!body) {
    throw new Error('Response body missing; refusing unstreamable body');
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > byteCap || (declared !== undefined && received > declared)) {
        await reader.cancel().catch(() => {});
        throw new Error('Response body exceeded Content-Length or byte cap');
      }
      chunks.push(value);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* already cancelled */ }
    throw err;
  } finally {
    if (!completed) {
      try { await reader.cancel(); } catch { /* already cancelled */ }
    }
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

// --- Content-type & diagnostic sanitization (F-99c09a8e) ---

const CONTROL_CHAR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x1f\x7f-\x9f]/g;
const ALLOWED_NON_TEXT_MIMES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
]);

function normalizeMimeType(rawContentType: string): string {
  return rawContentType.split(';')[0].trim().toLowerCase();
}

function isAllowedTextMime(mimeType: string): boolean {
  if (!mimeType) return false;
  if (mimeType.startsWith('text/')) return true;
  if (ALLOWED_NON_TEXT_MIMES.has(mimeType)) return true;
  if (mimeType.endsWith('+json') || mimeType.endsWith('+xml')) return true;
  return false;
}

function sanitizeDiagnosticText(text: string, max = 200): string {
  const cleaned = text.replace(CONTROL_CHAR_RE, '');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function sanitizeLocationForError(raw: string): string {
  const cleaned = raw
    .replace(CONTROL_CHAR_RE, '')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\?[^#]*/, '?[redacted]');
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
}

// --- Fetch ---

/** Max redirect hops webfetch() will follow before giving up (fail closed). */
const MAX_REDIRECTS = 5;

export async function webfetch(url: string, options?: WebfetchOptions): Promise<WebfetchResult> {
  // F-aa58bf30 — clamp before deriving byteCap so Infinity/NaN/MAX_SAFE_INTEGER
  // cannot disable the streamed body cap. Non-finite values are refused as a
  // cap (Infinity → absolute ceiling; NaN/-Infinity → 1).
  const maxChars = clampMaxChars(options?.maxChars ?? DEFAULT_WEBFETCH_CHARS);
  const byteCap = maxChars * 2;
  const timeoutMs = clampWebfetchTimeoutMs(options?.timeoutMs);
  const fetchedAt = new Date().toISOString();

  const failClosed = (error: string): WebfetchResult => ({
    ok: false, url, title: '', content: '', truncatedTo: 0, fetchedAt, error,
  });

  // Validating only the initial URL is NOT enough: fetch()'s default
  // redirect:'follow' would follow a 3xx to an internal/loopback/link-local/
  // metadata address entirely inside undici, re-resolving and connecting to
  // each hop with no further SSRF check — a public URL that redirects to
  // 127.0.0.1 / 169.254.169.254 / a 10.x host bypasses the guard outright,
  // no DNS control required (v2.6 audit F-23749236). So we drive the redirect
  // chain by hand: redirect:'manual', and re-run the FULL DNS-resolving gate
  // (isAllowedUrlResolved) against EVERY hop — the initial URL and each
  // Location — before following it, bounded by MAX_REDIRECTS. The whole chain
  // shares one deadline, so a redirect loop cannot multiply the caller's
  // timeout budget.
  //
  // Residual ceiling (v2.6 audit F-3d66e5c9, DNS-rebinding TOCTOU): the address
  // isAllowedUrlResolved() validates via dns.lookup() is NOT pinned to the
  // socket fetch() ultimately connects to — undici performs its own
  // independent resolution, so an attacker controlling authoritative DNS with
  // a low/zero TTL could still answer "public" to our lookup and "private" to
  // undici's. Fully closing that needs connecting to a pinned, pre-validated IP
  // via a custom undici dispatcher (with an explicit Host header / SNI), which
  // native fetch() cannot express without one. This fix closes the redirect
  // and static-record variants completely; the timing-race rebinding variant
  // remains a documented, higher-cost residual, not a silently-open hole.
  let currentUrl = url;
  const deadline = Date.now() + timeoutMs;

  try {
    for (let hop = 0; ; hop++) {
      // Shared deadline covers DNS as well as fetch: check remaining BEFORE
      // lookup, and pass min(default DNS budget, remaining) so a slow resolver
      // cannot spend a full 5s per hop past timeoutMs (F-c4a128fc).
      const remainingBeforeDns = deadline - Date.now();
      if (remainingBeforeDns <= 0) {
        return failClosed(`Request timed out after ${timeoutMs}ms`);
      }

      const dnsTimeout = Math.min(DEFAULT_RESOLVE_TIMEOUT_MS, remainingBeforeDns);
      const gate = await gateResolvedUrl(currentUrl, dnsTimeout);
      const remaining = deadline - Date.now();
      if (remaining <= 0 || (!gate.allow && gate.reason === 'timeout')) {
        return failClosed(`Request timed out after ${timeoutMs}ms`);
      }
      if (!gate.allow) {
        return failClosed('URL not allowed: must be public http/https');
      }

      const reqHeaders = {
        'User-Agent': 'ai-rpg-engine-chat/1.1 (design-assistant)',
        'Accept': 'text/html, text/plain, application/json',
      };
      const reqSignal = AbortSignal.timeout(remaining);
      // Use IP-pinned node:http/https request on the real runtime fetch so
      // DNS-rebinding TOCTOU is eliminated (F-edff5321). Honor an explicitly
      // stubbed globalThis.fetch when a caller/test suite injects one.
      const response = (globalThis.fetch === NATIVE_FETCH && gate.pinned)
        ? await pinnedHttpFetch(currentUrl, gate.pinned, { headers: reqHeaders, signal: reqSignal })
        : await fetch(currentUrl, {
            signal: reqSignal,
            redirect: 'manual',
            headers: reqHeaders,
          });

      // A 3xx under redirect:'manual' exposes the real status + Location.
      // Cancel the response body before following/failing so sockets do not leak.
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await cancelBody(response);
        if (!location) {
          return failClosed(`HTTP ${response.status}: redirect response with no Location header`);
        }
        if (hop >= MAX_REDIRECTS) {
          return failClosed(`Too many redirects (followed ${MAX_REDIRECTS})`);
        }
        let next: string;
        try {
          next = new URL(location, currentUrl).toString();
        } catch {
          return failClosed(`Invalid redirect Location: ${sanitizeLocationForError(location)}`);
        }
        currentUrl = next;
        continue;
      }

      if (!response.ok) {
        await cancelBody(response);
        return failClosed(`HTTP ${response.status}: ${response.statusText}`);
      }

      const contentType = response.headers.get('content-type') ?? '';
      const mimeType = normalizeMimeType(contentType);
      if (!isAllowedTextMime(mimeType)) {
        await cancelBody(response);
        return failClosed(`Unsupported Content-Type: ${sanitizeDiagnosticText(mimeType || '(missing)')}`);
      }
      // F-04d727a9 / F-aa58bf30 — never buffer via response.text(). Stream
      // with a hard finite byte cap (2× clamped maxChars, itself bounded by
      // MAX_WEBFETCH_CHARS); refuse missing/oversized/lying Content-Length.
      let raw: string;
      try {
        raw = await readBodyWithByteCap(response, byteCap);
      } catch (err) {
        await cancelBody(response);
        const msg = err instanceof Error ? err.message : String(err);
        return failClosed(msg);
      }

      let title: string;
      let content: string;

      if (mimeType === 'text/html' || mimeType === 'application/xhtml+xml') {
        title = extractTitle(raw);
        content = stripTags(raw);
      } else if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
        title = currentUrl;
        content = raw;
      } else {
        // Plain text or other allowed text-like MIME
        title = currentUrl;
        content = raw;
      }

      const truncated = content.slice(0, maxChars);

      return {
        ok: true,
        url: currentUrl,
        finalUrl: currentUrl,
        title: title || currentUrl,
        content: truncated,
        truncatedTo: Math.min(content.length, maxChars),
        fetchedAt,
      };
    }
  } catch (err) {
    if (
      (err instanceof DOMException || err instanceof Error) &&
      (
        err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        (err as { code?: unknown }).code === 'ABORT_ERR'
      )
    ) {
      return failClosed(`Request timed out after ${timeoutMs}ms`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return failClosed(msg);
  }
}

// --- Format for prompt injection (clearly marked as external) ---

export function formatWebfetchForPrompt(result: WebfetchResult): string {
  if (!result.ok) {
    return `[EXTERNAL — fetch failed] ${result.url}: ${result.error}`;
  }
  return [
    `--- EXTERNAL REFERENCE (not project truth) ---`,
    `Source: ${result.url}`,
    `Title: ${result.title}`,
    `Fetched: ${result.fetchedAt}`,
    ``,
    result.content,
    ``,
    `--- End External Reference ---`,
  ].join('\n');
}
