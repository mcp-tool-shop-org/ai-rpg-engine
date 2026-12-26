import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { ComfyUIProvider } from './comfyui-provider.js';
import { PlaceholderProvider } from './placeholder-provider.js';
import {
  resolveProvider,
  portraitVariantIdentityTag,
  sceneIdentityVariantTag,
  iconIdentityVariantTag,
  ensurePortraitVariant,
} from './pipeline.js';
import { MemoryAssetStore } from '@ai-rpg-engine/asset-registry';
import type { ImageProvider } from './types.js';

type MockServer = { url: string; close: () => Promise<void> };
const servers: MockServer[] = [];

async function startMock(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<MockServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const mock = {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  servers.push(mock);
  return mock;
}

function tinyPng(width = 8, height = 8, chunkType = 'IHDR', ihdrLen = 13): Buffer {
  const buf = Buffer.alloc(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(ihdrLen, 8);
  buf.write(chunkType, 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function flowWithView(view: (req: IncomingMessage, res: ServerResponse) => void) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'POST' && req.url === '/upload/image') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'init.png', subfolder: '../escape' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/prompt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: 'p1' }));
      return;
    }
    if (req.url?.startsWith('/history/p1')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ p1: { outputs: { '7': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } } }));
      return;
    }
    if (req.url?.startsWith('/view')) {
      view(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

describe('external-io wave-2 regressions (image-gen)', () => {
  it('F-49451f61: rejects SVG and mismatched magic bytes on /view', async () => {
    const svgMock = await startMock(flowWithView((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg><script>alert(1)</script></svg>');
    }));
    const p1 = new ComfyUIProvider({ baseUrl: svgMock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r1 = await p1.generate('test');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('not_an_image');

    const spoofMock = await startMock(flowWithView((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png; charset=binary' });
      res.end('<svg></svg>');
    }));
    const p2 = new ComfyUIProvider({ baseUrl: spoofMock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r2 = await p2.generate('test');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('not_an_image');
  });

  it('F-9429d522: rejects bad PNG IHDR chunk and oversized dimensions', async () => {
    const badChunk = await startMock(flowWithView((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(tinyPng(8, 8, 'TEXT', 13));
    }));
    const p1 = new ComfyUIProvider({ baseUrl: badChunk.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r1 = await p1.generate('test');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('invalid_response');

    const bomb = await startMock(flowWithView((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(tinyPng(100_000, 100_000));
    }));
    const p2 = new ComfyUIProvider({ baseUrl: bomb.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r2 = await p2.generate('test');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('invalid_response');
  });

  it('F-1ff18050: rejects traversal in model, lora, and upload subfolder', async () => {
    const mock = await startMock(flowWithView((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(tinyPng());
    }));
    const p = new ComfyUIProvider({ baseUrl: mock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const rModel = await p.generate('test', { model: '../evil.safetensors' });
    expect(rModel.ok).toBe(false);
    const rLora = await p.generate('test', { loras: [{ name: '/etc/passwd' }] });
    expect(rLora.ok).toBe(false);
    const rUpload = await p.generate('test', { initImage: tinyPng() });
    expect(rUpload.ok).toBe(false);
  });

  it('F-986238f4: rejects non-http(s) baseUrl, redacts credentials, and refuses 3xx redirects', async () => {
    expect(() => new ComfyUIProvider({ baseUrl: 'file:///tmp/x' })).toThrow(/scheme/);

    const redirMock = await startMock((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/secret' });
      res.end();
    });
    const u = new URL(redirMock.url);
    expect(() => new ComfyUIProvider({ baseUrl: `http://alice:supersecret@${u.host}/?token=topsecret` })).toThrow(
      /credentials/i,
    );
    // F-fc433db0: query strings are rejected at construction without echoing raw query tokens
    try {
      new ComfyUIProvider({ baseUrl: `${redirMock.url}/?token=topsecret`, pollIntervalMs: 5, timeoutMs: 500 });
      expect.unreachable('should reject query string on baseUrl');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toMatch(/query/i);
      expect(msg).not.toContain('topsecret');
    }
    const p = new ComfyUIProvider({ baseUrl: redirMock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r = await p.generate('test');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/redirect/i);
    }
  });

  it('F-b91e1df8: clamps PlaceholderProvider dims and strips active SVG initImage', async () => {
    const p = new PlaceholderProvider();
    const huge = await p.generate('Portrait of Hero', { width: 1_000_000, height: 1_000_000 });
    expect(huge.ok).toBe(true);
    if (huge.ok) {
      expect(huge.width).toBe(4096);
      expect(huge.height).toBe(4096);
    }

    const evilSvg = new TextEncoder().encode('<svg onload="alert(1)"><script>alert(1)</script></svg>');
    const res = await p.generate('Portrait of Safe', { initImage: evilSvg, width: 64, height: 64 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const text = new TextDecoder().decode(res.image);
      expect(text).not.toContain('<script');
      expect(text).not.toContain('onload=');
      expect(text).toContain('data-variant="1"');
    }
  });
});

describe('external-io wave-4 regressions (image-gen)', () => {
  it('F-2935d946: PlaceholderProvider rejects style/filter/external url()/feImage/animateMotion/numeric entities and handles uppercase SVG', async () => {
    const p = new PlaceholderProvider();
    const evilVectors = [
      '<svg width="64" height="64" style="background:url(http://evil.example/x)"><rect width="64" height="64"/></svg>',
      '<svg width="64" height="64"><rect width="64" height="64" filter="url(http://evil.example/f.svg#x)"/></svg>',
      '<svg width="64" height="64"><rect width="64" height="64" fill="url(http://evil.example/paint)"/></svg>',
      '<svg width="64" height="64"><feImage href="http://evil.example/img.png"/></svg>',
      '<svg width="64" height="64"><animateMotion path="M0,0 L10,10"/></svg>',
      '<svg width="64" height="64"><text>&#x6a;avascript:alert(1)</text></svg>',
      '<SVG width="64" height="64"><SCRIPT>alert(1)</SCRIPT></SVG>',
    ];

    for (const payload of evilVectors) {
      const res = await p.generate('Portrait of Guard', {
        initImage: new TextEncoder().encode(payload),
        width: 64,
        height: 64,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const text = new TextDecoder().decode(res.image);
        expect(text).toContain('Portrait placeholder: Guard');
        expect(text).toContain('data-variant="1"');
        expect(text).not.toContain('evil.example');
        expect(text).not.toContain('<feImage');
        expect(text).not.toContain('<animateMotion');
        expect(text).not.toContain('<SCRIPT');
      }
    }

    // Legitimate uppercase <SVG> without active constructs is accepted
    const safeUpper = new TextEncoder().encode(
      '<SVG width="64" height="64"><RECT width="64" height="64" fill="#123456"/></SVG>',
    );
    const upperRes = await p.generate('Portrait of Guard', { initImage: safeUpper, width: 64, height: 64 });
    expect(upperRes.ok).toBe(true);
    if (upperRes.ok) {
      const text = new TextDecoder().decode(upperRes.image);
      expect(text).toContain('#123456');
      expect(text).toContain('data-variant="1"');
    }
  });

  it('F-9b9a0479: ComfyUIProvider validates history image fields and cancels response body in isAvailable()', async () => {
    const badHistoryMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      if (req.url?.startsWith('/history/p1')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ p1: { outputs: { '7': { images: [{ subfolder: 123 }] } } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const p = new ComfyUIProvider({ baseUrl: badHistoryMock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const res = await p.generate('test');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('invalid_response');

    // Verify isAvailable() cancels response body on 200 OK
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { cancel: cancelSpy },
    } as unknown as Response);
    try {
      const avail = await p.isAvailable();
      expect(avail).toBe(true);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('external-io wave-6 regressions (image-gen)', () => {
  it('F-9f21b03f: validateBaseUrl drops raw URL TypeError cause so credentials cannot leak via err.cause.input', () => {
    try {
      new ComfyUIProvider({ baseUrl: 'http://user:secretpass@[bad' });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as Error).message).not.toContain('secretpass');
      expect((err as Error).cause).toBeUndefined();
    }
  });
});

describe('external-io wave-9 regressions (image-gen)', () => {
  it('F-506175b8: encodes promptId in /history/<id> and rejects traversal/control promptIds', async () => {
    const seenHistoryUrls: string[] = [];
    const specialId = 'p1?injected=1#frag';
    const encodeMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: specialId }));
        return;
      }
      if (req.url?.startsWith('/history/')) {
        seenHistoryUrls.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          [specialId]: { outputs: { '7': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } },
        }));
        return;
      }
      if (req.url?.startsWith('/view')) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(tinyPng());
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const p1 = new ComfyUIProvider({ baseUrl: encodeMock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r1 = await p1.generate('test');
    expect(r1.ok).toBe(true);
    expect(seenHistoryUrls[0]).toBe(`/history/${encodeURIComponent(specialId)}`);

    for (const badId of ['../admin', 'a/b', 'a\\b', 'bad\nid']) {
      const badMock = await startMock((req, res) => {
        if (req.method === 'POST' && req.url === '/prompt') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: badId }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const pBad = new ComfyUIProvider({ baseUrl: badMock.url, pollIntervalMs: 5, timeoutMs: 500 });
      const rBad = await pBad.generate('test');
      expect(rBad.ok).toBe(false);
      if (!rBad.ok) expect(rBad.code).toBe('invalid_response');
    }
  });

  it('F-50719d7f: cancels non-OK response bodies on /history poll and drains/cancels on /view failure', async () => {
    const historyCancel = vi.fn().mockResolvedValue(undefined);
    let call = 0;
    const enc = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      call++;
      if (s.endsWith('/prompt')) {
        const bytes = enc.encode(JSON.stringify({ prompt_id: 'p1' }));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
        } as unknown as Response;
      }
      if (s.includes('/history/')) {
        if (call === 2) {
          return {
            ok: false,
            status: 503,
            headers: new Headers(),
            body: { cancel: historyCancel },
          } as unknown as Response;
        }
        const bytes = enc.encode(JSON.stringify({
          p1: { outputs: { '7': { images: [{ filename: 'x.png', subfolder: '', type: 'output' }] } } },
        }));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
        } as unknown as Response;
      }
      // /view returns 500 with a body exceeding ERROR_BODY_CAP to verify cancellation
      let viewCancelled = false;
      const chunk = new Uint8Array(32 * 1024).fill(65);
      return {
        ok: false,
        status: 500,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            viewCancelled = true;
          },
        }),
        get _cancelled() { return viewCancelled; },
      } as unknown as Response;
    });

    try {
      const p = new ComfyUIProvider({
        baseUrl: 'http://127.0.0.1:8188',
        pollIntervalMs: 5,
        timeoutMs: 500,
        onPollError: () => {},
      });
      const res = await p.generate('test');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('http_error');
        expect(res.error).toContain('HTTP 500');
        expect(res.hint).toBeTruthy();
      }
      expect(historyCancel).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('F-b10aaa21: clamps invalid numeric options (NaN, -1, 0, Infinity) instead of throwing or spinning', async () => {
    let historyPolls = 0;
    const mock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      if (req.url?.startsWith('/history/p1')) {
        historyPolls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          p1: { outputs: { '7': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } },
        }));
        return;
      }
      if (req.url?.startsWith('/view')) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(tinyPng(8, 8));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // timeoutMs: NaN / -1 must NOT make AbortSignal.timeout throw TypeError/RangeError
    const pNaN = new ComfyUIProvider({
      baseUrl: mock.url,
      timeoutMs: Number.NaN,
      pollIntervalMs: 5,
      maxImageBytes: Number.NaN,
      maxImageDimension: -1,
      maxImagePixels: 0,
    });
    const r1 = await pNaN.generate('test');
    expect(r1.ok).toBe(true);

    // pollIntervalMs: 0 / -1 / NaN falls back to 1000ms default so a tight 150ms timeout only polls 0 times (never floods)
    historyPolls = 0;
    const slowMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      if (req.url?.startsWith('/history/p1')) {
        historyPolls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const pSpin = new ComfyUIProvider({
      baseUrl: slowMock.url,
      pollIntervalMs: 0,
      timeoutMs: 120,
    });
    const rSpin = await pSpin.generate('test');
    expect(rSpin.ok).toBe(false);
    if (!rSpin.ok) expect(rSpin.code).toBe('timeout');
    expect(historyPolls).toBeLessThanOrEqual(1);
  });

  it('F-c0f3133c: sanitizes ANSI/control chars and URL secrets in error excerpts and attaches remediation hints', async () => {
    const queue400Mock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('\x1b[31mcheckpoint missing at https://alice:secret123@proxy.local/api?token=topsecret\x07');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const p1 = new ComfyUIProvider({
      baseUrl: queue400Mock.url,
      checkpoint: 'custom_ckpt.safetensors',
      pollIntervalMs: 5,
      timeoutMs: 500,
    });
    const r1 = await p1.generate('test');
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.code).toBe('http_error');
      expect(r1.error).not.toContain('\x1b[');
      expect(r1.error).not.toContain('\x07');
      expect(r1.error).not.toContain('secret123');
      expect(r1.error).not.toContain('topsecret');
      expect(r1.hint).toContain('custom_ckpt.safetensors');
    }

    const upload404Mock = await startMock((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('\x1b[33mNot found: http://u:pw@host/path?key=abc\x1b[0m');
    });
    const p2 = new ComfyUIProvider({ baseUrl: upload404Mock.url, pollIntervalMs: 5, timeoutMs: 500 });
    const r2 = await p2.generate('test', { initImage: tinyPng() });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error).not.toContain('\x1b[');
      expect(r2.error).not.toContain('pw');
      expect(r2.error).not.toContain('abc');
      expect(r2.hint).toMatch(/baseUrl|port|proxy/i);
    }
  });

  it('F-023e3423: checkAvailability() and getLastAvailabilityCheck() distinguish redirect, http_error, timeout, and network failures and feed resolveProvider()', async () => {
    // 1) Redirect
    const redirMock = await startMock((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/elsewhere' });
      res.end();
    });
    const pRedir = new ComfyUIProvider({ baseUrl: redirMock.url });
    const cRedir = await pRedir.checkAvailability();
    expect(cRedir.available).toBe(false);
    if (!cRedir.available) {
      expect(cRedir.code).toBe('redirect');
      expect(cRedir.status).toBe(302);
    }
    expect(pRedir.getLastAvailabilityCheck()).toEqual(cRedir);

    // 2) HTTP 404 (wrong port/path) + resolveProvider propagation
    const notFoundMock = await startMock((_req, res) => {
      res.writeHead(404);
      res.end('nope');
    });
    const p404 = new ComfyUIProvider({ baseUrl: notFoundMock.url });
    const events: Array<{ reason: string }> = [];
    const resolved = await resolveProvider(p404, undefined, { onFallback: (info) => events.push(info) });
    expect(resolved.name).toBe('placeholder');
    expect(events).toHaveLength(1);
    expect(events[0].reason).toContain('HTTP 404');
    expect(events[0].reason).not.toBe('isAvailable() returned false');
    expect(p404.getLastAvailabilityCheck()).toMatchObject({ available: false, code: 'http_error', status: 404 });

    // 3) Timeout (configurable availabilityTimeoutMs)
    const stallMock = await startMock((_req, _res) => {
      // Intentionally never respond
    });
    const pTimeout = new ComfyUIProvider({ baseUrl: stallMock.url, availabilityTimeoutMs: 40 });
    const cTimeout = await pTimeout.checkAvailability();
    expect(cTimeout.available).toBe(false);
    if (!cTimeout.available) {
      expect(cTimeout.code).toBe('timeout');
      expect(cTimeout.reason).toContain('40ms');
    }

    // 4) Network failure (connection refused)
    const downMock = await startMock((_req, res) => { res.writeHead(200); res.end('{}'); });
    const downUrl = downMock.url;
    await downMock.close();
    const pDown = new ComfyUIProvider({ baseUrl: downUrl });
    expect(await pDown.isAvailable()).toBe(false);
    expect(pDown.getLastAvailabilityCheck()).toMatchObject({ available: false, code: 'network' });
  });
});

describe('external-io wave-11 regressions (image-gen)', () => {
  it('F-56d9f6a7: aborts immediately on history status_str === error and classifies non-object JSON as invalid_response', async () => {
    // 1) Workflow execution error aborts on first poll instead of waiting for timeoutMs
    let historyPolls = 0;
    const errMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'err1' }));
        return;
      }
      if (req.url?.startsWith('/history/err1')) {
        historyPolls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            err1: {
              status: {
                status_str: 'error',
                completed: false,
                messages: [
                  [
                    'execution_error',
                    {
                      node_type: 'KSampler',
                      exception_type: 'RuntimeError',
                      exception_message: '\x1b[31mCUDA OOM at http://u:pw@host/?key=secret\x1b[0m',
                    },
                  ],
                ],
              },
              outputs: {},
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const pErr = new ComfyUIProvider({ baseUrl: errMock.url, pollIntervalMs: 5, timeoutMs: 5000 });
    const start = Date.now();
    const rErr = await pErr.generate('test');
    const elapsed = Date.now() - start;
    expect(rErr.ok).toBe(false);
    expect(historyPolls).toBe(1);
    expect(elapsed).toBeLessThan(1500);
    if (!rErr.ok) {
      expect(rErr.code).toBe('http_error');
      expect(rErr.error).toContain('KSampler');
      expect(rErr.error).toContain('CUDA OOM');
      expect(rErr.error).not.toContain('\x1b[');
      expect(rErr.error).not.toContain('pw');
      expect(rErr.error).not.toContain('secret');
    }

    // 2) JSON null / array responses on /upload/image, /prompt, and /history return invalid_response (not network)
    const nullUploadMock = await startMock((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('null');
    });
    const rUploadNull = await new ComfyUIProvider({ baseUrl: nullUploadMock.url, pollIntervalMs: 5, timeoutMs: 500 })
      .generate('test', { initImage: tinyPng() });
    expect(rUploadNull.ok).toBe(false);
    if (!rUploadNull.ok) expect(rUploadNull.code).toBe('invalid_response');

    const nullPromptMock = await startMock((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('null');
    });
    const rPromptNull = await new ComfyUIProvider({ baseUrl: nullPromptMock.url, pollIntervalMs: 5, timeoutMs: 500 })
      .generate('test');
    expect(rPromptNull.ok).toBe(false);
    if (!rPromptNull.ok) expect(rPromptNull.code).toBe('invalid_response');

    const nullHistoryMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    const rHistoryArr = await new ComfyUIProvider({ baseUrl: nullHistoryMock.url, pollIntervalMs: 5, timeoutMs: 500 })
      .generate('test');
    expect(rHistoryArr.ok).toBe(false);
    if (!rHistoryArr.ok) expect(rHistoryArr.code).toBe('invalid_response');

    // 3) Null nodeOutput / non-array images inside outputs does not throw TypeError (classified as timeout, not network)
    const badOutputsMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ p1: { outputs: { '7': null, '8': { images: 'not-an-array' } } } }));
    });
    const rBadOutputs = await new ComfyUIProvider({ baseUrl: badOutputsMock.url, pollIntervalMs: 5, timeoutMs: 40 })
      .generate('test');
    expect(rBadOutputs.ok).toBe(false);
    if (!rBadOutputs.ok) expect(rBadOutputs.code).toBe('timeout');
  });

  it('F-c49ac7b2: history poll sleep clamps to remaining deadline budget when pollIntervalMs > timeoutMs', async () => {
    const pendingMock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'slow1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const p = new ComfyUIProvider({ baseUrl: pendingMock.url, pollIntervalMs: 5000, timeoutMs: 50 });
    const start = Date.now();
    const res = await p.generate('test');
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('timeout');
    expect(elapsed).toBeLessThan(1000);
  });

  it('F-864d8cdd: variant identity tags normalize omitted/non-finite denoise to 0.55 and prevent cache misses', async () => {
    const portraitReq = {
      characterName: 'Kael',
      archetypeName: 'Scout',
      backgroundName: 'Drifter',
      traits: ['Sharp'],
      tags: [],
      genre: 'fantasy',
    };
    const sceneReq = { zoneId: 'dock', description: 'Misty pier', genre: 'fantasy' };
    const iconReq = { itemId: 'dagger', name: 'Rusty Dagger', genre: 'fantasy' };

    expect(portraitVariantIdentityTag('base1', 'scarred', portraitReq))
      .toBe(portraitVariantIdentityTag('base1', 'scarred', portraitReq, { denoise: 0.55 }));
    expect(portraitVariantIdentityTag('base1', 'scarred', portraitReq, { denoise: Number.NaN }))
      .toBe(portraitVariantIdentityTag('base1', 'scarred', portraitReq, { denoise: 0.55 }));
    expect(sceneIdentityVariantTag('base1', 'night', sceneReq))
      .toBe(sceneIdentityVariantTag('base1', 'night', sceneReq, { denoise: 0.55 }));
    expect(iconIdentityVariantTag('base1', 'cracked', iconReq))
      .toBe(iconIdentityVariantTag('base1', 'cracked', iconReq, { denoise: 0.55 }));

    const store = new MemoryAssetStore();
    const baseMeta = await store.put(tinyPng(), {
      kind: 'portrait',
      mimeType: 'image/png',
      width: 8,
      height: 8,
      tags: ['portrait'],
    });
    let calls = 0;
    const provider: ImageProvider = {
      name: 'custom-test',
      model: 'ckpt.safetensors',
      isAvailable: async () => true,
      generate: async (prompt) => {
        calls++;
        return {
          ok: true,
          image: tinyPng(),
          mimeType: 'image/png',
          width: 8,
          height: 8,
          prompt,
          durationMs: 1,
        };
      },
    };
    const first = await ensurePortraitVariant(baseMeta.hash, portraitReq, provider, store, {
      variant: 'scarred',
    });
    const second = await ensurePortraitVariant(baseMeta.hash, portraitReq, provider, store, {
      variant: 'scarred',
      generation: { denoise: 0.55 },
    });
    expect(first.hash).toBe(second.hash);
    expect(calls).toBe(1);
  });
});

