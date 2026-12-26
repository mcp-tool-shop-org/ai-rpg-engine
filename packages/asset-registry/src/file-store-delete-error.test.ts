import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as FsPromises from 'node:fs/promises';

let unlinkErrorForPath: ((target: string) => NodeJS.ErrnoException | null) | null = null;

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
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-del-err-'));
  });

  afterEach(async () => {
    unlinkErrorForPath = null;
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
});
