import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as FsPromises from 'node:fs/promises';

let unlinkErrorForPath: ((target: string) => NodeJS.ErrnoException | null) | null = null;
let readFileErrorForPath: ((target: string) => NodeJS.ErrnoException | null) | null = null;

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    unlink: vi.fn(async (p: Parameters<typeof actual.unlink>[0]) => {
      const target = String(p);
      const err = unlinkErrorForPath?.(target);
      if (err) throw err;
      return actual.unlink(p);
    }),
    readFile: vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
      const target = String(args[0]);
      const err = readFileErrorForPath?.(target);
      if (err) throw err;
      return actual.readFile(...args);
    }),
  };
});

import * as fs from 'node:fs/promises';
import { FileAssetStore, type FileAssetStoreDiagnostic } from './file-store.js';
import type { AssetInput } from './types.js';

const testInput: AssetInput = {
  kind: 'portrait',
  mimeType: 'image/png',
  tags: ['npc'],
};

describe('FileAssetStore.delete() non-ENOENT unlink handling (F-4bbe8866)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    unlinkErrorForPath = null;
    readFileErrorForPath = null;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-del-err-'));
  });

  afterEach(async () => {
    unlinkErrorForPath = null;
    readFileErrorForPath = null;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('emits delete_failed, preserves sidecar, and keeps blob visible/retryable when unlinking .bin fails with EBUSY', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const store = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const data = new Uint8Array([10, 20, 30, 40]);
    const meta = await store.put(data, testInput);
    const shardDir = path.join(tmpDir, meta.hash.slice(0, 2));
    const binPath = path.join(shardDir, `${meta.hash}.bin`);
    const jsonPath = path.join(shardDir, `${meta.hash}.json`);

    unlinkErrorForPath = (target) => {
      if (target.endsWith('.bin')) {
        const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        return err;
      }
      return null;
    };

    expect(await store.delete(meta.hash)).toBe(false);
    expect(diagnostics.some((d) => d.code === 'delete_failed' && d.path.endsWith('.bin'))).toBe(true);

    // Sidecar must remain intact so the blob is still visible to list/count/totalBytes and retryable
    await expect(fs.access(binPath)).resolves.toBeUndefined();
    await expect(fs.access(jsonPath)).resolves.toBeUndefined();
    expect(await store.count()).toBe(1);
    expect(await store.totalBytes()).toBe(4);
    expect((await store.list()).map((m) => m.hash)).toEqual([meta.hash]);

    // Once the lock clears, retry succeeds and removes both files
    unlinkErrorForPath = null;
    expect(await store.delete(meta.hash)).toBe(true);
    expect(await store.count()).toBe(0);
    expect(await store.has(meta.hash)).toBe(false);
  });

  it('ignores ENOENT on .bin unlink without emitting delete_failed and still cleans up the sidecar', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const store = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const data = new Uint8Array([1, 2, 3]);
    const meta = await store.put(data, testInput);
    const jsonPath = path.join(tmpDir, meta.hash.slice(0, 2), `${meta.hash}.json`);

    unlinkErrorForPath = (target) => {
      if (target.endsWith('.bin')) {
        const err = new Error('no such file') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        return err;
      }
      return null;
    };

    expect(await store.delete(meta.hash)).toBe(true);
    expect(diagnostics.some((d) => d.code === 'delete_failed')).toBe(false);
    await expect(fs.access(jsonPath)).rejects.toThrow();
  });

  it('F-0f47df13: reports partial-delete context and returns true when .bin unlink succeeds but .json unlink fails', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const store = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const data = new Uint8Array([7, 8, 9, 10]);
    const meta = await store.put(data, testInput);
    const shardDir = path.join(tmpDir, meta.hash.slice(0, 2));
    const binPath = path.join(shardDir, `${meta.hash}.bin`);
    const jsonPath = path.join(shardDir, `${meta.hash}.json`);

    unlinkErrorForPath = (target) => {
      if (target.endsWith('.json')) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        return err;
      }
      return null;
    };

    // Blob was permanently removed, so delete returns true AND emits explicit partial-delete diagnostic
    expect(await store.delete(meta.hash)).toBe(true);
    await expect(fs.access(binPath)).rejects.toThrow();
    await expect(fs.access(jsonPath)).resolves.toBeUndefined();
    const diag = diagnostics.find((d) => d.code === 'delete_failed' && d.path.endsWith('.json'));
    expect(diag).toBeDefined();
    expect(diag!.message).toContain('partial delete');
    expect(diag!.message).toContain('orphaned sidecar');
  });

  it('F-2b377ad9: emits io_error diagnostic on non-ENOENT blob read error instead of silently returning null', async () => {
    const diagnostics: FileAssetStoreDiagnostic[] = [];
    const store = new FileAssetStore(tmpDir, undefined, {
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const meta = await store.put(new Uint8Array([1, 2, 3, 4]), testInput);
    readFileErrorForPath = (target) => {
      if (target.endsWith('.bin')) {
        const err = new Error('input/output error') as NodeJS.ErrnoException;
        err.code = 'EIO';
        return err;
      }
      return null;
    };

    expect(await store.get(meta.hash)).toBeNull();
    const ioDiag = diagnostics.find((d) => d.code === 'io_error' && d.path.endsWith('.bin'));
    expect(ioDiag).toBeDefined();
    expect(ioDiag!.message).toContain('EIO');
  });
});
