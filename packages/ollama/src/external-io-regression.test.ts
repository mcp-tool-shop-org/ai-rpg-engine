import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import https from 'node:https';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyConfirmed, withinRoot, withinRootReal, withinRootRealSync } from './apply-preview.js';
import { resolveConfig } from './config.js';
import { createClient } from './client.js';
import { isAllowedUrl, pinnedHttpFetch } from './chat-webfetch.js';
import { endSession, exportSession, loadSession, saveSession, createSession } from './session.js';
import { resolveImportTarget } from './session-import.js';
import { assembleContentPack } from './commands/emit-pack.js';
import { loadProjectPack } from './replay-producer.js';
import { parseYamlish } from './validators.js';
import { scaffoldAndCritique } from './macros.js';
import { createTranscript, saveTranscript, loadTranscript } from './chat-transcript.js';
import { handleSlashCommand } from './chat-shell.js';
import { createChatEngine } from './chat-engine.js';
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

    if (trySymlink(victimTmp, `${target}.tmp`, 'file')) {
      const tmpRes = await applyConfirmed({ content: 'id: new\n', targetPath: target, projectRoot: root });
      expect(tmpRes.ok).toBe(false);
      expect(readFileSync(victimTmp, 'utf-8')).toBe('ORIGINAL-TMP');
      expect(readFileSync(target, 'utf-8')).toBe('id: old\n');
      rmSync(`${target}.tmp`, { force: true });
    }

    // Dangling symlink pointing outside root on CREATE path
    const danglingTmp = join(outside, 'dangling-tmp.txt');
    const freshTarget = join(root, 'fresh.yaml');
    if (trySymlink(danglingTmp, `${freshTarget}.tmp`, 'file')) {
      const createRes = await applyConfirmed({ content: 'id: fresh\n', targetPath: freshTarget, projectRoot: root });
      expect(createRes.ok).toBe(false);
      expect(existsSync(danglingTmp)).toBe(false);
      expect(existsSync(freshTarget)).toBe(false);
      rmSync(`${freshTarget}.tmp`, { force: true });
    }
  });

  it('F-c4495d17: saveSession refuses symlinked .tmp/.bak/.new paths and endSession refuses symlinked active session', async () => {
    const root = makeTemp();
    const outside = makeTemp();
    const victim = join(outside, 'victim-session.txt');
    writeFileSync(victim, 'UNTOUCHED', 'utf-8');

    const activeTmp = join(root, '.ai-session.json.tmp');
    if (trySymlink(victim, activeTmp, 'file')) {
      await expect(saveSession(root, createSession('blocked'))).rejects.toThrow(/escapes project root|symlink/i);
      expect(readFileSync(victim, 'utf-8')).toBe('UNTOUCHED');
      rmSync(activeTmp, { force: true });
    }

    const activeLink = join(root, '.ai-session.json');
    if (trySymlink(victim, activeLink, 'file')) {
      await expect(endSession(root)).rejects.toThrow(/symlink|non-regular/i);
      expect(readFileSync(victim, 'utf-8')).toBe('UNTOUCHED');
      rmSync(activeLink, { force: true });
    }
  });
});