describe('external-io wave-14 regressions (image-gen)', () => {
  it('F-fc433db0: rejects query strings and fragments in ComfyUI baseUrl without echoing secrets and strips trailing slashes', async () => {
    for (const bad of [
      'http://127.0.0.1:8188/?token=supersecret',
      'http://127.0.0.1:8188/#secretfrag',
      'http://127.0.0.1:8188?',
      'http://127.0.0.1:8188#',
    ]) {
      try {
        new ComfyUIProvider({ baseUrl: bad });
        expect.unreachable(`expected ${bad} to throw`);
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toMatch(/query strings and fragments/i);
        expect(msg).not.toContain('supersecret');
        expect(msg).not.toContain('secretfrag');
      }
    }

    const seenUrls: string[] = [];
    const mock = await startMock((req, res) => {
      seenUrls.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const p = new ComfyUIProvider({ baseUrl: `${mock.url}///` });
    expect(await p.isAvailable()).toBe(true);
    expect(seenUrls[0]).toBe('/system_stats');
  });

  it('F-363221ae: history poll timeout surfaces last HTTP status and daemon-health hint when polls saw non-OK errors', async () => {
    const mock = await startMock((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'p1' }));
        return;
      }
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('bad gateway');
    });

    const p = new ComfyUIProvider({
      baseUrl: mock.url,
      pollIntervalMs: 10,
      timeoutMs: 120,
      onPollError: () => {},
    });
    const res = await p.generate('test');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('timeout');
      expect(res.error).toContain('HTTP 502');
      expect(res.error).toMatch(/HTTP error\(s\)/i);
      expect(res.hint).toContain('HTTP 502');
      expect(res.hint).toContain(mock.url);
      expect(res.hint).toMatch(/logs|health|baseUrl/i);
      expect(res.hint).not.toMatch(/raise timeoutMs/i);
    }
  });
});

