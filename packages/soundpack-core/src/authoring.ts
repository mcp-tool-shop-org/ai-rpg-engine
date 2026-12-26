// Soundpack authoring DX — JSON load, CORE scaffold, and Node file loader.

import { readFile } from 'node:fs/promises';
import type { SoundPackManifest } from './types.js';
import {
  loadJson,
  scaffoldManifest,
  type LoadJsonOptions,
  type ScaffoldManifestOptions,
} from './authoring-json.js';

export {
  loadJson,
  scaffoldManifest,
  type LoadJsonOptions,
  type ScaffoldManifestOptions,
};

/** Read a sound-pack JSON file and {@link loadJson} it. Node-only. */
export async function loadFile(filePath: string, opts?: LoadJsonOptions): Promise<SoundPackManifest> {
  const text = await readFile(filePath, 'utf8');
  return loadJson(text, opts);
}
