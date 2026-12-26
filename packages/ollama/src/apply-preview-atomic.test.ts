// F-5e6f3b06 & F-5d82c84b: writeFileNoFollow() and applyConfirmed() must never
// unlink the live target before staged replacement, must preserve the existing
// target on write/rename failure, and must clean up temporary staging files.
// Isolated file so vi.mock('node:fs/promises') cannot affect sibling test files.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PathLike } from 'node:fs';

const fsControl = vi.hoisted(() => ({
  failWriteOnce: false,
  renameMode: 'passthrough' as 'passthrough' | 'exdev' | 'eperm-swap-ok' | 'eperm-swap-fail',
  dest: '',
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const makeErr = (code: string, msg: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: ${msg}`), { code });
  return {
    ...actual,
    open: async (path: PathLike, flags: unknown, ...rest: unknown[]) => {
      const fh = await (actual.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(
        path,
        flags,
        ...rest,
      );
      if (fsControl.failWriteOnce) {
        fsControl.failWriteOnce = false;
        fh.writeFile = (async () => {
          throw makeErr('ENOSPC', 'simulated disk full');
        }) as typeof fh.writeFile;
      }
      return fh;
    },
    rename: async (from: PathLike, to: PathLike, ...rest: unknown[]) => {
      const fromStr = String(from);
      const toStr = String(to);
      const dest = fsControl.dest;
      if (dest && toStr === dest) {
        if (fsControl.renameMode === 'exdev') {
          throw makeErr('EXDEV', `cross-device link ${toStr}`);
        }
        if (fsControl.renameMode === 'eperm-swap-ok') {
          // Fail only while dest exists; succeed once swap moved dest aside
          try {
            await actual.access(toStr);
            throw makeErr('EPERM', `locked dest ${toStr}`);
          } catch (err) {
            if ((err as NodeJS.ErrnoException | null)?.code === 'EPERM') throw err;
          }
        }
        if (fsControl.renameMode === 'eperm-swap-fail') {
          // Always fail rename into dest — triggers restore from swapbak
          if (!fromStr.endsWith('.swapbak')) {
            throw makeErr('EPERM', `cannot replace ${toStr}`);
          }
        }
      }
      return (actual.rename as (...a: unknown[]) => Promise<unknown>)(from, to, ...rest);
    },
  };
});

describe('F-5e6f3b06 & F-5d82c84b: atomic writeFileNoFollow and applyConfirmed failure safety', () => {
  let tempDir: string;
  let writeFileNoFollow: typeof import('./apply-preview.js').writeFileNoFollow;
  let applyConfirmed: typeof import('./apply-preview.js').applyConfirmed;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'apply-atomic-'));
    fsControl.failWriteOnce = false;
    fsControl.renameMode = 'passthrough';
    fsControl.dest = '';
    const mod = await import('./apply-preview.js');
    writeFileNoFollow = mod.writeFileNoFollow;
    applyConfirmed = mod.applyConfirmed;
  });

  afterEach(async () => {
    fsControl.failWriteOnce = false;
    fsControl.renameMode = 'passthrough';
    fsControl.dest = '';
    await rm(tempDir, { recursive: true, force: true });
  });

  it('F-5e6f3b06: writeFileNoFollow preserves existing target and cleans up temp file when write fails', async () => {
    const target = join(tempDir, 'transcript.jsonl');
    await writeFile(target, 'ORIGINAL-TRANSCRIPT\n', 'utf-8');

    fsControl.failWriteOnce = true;
    await expect(writeFileNoFollow(target, 'NEW-DATA\n', tempDir, 'transcript')).rejects.toMatchObject({
      code: 'ENOSPC',
    });

    expect(await readFile(target, 'utf-8')).toBe('ORIGINAL-TRANSCRIPT\n');
    expect(await readdir(tempDir)).toEqual(['transcript.jsonl']);
  });

  it('F-5e6f3b06: writeFileNoFollow handles EPERM swap-replace cleanly and restores dest if swap replace fails', async () => {
    const target = join(tempDir, 'pack.json');
    await writeFile(target, '{"v":1}', 'utf-8');

    // EPERM fallback restores original dest if second rename fails
    fsControl.dest = target;
    fsControl.renameMode = 'eperm-swap-fail';
    await expect(writeFileNoFollow(target, '{"v":2}', tempDir, 'pack')).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(await readFile(target, 'utf-8')).toBe('{"v":1}');
    expect(await readdir(tempDir)).toEqual(['pack.json']);

    // EPERM fallback succeeds via restore-safe swap when dest is moved aside
    fsControl.renameMode = 'eperm-swap-ok';
    await writeFileNoFollow(target, '{"v":2}', tempDir, 'pack');
    expect(await readFile(target, 'utf-8')).toBe('{"v":2}');
    expect(await readdir(tempDir)).toEqual(['pack.json']);
  });

  it('F-5d82c84b: applyConfirmed preserves live target and removes tmpPath when atomicReplace fails', async () => {
    const target = join(tempDir, 'room.yaml');
    await writeFile(target, 'id: keep_me\n', 'utf-8');

    fsControl.dest = target;
    fsControl.renameMode = 'exdev';
    const res = await applyConfirmed({
      content: 'id: replace_me\n',
      targetPath: target,
      projectRoot: tempDir,
    });
    expect(res.ok).toBe(false);
    // Live target was NEVER unlinked before replace
    expect(await readFile(target, 'utf-8')).toBe('id: keep_me\n');
    // Temp file was cleaned up (only target + .bak remain)
    const files = (await readdir(tempDir)).sort();
    expect(files).toEqual(['room.yaml', 'room.yaml.bak']);
  });
});
