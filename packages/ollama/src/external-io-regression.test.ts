import { describe, it, expect, afterEach, vi } from 'vitest';
import http, { createServer } from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { applyConfirmed, withinRoot, withinRootReal, withinRootRealSync } from './apply-preview.js';
import { resolveConfig, validateOllamaBaseUrl } from './config.js';
import { createClient, combineAbortSignals, formatModelsReport, MAX_NDJSON_LINE_CHARS } from './client.js';
import { isAllowedUrl, pinnedHttpFetch, readBodyWithByteCap, webfetch } from './chat-webfetch.js';
import { runCli, emit } from './cli.js';
import { endSession, exportSession, loadSession, saveSession, createSession } from './session.js';
import { resolveImportTarget } from './session-import.js';
import { assembleContentPack } from './commands/emit-pack.js';
import { loadProjectPack } from './replay-producer.js';
import { parseYamlish } from './validators.js';
import { scaffoldAndCritique } from './macros.js';
import { createTranscript, saveTranscript, loadTranscript, defaultTranscriptPath } from './chat-transcript.js';
import { handleSlashCommand, runChatShell } from './chat-shell.js';
import { createChatEngine } from './chat-engine.js';
import { createBuildState } from './chat-build-planner.js';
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

function trySymlink(target: string, linkPath: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw err;
  }
}

