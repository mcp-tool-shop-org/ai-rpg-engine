import { describe, it, expect, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withinRoot, withinRootReal } from './apply-preview.js';
import { resolveConfig } from './config.js';
import { createClient } from './client.js';
import { isAllowedUrl, pinnedHttpFetch } from './chat-webfetch.js';
import { exportSession, saveSession, createSession } from './session.js';
import { resolveImportTarget } from './session-import.js';
import { assembleContentPack } from './commands/emit-pack.js';
import { loadProjectPack } from './replay-producer.js';
import { parseYamlish } from './validators.js';
import { scaffoldAndCritique } from './macros.js';
import type { OllamaTextClient } from './client.js';

const temps: string[] = [];
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ollama-extio-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('external-io wave-2 regressions (ollama)', () => {
  it('F-6e22b954: blocks ollama.com, cloud model tags, and non-http(s) schemes', () => {
    expect(() => resolveConfig({ baseUrl: 'https://ollama.com' })).toThrow(/Ollama Cloud/);
    expect(() => resolveConfig({ baseUrl: 'https://api.ollama.com/v1' })).toThrow(/Ollama Cloud/);
    expect(() => resolveConfig({ baseUrl: 'file:///etc/passwd' })).toThrow(/scheme/);
    expect(() => resolveConfig({ model: 'qwen3:cloud' })).toThrow(/cloud/i);
    expect(() => resolveConfig({ model: 'llama3-cloud' })).toThrow(/cloud/i);
    expect(resolveConfig({ baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5-coder' }).model).toBe('qwen2.5-coder');
  });

  it('F-88c7f9dc & F-9be0a2a5: client refuses 3xx redirects and sanitizes error bodies/URLs', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/evil' });
        res.end();
        return;
      }
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Content-Length': String(600) });
      res.end('\x1b[31m' + 'A'.repeat(595));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const client = createClient(resolveConfig({
        baseUrl: `http://127.0.0.1:${port}`,
        maxAttempts: 1,
      }));
      const ver = await client.version!();
      expect(ver.ok).toBe(false);
      if (!ver.ok) expect(ver.error).toMatch(/redirect/i);

      const gen = await client.generate({ system: 's', prompt: 'p' });
      expect(gen.ok).toBe(false);
      if (!gen.ok) {
        expect(gen.error).not.toContain('\x1b[');
        expect(gen.error.length).toBeLessThan(350);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('F-5bb1c82d & F-28a397b8: hardens isAllowedUrl against credentials, FQDN dot, reserved IPs, and benign query dots', () => {
    expect(isAllowedUrl('http://user:pass@example.com/')).toBe(false);
    expect(isAllowedUrl('http://localhost./')).toBe(false);
    expect(isAllowedUrl('http://198.18.0.1/')).toBe(false);
    expect(isAllowedUrl('http://224.0.0.1/')).toBe(false);
    expect(isAllowedUrl('http://240.0.0.1/')).toBe(false);
    expect(isAllowedUrl('http://192.0.2.1/')).toBe(false);
    expect(isAllowedUrl('http://[ff02::1]/')).toBe(false);
    expect(isAllowedUrl('http://[64:ff9b:1::1]/')).toBe(false);
    expect(isAllowedUrl('http://example.com/path/..%2f..%2fetc/passwd')).toBe(false);
    expect(isAllowedUrl('https://example.com/search?q=a..b#sec..1')).toBe(true);
  });

  it('F-edff5321: pinnedHttpFetch connects strictly to pinned IP with Host header', async () => {
    let seenHost = '';
    const server = createServer((req, res) => {
      seenHost = req.headers.host ?? '';
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '2' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const res = await pinnedHttpFetch(
        `http://pinned-host.example:${port}/hello`,
        { address: '127.0.0.1', family: 4 },
        { headers: { 'User-Agent': 'test' }, signal: AbortSignal.timeout(2000) },
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
      expect(seenHost).toBe(`pinned-host.example:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('F-8767ef87, F-eeb32637, F-300dce89, F-cbb2c1c8, F-aaa50988, F-fcdac9e2: enforces sandbox containment', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const outsideFile = join(outside, 'secret.json');
    writeFileSync(outsideFile, '{"secret":true}', 'utf-8');

    expect(withinRoot(join(root, 'a', 'b.yaml'), root)).toBe(true);
    expect(withinRoot(outsideFile, root)).toBe(false);
    expect(await withinRootReal(outsideFile, root)).toBe(false);

    await saveSession(root, createSession('test'));
    await expect(exportSession(root, '../escape.json')).rejects.toThrow(/escapes project root/);
    await expect(resolveImportTarget(root, outsideFile)).rejects.toThrow(/escapes project root/);
    expect(() => loadProjectPack(root, outsideFile)).toThrow(/outside project root/);

    mkdirSync(join(root, 'content'), { recursive: true });
    const assembled = await assembleContentPack(root, { extraPaths: [outsideFile] });
    expect(assembled.filesRead).not.toContain(outsideFile);
    expect(assembled.notes.some((n) => n.includes('out-of-root'))).toBe(true);

    const mockClient: OllamaTextClient = {
      generate: async () => ({ ok: true, text: 'id: r1\nname: Room\n' }),
      generateStream: async function* () { return { ok: true, text: 'id: r1\nname: Room\n' }; },
      listModels: async () => ({ ok: true, models: [] }),
      version: async () => ({ ok: true, version: '0.0.0' }),
    };
    const macroRes = await scaffoldAndCritique(mockClient, {
      kind: 'room',
      theme: 'crypt',
      projectRoot: root,
      scaffoldWritePath: join(outside, 'evil.yaml'),
    });
    expect(macroRes.ok).toBe(false);
  });

  it('F-b93595fa: parseYamlish blocks __proto__, constructor, prototype pollution', () => {
    const parsed = parseYamlish('__proto__:\n  polluted: true\nname: safe\n') as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsed.name).toBe('safe');
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
  });
});
