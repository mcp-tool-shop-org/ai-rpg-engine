// Bounded regular-file synchronous reader shared across CLI entry points
// (F-8ea9387f, F-1c1e48bb) so pointing a command at a FIFO, device, directory,
// or oversized file fails fast before allocating or hanging in readFileSync.

import * as fs from 'node:fs';

/** Max bytes for save files (matches bin.ts SAVE_META_MAX_BYTES). */
export const SAVE_FILE_MAX_BYTES = 16 * 1024 * 1024;

/** Max bytes for --manifest JSON files. */
export const MANIFEST_MAX_BYTES = 1 * 1024 * 1024;

/** Max bytes for content-audit and profile JSON files. */
export const CLI_JSON_FILE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Verify `filePath` is a regular file within `maxBytes` via `statSync`, then
 * read it as UTF-8. Throws an Error with a descriptive message if the path is
 * missing, not a regular file (directory, FIFO, device), or exceeds `maxBytes`.
 */
export function readBoundedRegularFileSync(filePath: string, maxBytes: number): string {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error('path is not a regular file');
  }
  if (stat.size > maxBytes) {
    throw new Error(`file is ${stat.size} bytes (limit ${maxBytes})`);
  }
  return fs.readFileSync(filePath, 'utf-8');
}