describe('external-io wave-4 regressions (ollama)', () => {
  it('F-bfeed71b: withinRootReal and withinRootRealSync reject dangling symlinks and broken/escaping junctions', async () => {
    const root = makeTemp();
    const outside = makeTemp();

    // Legitimate non-existent nested path inside root still passes
    expect(await withinRootReal(join(root, 'newdir', 'child.yaml'), root)).toBe(true);
    expect(withinRootRealSync(join(root, 'newdir', 'child.yaml'), root)).toBe(true);

    // 1) Live directory junction / symlink escaping root
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    const liveDirLink = join(root, 'escape-dir');
    if (trySymlink(outside, liveDirLink, dirLinkType)) {
      expect(await withinRootReal(join(liveDirLink, 'new.yaml'), root)).toBe(false);
      expect(withinRootRealSync(join(liveDirLink, 'new.yaml'), root)).toBe(false);
    }

    // 2) Broken / dangling directory junction / symlink (target deleted after creation)
    const doomedDir = join(outside, 'to-be-deleted');
    mkdirSync(doomedDir, { recursive: true });
    const brokenDirLink = join(root, 'broken-dir');
    if (trySymlink(doomedDir, brokenDirLink, dirLinkType)) {
      rmSync(doomedDir, { recursive: true, force: true });
      expect(await withinRootReal(brokenDirLink, root)).toBe(false);
      expect(withinRootRealSync(brokenDirLink, root)).toBe(false);
      expect(await withinRootReal(join(brokenDirLink, 'nested', 'evil.yaml'), root)).toBe(false);
      expect(withinRootRealSync(join(brokenDirLink, 'nested', 'evil.yaml'), root)).toBe(false);
    }

    // 3) Dangling file symlink pointing to a non-existent file outside root
    const danglingFileLink = join(root, 'dangling.yaml');
    if (trySymlink(join(outside, 'does-not-exist-yet.yaml'), danglingFileLink, 'file')) {
      expect(await withinRootReal(danglingFileLink, root)).toBe(false);
      expect(withinRootRealSync(danglingFileLink, root)).toBe(false);
    }
  });

  it('F-0a5b0f60: scaffoldAndCritique resolves relative scaffoldWritePath against projectRoot, not process.cwd()', async () => {
    const root = makeTemp();
    const relPath = join('rooms', 'relative-crypt.yaml');
    const mockClient: OllamaTextClient = {
      generate: async () => ({ ok: true, text: 'id: crypt_1\nname: Crypt\n' }),
      generateStream: async function* () { return { ok: true, text: 'id: crypt_1\nname: Crypt\n' }; },
      listModels: async () => ({ ok: true, models: [] }),
      version: async () => ({ ok: true, version: '0.0.0' }),
    };

    await scaffoldAndCritique(mockClient, {
      kind: 'room',
      theme: 'crypt',
      projectRoot: root,
      scaffoldWritePath: relPath,
    });

    expect(existsSync(join(root, relPath))).toBe(true);
    expect(existsSync(join(process.cwd(), relPath))).toBe(false);
  });

  it('F-a802faaa: saveTranscript and loadTranscript enforce realpath containment against symlinks/junctions', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const outsideTranscript = join(outside, 'leaked.jsonl');
    writeFileSync(
      outsideTranscript,
      `${JSON.stringify({ _type: 'transcript', sessionName: 'secret', startedAt: '2026-01-01T00:00:00Z', messageCount: 0 })}\n`,
      'utf-8',
    );

    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkedDir = join(root, 'linked-transcripts');
    if (trySymlink(outside, linkedDir, dirLinkType)) {
      const saveRes = await saveTranscript(
        join(linkedDir, 'escaped.jsonl'),
        createTranscript('demo'),
        root,
      );
      expect(saveRes.ok).toBe(false);
      expect(existsSync(join(outside, 'escaped.jsonl'))).toBe(false);

      const loaded = await loadTranscript(join(linkedDir, 'leaked.jsonl'), root);
      expect(loaded).toBeNull();
    }
  });

  it('F-68d6930c: chat /emit-pack rejects symlink/junction target escaping projectRoot', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    mkdirSync(join(root, 'rooms'), { recursive: true });
    writeFileSync(join(root, 'rooms', 'r1.yaml'), 'id: r1\nname: Hall\n', 'utf-8');

    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    const linkedDir = join(root, 'out-link');
    if (trySymlink(outside, linkedDir, dirLinkType)) {
      const mockClient: OllamaTextClient = {
        generate: async () => ({ ok: true, text: 'ok' }),
        generateStream: async function* () { return { ok: true, text: 'ok' }; },
        listModels: async () => ({ ok: true, models: [] }),
        version: async () => ({ ok: true, version: '0.0.0' }),
      };
      const engine = createChatEngine({ client: mockClient, projectRoot: root });
      const transcript = createTranscript('test');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await handleSlashCommand('/emit-pack out-link/pack.json', engine, transcript, root, false);
      } finally {
        logSpy.mockRestore();
      }
      expect(existsSync(join(outside, 'pack.json'))).toBe(false);
    }
  });

  it('F-91ea1d5a: readSessionFile rejects symlinked session files via lstat', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const outsideSession = join(outside, 'target-session.json');
    await saveSession(outside, createSession('outside-secret'));
    const realOutsideFile = join(outside, '.ai-session.json');
    writeFileSync(outsideSession, JSON.stringify(createSession('outside-secret')), 'utf-8');

    const linkPath = join(root, '.ai-session.json');
    if (trySymlink(realOutsideFile, linkPath, 'file')) {
      await expect(loadSession(root)).rejects.toThrow(/symlink|non-regular/i);
    }
  });

  it('F-cfd130cd: pinnedHttpFetch omits TLS SNI servername for IP literals but preserves it for hostnames', async () => {
    const seenOptions: Array<https.RequestOptions> = [];
    const reqSpy = vi.spyOn(https, 'request').mockImplementation(((opts: unknown) => {
      seenOptions.push(opts as https.RequestOptions);
      const fakeReq = {
        on(event: string, cb: (err: Error) => void) {
          if (event === 'error') queueMicrotask(() => cb(new Error('mock-abort')));
          return fakeReq;
        },
        end() { return fakeReq; },
      };
      return fakeReq as unknown as ReturnType<typeof https.request>;
    }) as typeof https.request);

    try {
      await expect(
        pinnedHttpFetch('https://93.184.216.34/a', { address: '93.184.216.34', family: 4 }, { headers: {} }),
      ).rejects.toThrow('mock-abort');
      await expect(
        pinnedHttpFetch('https://[2606:2800:220:1:248:1893:25c8:1946]/a', { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }, { headers: {} }),
      ).rejects.toThrow('mock-abort');
      await expect(
        pinnedHttpFetch('https://example.com/a', { address: '93.184.216.34', family: 4 }, { headers: {} }),
      ).rejects.toThrow('mock-abort');
    } finally {
      reqSpy.mockRestore();
    }

    expect(seenOptions).toHaveLength(3);
    expect(seenOptions[0].servername).toBeUndefined();
    expect(seenOptions[1].servername).toBeUndefined();
    expect(seenOptions[2].servername).toBe('example.com');
  });

  it('F-d62a3882: validateOllamaBaseUrl rejects credentials without echoing raw URL and createClient enforces cloud guards', () => {
    expect(() => resolveConfig({ baseUrl: 'http://alice:supersecret@127.0.0.1:11434' })).toThrow(/credentials/i);
    try {
      resolveConfig({ baseUrl: 'not-a-url-secret-token-xyz' });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-token-xyz');
    }

    // Hand-built OllamaConfig passed straight to createClient cannot bypass cloud/credential guards
    const handBuiltCloudUrl = {
      baseUrl: 'https://ollama.com',
      model: 'qwen2.5-coder',
      timeoutMs: 1000,
      temperature: 0.2,
      maxAttempts: 1,
      retryDelayMs: 0,
    };
    expect(() => createClient(handBuiltCloudUrl)).toThrow(/Ollama Cloud/);

    const handBuiltCloudModel = {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3:cloud',
      timeoutMs: 1000,
      temperature: 0.2,
      maxAttempts: 1,
      retryDelayMs: 0,
    };
    expect(() => createClient(handBuiltCloudModel)).toThrow(/cloud/i);

    const handBuiltCreds = {
      baseUrl: 'http://user:pw@127.0.0.1:11434',
      model: 'qwen2.5-coder',
      timeoutMs: 1000,
      temperature: 0.2,
      maxAttempts: 1,
      retryDelayMs: 0,
    };
    expect(() => createClient(handBuiltCreds)).toThrow(/credentials/i);
  });

  it('F-fd21171c: modelNotFoundError sanitizes ANSI sequences and caps length on 404 JSON detail', async () => {
    const server = createServer((_req, res) => {
      const payload = JSON.stringify({
        error: `model "missing" not found \x1b[31m${'X'.repeat(600)}`,
      });
      res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const client = createClient(resolveConfig({
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'missing',
        maxAttempts: 1,
      }));
      const res = await client.generate({ system: 's', prompt: 'p' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('ollama pull missing');
        expect(res.error).not.toContain('\x1b[');
        expect(res.error.length).toBeLessThan(550);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('external-io wave-6 regressions (ollama)', () => {
  it('F-9f21b03f: validateOllamaBaseUrl drops raw URL TypeError cause so credentials cannot leak via err.cause.input', () => {
    try {
      resolveConfig({ baseUrl: 'http://user:secretpass@[bad' });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as Error).message).not.toContain('secretpass');
      expect((err as Error).cause).toBeUndefined();
    }
  });

  it('F-c4495d17: applyConfirmed refuses symlinked .bak and .tmp sibling paths', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const victimBak = join(outside, 'victim-bak.txt');
    const victimTmp = join(outside, 'victim-tmp.txt');
    writeFileSync(victimBak, 'ORIGINAL-BAK', 'utf-8');
    writeFileSync(victimTmp, 'ORIGINAL-TMP', 'utf-8');

    const target = join(root, 'item.yaml');
    writeFileSync(target, 'id: old\n', 'utf-8');

    if (trySymlink(victimBak, `${target}.bak`, 'file')) {
      const bakRes = await applyConfirmed({ content: 'id: new\n', targetPath: target, projectRoot: root });
      expect(bakRes.ok).toBe(false);
      expect(readFileSync(victimBak, 'utf-8')).toBe('ORIGINAL-BAK');
      expect(readFileSync(target, 'utf-8')).toBe('id: old\n');
      rmSync(`${target}.bak`, { force: true });
    }

    // F-4eacee32: applyConfirmed stages via writeFileNoFollow's unique temp path, so
    // a pre-existing sibling `${target}.tmp` symlink is neither followed nor unlinked.
    if (trySymlink(victimTmp, `${target}.tmp`, 'file')) {
      const tmpRes = await applyConfirmed({ content: 'id: new\n', targetPath: target, projectRoot: root });
      expect(tmpRes.ok).toBe(true);
      expect(readFileSync(victimTmp, 'utf-8')).toBe('ORIGINAL-TMP');
      expect(existsSync(`${target}.tmp`)).toBe(true);
      rmSync(`${target}.tmp`, { force: true });
      writeFileSync(target, 'id: old\n', 'utf-8');
    }

    // Symlinked target itself is always refused
    const symTarget = join(root, 'sym-target.yaml');
    if (trySymlink(victimTmp, symTarget, 'file')) {
      const symRes = await applyConfirmed({ content: 'id: evil\n', targetPath: symTarget, projectRoot: root });
      expect(symRes.ok).toBe(false);
      expect(readFileSync(victimTmp, 'utf-8')).toBe('ORIGINAL-TMP');
      rmSync(symTarget, { force: true });
    }
  });

  it('F-c4495d17: saveSession ignores pre-existing .tmp symlinks and refuses symlinked active session on save/end', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const victim = join(outside, 'victim-session.txt');
    writeFileSync(victim, 'UNTOUCHED', 'utf-8');

    const activeTmp = join(root, '.ai-session.json.tmp');
    if (trySymlink(victim, activeTmp, 'file')) {
      await saveSession(root, createSession('safe-unique-tmp'));
      expect(readFileSync(victim, 'utf-8')).toBe('UNTOUCHED');
      expect(existsSync(activeTmp)).toBe(true);
      rmSync(activeTmp, { force: true });
      rmSync(join(root, '.ai-session.json'), { force: true });
    }

    const activeLink = join(root, '.ai-session.json');
    if (trySymlink(victim, activeLink, 'file')) {
      await expect(saveSession(root, createSession('blocked'))).rejects.toThrow(/escapes project root|symlink/i);
      await expect(endSession(root)).rejects.toThrow(/symlink|non-regular/i);
      expect(readFileSync(victim, 'utf-8')).toBe('UNTOUCHED');
      rmSync(activeLink, { force: true });
    }
  });
});

describe('external-io wave-9 regressions (ollama)', () => {
  it('F-611a570d: supports chunked responses without Content-Length for listModels, version, and HTTP error bodies while rejecting invalid/oversized Content-Length', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        res.write('{"models":[');
        res.end('{"name":"qwen2.5-coder:latest"}]}');
        return;
      }
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        res.write('{"ver');
        res.end('sion":"0.9.5"}');
        return;
      }
      if (req.url === '/api/generate') {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        res.write('{"error":"model \\"missing-model\\" ');
        res.end('not found, try pulling it first"}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      const client = createClient(resolveConfig({
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'missing-model',
        maxAttempts: 1,
      }));
      const models = await client.listModels!();
      expect(models.ok).toBe(true);
      if (models.ok) expect(models.models.map((m) => m.name)).toEqual(['qwen2.5-coder:latest']);

      const ver = await client.version!();
      expect(ver.ok).toBe(true);
      if (ver.ok) expect(ver.version).toBe('0.9.5');

      const gen = await client.generate({ system: 's', prompt: 'p' });
      expect(gen.ok).toBe(false);
      if (!gen.ok) expect(gen.error).toContain('ollama pull missing-model');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Streaming cap still enforced when Content-Length is missing
    const oversizeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64).fill(65));
        controller.close();
      },
    });
    await expect(
      readBodyWithByteCap(
        { headers: new Headers(), body: oversizeStream } as unknown as Response,
        32,
        { allowMissingContentLength: true },
      ),
    ).rejects.toThrow(/exceeded/i);
  });

  it('F-dc5c9bdf: readBodyWithByteCap cancels response.body when rejecting missing, invalid, or oversized Content-Length', async () => {
    for (const headers of [
      new Headers(),
      new Headers({ 'content-length': 'not-a-number' }),
      new Headers({ 'content-length': '999999' }),
    ]) {
      const cancel = vi.fn().mockResolvedValue(undefined);
      const fakeRes = { headers, body: { cancel } } as unknown as Response;
      await expect(readBodyWithByteCap(fakeRes, 100)).rejects.toThrow();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('F-0de6c010 & F-612dd40c: writeFileNoFollow hardens exportSession, saveTranscript, /emit-pack, emit, and scaffoldAndCritique against symlinks and non-regular files', async () => {
    const root = makeTemp();
    await saveSession(root, createSession('wave9'));

    // Non-regular target (directory) is refused on every platform without needing symlink privileges
    const dirTarget = join(root, 'not-a-file');
    mkdirSync(dirTarget);

    await expect(exportSession(root, dirTarget)).rejects.toThrow(/symbolic link|non-regular/i);

    const txRes = await saveTranscript(dirTarget, createTranscript('wave9'), root);
    expect(txRes.ok).toBe(false);
    if (!txRes.ok) expect(txRes.error).toMatch(/symbolic link|non-regular/i);

    await expect(emit('payload', dirTarget, root)).rejects.toThrow(/symbolic link|non-regular/i);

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
      scaffoldWritePath: 'not-a-file',
    });
    expect(macroRes.ok).toBe(false);

    // /emit-pack in chat-shell also rejects non-regular targets cleanly
    mkdirSync(join(root, 'rooms'), { recursive: true });
    writeFileSync(join(root, 'rooms', 'r1.yaml'), 'id: r1\nname: Hall\n', 'utf-8');
    const engine = createChatEngine({ client: mockClient, projectRoot: root });
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
    try {
      await handleSlashCommand('/emit-pack not-a-file', engine, createTranscript('wave9'), root, false);
    } finally {
      logSpy.mockRestore();
    }
    expect(logs.join('\n')).toMatch(/symbolic link|non-regular/i);

    // Also verify in-root symlink rejection when symlinks are permitted
    const realInside = join(root, 'real.txt');
    writeFileSync(realInside, 'KEEP', 'utf-8');
    const symInside = join(root, 'link.txt');
    if (trySymlink(realInside, symInside, 'file')) {
      await expect(exportSession(root, symInside)).rejects.toThrow(/symbolic link|non-regular/i);
      const symTx = await saveTranscript(symInside, createTranscript('wave9'), root);
      expect(symTx.ok).toBe(false);
      await expect(emit('OVERWRITE', symInside, root)).rejects.toThrow(/symbolic link|non-regular/i);
      expect(readFileSync(realInside, 'utf-8')).toBe('KEEP');
    }
  });

  it('F-a989dfd4: streamNdjsonBody cancels reader when caller exits generateStream early or done:true precedes EOF', async () => {
    const realFetch = globalThis.fetch;
    let cancelCount = 0;
    const enc = new TextEncoder();
    const makeStreamRes = () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/x-ndjson' }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`${JSON.stringify({ response: 'first', done: false })}\n`));
          controller.enqueue(enc.encode(`${JSON.stringify({ response: 'second', done: false })}\n`));
          // Leave stream open (no close) to prove early break triggers cancel
        },
        cancel() {
          cancelCount++;
        },
      }),
    }) as unknown as Response;

    globalThis.fetch = vi.fn(async () => makeStreamRes()) as unknown as typeof fetch;
    try {
      const client = createClient(resolveConfig({ maxAttempts: 1 }));
      const stream = client.generateStream!({ system: 's', prompt: 'p' });
      for await (const chunk of stream) {
        expect(chunk.response).toBe('first');
        break;
      }
      expect(cancelCount).toBe(1);

      // Also verify done:true before EOF cancels reader
      cancelCount = 0;
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/x-ndjson' }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`${JSON.stringify({ response: 'final', done: true })}\n`));
            // Stream stays open after done:true
          },
          cancel() {
            cancelCount++;
          },
        }),
      }) as unknown as Response) as unknown as typeof fetch;
      const gen = await client.generate({ system: 's', prompt: 'p' });
      expect(gen.ok).toBe(true);
      expect(cancelCount).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('F-3b9eefa3: retry backoff wakes immediately on caller AbortSignal and listModels/version honor AbortSignal', async () => {
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      const client = createClient(
        resolveConfig({ maxAttempts: 3, retryDelayMs: 10_000 }),
        { onRetry: () => {} },
      );

      const ctrl1 = new AbortController();
      setTimeout(() => ctrl1.abort(), 30);
      const t0 = Date.now();
      const gen = await client.generate({ system: 's', prompt: 'p' }, { signal: ctrl1.signal });
      const elapsed1 = Date.now() - t0;
      expect(gen.ok).toBe(false);
      if (!gen.ok) expect(gen.error).toMatch(/aborted/i);
      expect(elapsed1).toBeLessThan(1000);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      fetchSpy.mockClear();
      const ctrl2 = new AbortController();
      setTimeout(() => ctrl2.abort(), 30);
      const t1 = Date.now();
      const models = await client.listModels!({ signal: ctrl2.signal });
      const elapsed2 = Date.now() - t1;
      expect(models.ok).toBe(false);
      if (!models.ok) expect(models.error).toMatch(/aborted/i);
      expect(elapsed2).toBeLessThan(1000);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      fetchSpy.mockClear();
      const ctrl3 = new AbortController();
      ctrl3.abort();
      const ver = await client.version!({ signal: ctrl3.signal });
      expect(ver.ok).toBe(false);
      if (!ver.ok) expect(ver.error).toMatch(/aborted/i);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('F-a0f9ba87: combineAbortSignals fallback removes complementary abort listeners', async () => {
    const origAny = (AbortSignal as unknown as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    try {
      const caller = new AbortController();
      const addSpy = vi.spyOn(caller.signal, 'addEventListener');
      const removeSpy = vi.spyOn(caller.signal, 'removeEventListener');

      const combined = combineAbortSignals(20, caller.signal);
      expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
      await new Promise((r) => setTimeout(r, 60));
      expect(combined.aborted).toBe(true);
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
    }
  });

  it('F-d790c6f9 & F-c9ce58be: ai models surfaces version() failure warning and unknown CLI commands exit non-zero', async () => {
    const report = formatModelsReport({
      configuredModel: 'qwen2.5-coder',
      models: [{ name: 'qwen2.5-coder:latest' }],
      versionError: 'HTTP 502: bad gateway',
    });
    expect(report).toContain('Warning: could not read Ollama version (HTTP 502: bad gateway)');

    const realFetch = globalThis.fetch;
    const realCwd = process.cwd();
    const workDir = makeTemp();
    process.chdir(workDir);
    const logs: string[] = [];
    const errs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errs.push(a.map(String).join(' '));
    });

    try {
      // 1) `ai models` when /api/tags succeeds and /api/version fails
      const enc = new TextEncoder();
      globalThis.fetch = vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.endsWith('/api/tags')) {
          const body = JSON.stringify({ models: [{ name: 'qwen2.5-coder:latest' }] });
          const bytes = enc.encode(body);
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(bytes.byteLength) }),
            body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
          } as unknown as Response;
        }
        const errBody = 'proxy blocked version';
        const errBytes = enc.encode(errBody);
        return {
          ok: false,
          status: 403,
          headers: new Headers({ 'content-length': String(errBytes.byteLength) }),
          body: new ReadableStream({ start(c) { c.enqueue(errBytes); c.close(); } }),
        } as unknown as Response;
      }) as unknown as typeof fetch;

      process.exitCode = 0;
      await runCli(['models']);
      expect(process.exitCode).toBe(0);
      expect(logs.join('\n')).toContain('Warning: could not read Ollama version');
      expect(errs.join('\n')).toContain('Warning: could not read Ollama version');

      // 2) Unknown CLI subcommand exits non-zero with UNKNOWN_COMMAND
      logs.length = 0;
      errs.length = 0;
      process.exitCode = 0;
      await runCli(['statis']);
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain('Error [UNKNOWN_COMMAND]');
      expect(errs.join('\n')).toContain('statis');

      // 3) Explicit help flags still print help and exit 0
      for (const helpArgs of [[], ['help'], ['--help'], ['-h']]) {
        logs.length = 0;
        errs.length = 0;
        process.exitCode = 0;
        await runCli(helpArgs);
        expect(process.exitCode).toBe(0);
        expect(logs.join('\n')).toMatch(/usage|commands/i);
      }
    } finally {
      process.exitCode = 0;
      process.chdir(realCwd);
      globalThis.fetch = realFetch;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe('external-io wave-11 regressions (ollama)', () => {
  it('F-c047d209: pinnedHttpFetch rejects invalid/1xx statuses via try/catch and drains null-body responses', async () => {
    // 1) Status 0 and 1xx reject cleanly instead of throwing synchronously inside socket listener
    for (const badStatus of [undefined, 100, 102, 600]) {
      const destroySpy = vi.fn();
      const resumeSpy = vi.fn();
      const reqSpy = vi.spyOn(http, 'request').mockImplementation(((_opts: unknown, cb: unknown) => {
        const req = new EventEmitter() as unknown as http.ClientRequest;
        req.end = (() => {
          const res = new EventEmitter() as unknown as http.IncomingMessage;
          res.statusCode = badStatus;
          res.statusMessage = 'Test';
          res.headers = {};
          res.destroy = destroySpy as unknown as typeof res.destroy;
          res.resume = resumeSpy as unknown as typeof res.resume;
          (cb as (r: http.IncomingMessage) => void)(res);
          return req;
        }) as typeof req.end;
        return req;
      }) as unknown as typeof http.request);
      try {
        await expect(
          pinnedHttpFetch(
            'http://example.com/',
            { address: '93.184.216.34', family: 4 },
            { headers: {} },
          ),
        ).rejects.toThrow(/Invalid HTTP response status/i);
        expect(resumeSpy).toHaveBeenCalled();
        expect(destroySpy).toHaveBeenCalled();
      } finally {
        reqSpy.mockRestore();
      }
    }

    // 2) 204 null-body response calls res.resume() and resolves cleanly with null body
    const resume204 = vi.fn();
    const req204Spy = vi.spyOn(http, 'request').mockImplementation(((_opts: unknown, cb: unknown) => {
      const req = new EventEmitter() as unknown as http.ClientRequest;
      req.end = (() => {
        const res = new EventEmitter() as unknown as http.IncomingMessage;
        res.statusCode = 204;
        res.statusMessage = 'No Content';
        res.headers = {};
        res.resume = resume204 as unknown as typeof res.resume;
        (cb as (r: http.IncomingMessage) => void)(res);
        return req;
      }) as typeof req.end;
      return req;
    }) as unknown as typeof http.request);
    try {
      const response = await pinnedHttpFetch(
        'http://example.com/',
        { address: '93.184.216.34', family: 4 },
        { headers: {} },
      );
      expect(response.status).toBe(204);
      expect(response.body).toBeNull();
      expect(resume204).toHaveBeenCalledTimes(1);
    } finally {
      req204Spy.mockRestore();
    }
  });

  it('F-99c09a8e: webfetch rejects non-text Content-Type, matches uppercase HTML, and sanitizes invalid Location', async () => {
    const realFetch = globalThis.fetch;
    const enc = new TextEncoder();
    try {
      // 1) Binary Content-Type is rejected and body is cancelled
      const cancelSpy = vi.fn().mockResolvedValue(undefined);
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '16' }),
        body: { cancel: cancelSpy },
      })) as unknown as typeof fetch;
      const binRes = await webfetch('https://93.184.216.34/pic.png');
      expect(binRes.ok).toBe(false);
      expect(binRes.error).toMatch(/Unsupported Content-Type/i);
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // 2) Uppercase TEXT/HTML triggers title extraction and tag stripping
      const html = '<HTML><HEAD><TITLE>Vault Spec</TITLE></HEAD><BODY><SCRIPT>evil()</SCRIPT><P>Clean text</P></BODY></HTML>';
      const htmlBytes = enc.encode(html);
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({
          'content-type': 'TEXT/HTML; charset=UTF-8',
          'content-length': String(htmlBytes.byteLength),
        }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(htmlBytes);
            c.close();
          },
        }),
      })) as unknown as typeof fetch;
      const htmlRes = await webfetch('https://93.184.216.34/doc');
      expect(htmlRes.ok).toBe(true);
      expect(htmlRes.title).toBe('Vault Spec');
      expect(htmlRes.content).toBe('Vault Spec Clean text');
      expect(htmlRes.content).not.toContain('evil()');

      // 3) Invalid redirect Location strips control chars and redacts query secrets
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 302,
        statusText: 'Found',
        headers: new Headers({ location: 'http://[::1\x1b[31m?token=supersecret' }),
        body: null,
      })) as unknown as typeof fetch;
      const badLocRes = await webfetch('https://93.184.216.34/redir');
      expect(badLocRes.ok).toBe(false);
      expect(badLocRes.error).toMatch(/Invalid redirect Location/i);
      expect(badLocRes.error).not.toContain('\x1b[');
      expect(badLocRes.error).not.toContain('supersecret');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('F-e928a80d: loadTranscript returns null for non-object header and skips non-object message lines', async () => {
    const root = makeTemp();
    const nullHeaderPath = join(root, 'null-header.jsonl');
    writeFileSync(nullHeaderPath, 'null\n{"role":"user","content":"hi","timestamp":"2026-01-01"}\n', 'utf-8');
    expect(await loadTranscript(nullHeaderPath, root)).toBeNull();

    const arrayHeaderPath = join(root, 'arr-header.jsonl');
    writeFileSync(arrayHeaderPath, '[]\n', 'utf-8');
    expect(await loadTranscript(arrayHeaderPath, root)).toBeNull();

    const mixedPath = join(root, 'mixed.jsonl');
    writeFileSync(
      mixedPath,
      [
        JSON.stringify({ _type: 'transcript', sessionName: 'alpha', startedAt: '2026-01-01T00:00:00Z' }),
        'null',
        '42',
        '["not","an","object"]',
        JSON.stringify({ role: 'user', content: 'kept', timestamp: '2026-01-01T00:00:01Z' }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const loaded = await loadTranscript(mixedPath, root);
    expect(loaded).not.toBeNull();
    expect(loaded!.sessionName).toBe('alpha');
    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0].content).toBe('kept');
  });

  it('F-40afcced: streamNdjsonBody reports MAX_NDJSON_LINE_CHARS when a single NDJSON line exceeds 65536 chars', async () => {
    const realFetch = globalThis.fetch;
    const enc = new TextEncoder();
    const oversizedLine = enc.encode('{"response":"' + 'x'.repeat(MAX_NDJSON_LINE_CHARS + 100));
    try {
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/x-ndjson' }),
        body: new ReadableStream({
          start(c) {
            c.enqueue(oversizedLine);
            c.close();
          },
        }),
      })) as unknown as typeof fetch;
      const client = createClient(resolveConfig({ baseUrl: 'http://127.0.0.1:11434', maxAttempts: 1 }));
      const res = await client.generate({ system: 's', prompt: 'p' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(String(MAX_NDJSON_LINE_CHARS));
        expect(res.error).not.toContain('8388608');
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('external-io wave-14 regressions (ollama)', () => {
  it('F-4eacee32 & F-5376a42f: applyConfirmed and saveSession do not touch or delete pre-existing .tmp entries', async () => {
    const root = makeTemp();
    const target = join(root, 'room.yaml');
    writeFileSync(target, 'id: old\n', 'utf-8');
    // Pre-existing directory at `${target}.tmp` would previously cause applyConfirmed to fail or attempt unlink
    mkdirSync(`${target}.tmp`);

    const applied = await applyConfirmed({ content: 'id: updated\n', targetPath: target, projectRoot: root });
    expect(applied.ok).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('id: updated\n');
    expect(existsSync(`${target}.tmp`)).toBe(true);

    // Pre-existing directory at `.ai-session.json.tmp` does not block saveSession and no session .bak is left
    mkdirSync(join(root, '.ai-session.json.tmp'));
    await saveSession(root, createSession('harbor'));
    await saveSession(root, createSession('harbor'));
    expect(existsSync(join(root, '.ai-session.json.tmp'))).toBe(true);
    expect(
      readdirSync(root).filter((f) => f.startsWith('.ai-session.json.') && (f.endsWith('.bak') || f.endsWith('.swapbak'))),
    ).toEqual([]);
  });

  it('F-b40ddba7: webfetch maps Node http.request AbortError (plain Error + ABORT_ERR) to timeout diagnostic', async () => {
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () => {
        const err = new Error('The operation was aborted') as Error & { code?: string };
        err.name = 'AbortError';
        err.code = 'ABORT_ERR';
        throw err;
      }) as unknown as typeof fetch;

      const res = await webfetch('https://93.184.216.34/slow', { timeoutMs: 250 });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('Request timed out after 250ms');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('F-d2d10bd1: validateOllamaBaseUrl rejects query strings/fragments without echoing secrets and strips trailing slashes', () => {
    expect(validateOllamaBaseUrl('http://localhost:11434/')).toBe('http://localhost:11434');
    expect(validateOllamaBaseUrl('http://localhost:11434///')).toBe('http://localhost:11434');
    expect(validateOllamaBaseUrl('http://localhost:11434/ollama/')).toBe('http://localhost:11434/ollama');
    expect(resolveConfig({ baseUrl: 'http://127.0.0.1:11434/' }).baseUrl).toBe('http://127.0.0.1:11434');

    for (const bad of [
      'http://localhost:11434?token=secretval',
      'http://localhost:11434/#secretfrag',
      'http://localhost:11434?',
      'http://localhost:11434#',
    ]) {
      try {
        validateOllamaBaseUrl(bad);
        expect.unreachable(`expected ${bad} to throw`);
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toMatch(/query strings and fragments/i);
        expect(msg).not.toContain('secretval');
        expect(msg).not.toContain('secretfrag');
      }
    }
  });

  it('F-787bd760: chat /models reports active client model and surfaces versionError warning', async () => {
    const root = makeTemp();
    const customClient: OllamaTextClient = {
      model: 'mistral-nemo:12b',
      generate: async () => ({ ok: true, text: 'ok' }),
      listModels: async () => ({ ok: true, models: [{ name: 'mistral-nemo:12b' }] }),
      version: async () => ({ ok: false, error: 'HTTP 502: bad gateway' }),
    };
    const engine = createChatEngine({ client: customClient, projectRoot: root });
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
    try {
      await handleSlashCommand('/models', engine, createTranscript(null), root, false);
    } finally {
      logSpy.mockRestore();
    }
    const out = logs.join('\n');
    expect(out).toContain('Configured model: mistral-nemo:12b');
    expect(out).toContain('Warning: could not read Ollama version (HTTP 502: bad gateway)');
    expect(out).not.toContain('is not installed');
  });

  it('F-943ba4dd: /session switch hydrates in-flight state, syncs sessionName, and clears stale staged writes', async () => {
    const root = makeTemp();
    const alpha = createSession('alpha');
    const alphaBuild = createBuildState({
      goal: 'alpha citadel',
      steps: [{
        id: 1,
        description: 'room',
        command: 'create-room',
        intent: 'scaffold',
        params: { kind: 'room', theme: 'citadel' },
        dependencies: [],
        artifactOutputs: ['rooms'],
        usePriorContent: false,
        status: 'pending',
      }],
      estimatedSteps: 1,
      warnings: [],
    });
    alphaBuild.stagedWrites['rooms/alpha.yaml'] = {
      content: 'id: alpha_room\n',
      suggestedPath: 'rooms/alpha.yaml',
      label: 'room',
      sourceStepId: 1,
    };
    alpha.activeBuild = alphaBuild;
    alpha.pendingWriteBatchOwner = 'build';
    await saveSession(root, alpha);

    const beta = createSession('beta');
    await saveSession(root, beta);

    const mockClient: OllamaTextClient = {
      generate: async () => ({ ok: true, text: 'ok' }),
    };
    const engine = createChatEngine({ client: mockClient, projectRoot: root });
    engine.memory.sessionName = 'beta';
    engine.pendingWrite = { content: 'stale', suggestedPath: 'stale.yaml', label: 'stale' };
    const transcript = createTranscript('beta');

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
    try {
      await handleSlashCommand('/session switch alpha', engine, transcript, root, false);
    } finally {
      logSpy.mockRestore();
    }

    expect(engine.memory.sessionName).toBe('alpha');
    expect(transcript.sessionName).toBe('alpha');
    expect(engine.pendingWrite).toBeNull();
    expect(engine.activeBuild?.plan.goal).toBe('alpha citadel');
    expect(engine.pendingWriteBatch).toHaveLength(1);
    expect(logs.join('\n')).toContain('Resumed in-flight build "alpha citadel"');
  });

  it('F-a82a4a27: runChatShell initializes transcript with active session name', async () => {
    const root = makeTemp();
    await saveSession(root, createSession('ironport'));

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    try {
      void runChatShell({
        client: { generate: async () => ({ ok: true, text: 'noted' }) },
        projectRoot: root,
        saveTranscripts: true,
        input,
        output,
      });

      input.write('hello ironport\n');
      await vi.waitFor(() => expect(logSpy.mock.calls.flat().join('\n')).toContain('Assistant:'));
      input.end();

      const expectedPath = defaultTranscriptPath(root, 'ironport');
      await vi.waitFor(() => expect(existsSync(expectedPath)).toBe(true));
      const header = JSON.parse(readFileSync(expectedPath, 'utf-8').split('\n')[0]) as { sessionName: string };
      expect(header.sessionName).toBe('ironport');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('F-7b12b4f8: exhausted 5xx retries include attempt count and server-health hint on generate() and listModels()', async () => {
    const realFetch = globalThis.fetch;
    const enc = new TextEncoder();
    try {
      globalThis.fetch = vi.fn(async () => {
        const bytes = enc.encode('backend overloaded');
        return {
          ok: false,
          status: 503,
          headers: new Headers({ 'content-length': String(bytes.byteLength) }),
          body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const client = createClient(
        resolveConfig({ baseUrl: 'http://127.0.0.1:11434', maxAttempts: 3, retryDelayMs: 0 }),
        { onRetry: () => {} },
      );

      const gen = await client.generate({ system: 's', prompt: 'p' });
      expect(gen.ok).toBe(false);
      if (!gen.ok) {
        expect(gen.error).toContain('HTTP 503');
        expect(gen.error).toContain('after 3 attempts');
        expect(gen.error).toContain('max retries exceeded');
        expect(gen.error).toContain('http://127.0.0.1:11434');
        expect(gen.error).toMatch(/logs and health/i);
      }

      const models = await client.listModels!();
      expect(models.ok).toBe(false);
      if (!models.ok) {
        expect(models.error).toContain('HTTP 503');
        expect(models.error).toContain('after 3 attempts');
        expect(models.error).toContain('http://127.0.0.1:11434');
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('F-c578c20c: parseFlags rejects unknown flags and missing flag values with INVALID_FLAG', async () => {
    const realCwd = process.cwd();
    const root = makeTemp();
    process.chdir(root);
    const errs: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errs.push(a.map(String).join(' '));
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Unknown flag typo
      process.exitCode = 0;
      await runCli(['apply-preview', '--write', 'out.yaml', '--confrm']);
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain('Error [INVALID_FLAG]');
      expect(errs.join('\n')).toContain('--confrm');
      expect(errs.join('\n')).toContain('ai --help');

      // Missing value at end of argv
      errs.length = 0;
      process.exitCode = 0;
      await runCli(['models', '--model']);
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain('Error [INVALID_FLAG]');
      expect(errs.join('\n')).toContain('--model');

      // Missing value followed by another flag
      errs.length = 0;
      process.exitCode = 0;
      await runCli(['create-room', '--theme', '--confirm']);
      expect(process.exitCode).toBe(1);
      expect(errs.join('\n')).toContain('Error [INVALID_FLAG]');
      expect(errs.join('\n')).toContain('--theme');
    } finally {
      process.exitCode = 0;
      process.chdir(realCwd);
      errSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
