// Soundpack authoring DX — JSON load, CORE scaffold, and Node file loader.

import { readFile, stat } from 'node:fs/promises';
import type { SoundPackManifest } from './types.js';
import {
  loadJson,
  scaffoldManifest,
  type LoadJsonOptions,
  type ScaffoldManifestOptions,
} from './authoring-json.js';
import { DEFAULT_MAX_FILE_BYTES } from './ingest.js';

export {
  loadJson,
  scaffoldManifest,
  type LoadJsonOptions,
  type ScaffoldManifestOptions,
};

/** Read a sound-pack JSON file and {@link loadJson} it. Node-only. */
export async function loadFile(filePath: string, opts?: LoadJsonOptions): Promise<SoundPackManifest> {
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? opts.maxFileBytes
      : DEFAULT_MAX_FILE_BYTES;
  const fileStat = await stat(filePath);
  if (!fileStat.isFile()) {
    throw new Error(`[soundpack-core] loadFile() path is not a regular file: ${filePath}`);
  }
  if (fileStat.size > maxFileBytes) {
    throw new Error(
      `[soundpack-core] loadFile() file exceeds maximum size (${fileStat.size} > ${maxFileBytes} bytes): ${filePath}`,
    );
  }
  const text = await readFile(filePath, 'utf8');
  return loadJson(text, opts);
}