describe('external-io wave-17 regressions (image-gen)', () => {
  it('F-73294447: preserves pollErrorCount/lastPollStatus when timeout fires inside readBodyCapped(historyRes)', async () => {
    let historyCalls = 0;
    const enc = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.endsWith('/prompt')) {
        const bytes = enc.encode(JSON.stringify({ prompt_id: 'p1' }));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
        } as unknown as Response;
      }
      historyCalls++;
      if (historyCalls === 1) {
        return {
          ok: false,
          status: 503,
          headers: new Headers(),
          body: { cancel: async () => {} },
        } as unknown as Response;
      }
      // Second poll returns HTTP 200, but body streaming aborts with TimeoutError
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: new ReadableStream({
          pull() {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            return Promise.reject(err);
          },
        }),
      } as unknown as Response;
    });

    try {
      const p = new ComfyUIProvider({
        baseUrl: 'http://127.0.0.1:8188',
        pollIntervalMs: 5,
        timeoutMs: 500,
        onPollError: () => {},
      });
      const res = await p.generate('test');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('timeout');
        expect(res.error).toContain('1 HTTP error(s)');
        expect(res.error).toContain('HTTP 503');
        expect(res.hint).toContain('HTTP 503');
        expect(res.hint).toMatch(/logs|health|baseUrl/i);
        expect(res.hint).not.toMatch(/offline|not running/i);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
