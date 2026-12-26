// File-source soundpack ingest — hash variants into an AssetStore as kind audio.
// Node-only: enforces realpath directory containment and per-file size bounds.

import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { loadJson } from './authoring-json.js';
import type { SoundEntry, SoundPackManifest } from './types.js';
import { validateManifest, validateVariantFilename, type ManifestError } from './validate.js';

/** Default maximum per-file size (50 MiB) accepted during pack ingestion. */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Minimal store surface {@link ingestFilePack} writes audio blobs into. */
export type AudioAssetSink = {
  put(
    data: Uint8Array,
    input: {
      kind: 'audio';
      mimeType: string;
      tags?: string[];
      source?: string;
    },
  ): Promise<{ hash: string }>;
};

export type IngestError = {
  field: string;
  message: string;
};

export type IngestFilePackOptions = {
  /** Manifest to ingest. Default: `{dir}/manifest.json`. */
  manifest?: SoundPackManifest;
  /** Run {@link validateManifest}. Default true. */
  validate?: boolean;
  /** Maximum per-file size in bytes before rejecting. Default 50 MiB. */
  maxFileBytes?: number;
};

export type IngestResult = {
  manifest: SoundPackManifest;
  ingested: number;
  errors: IngestError[];
  warnings: IngestError[];
};

function mimeFromName(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'mp3':
      return 'audio/mpeg';
    case 'flac':
      return 'audio/flac';
    case 'm4a':
      return 'audio/mp4';
    case 'webm':
      return 'audio/webm';
    default:
      return 'application/octet-stream';
  }
}

function cloneManifest(manifest: SoundPackManifest): SoundPackManifest {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return manifest;
  }
  const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
  return {
    ...manifest,
    entries: entries.map((e) => {
      if (!e || typeof e !== 'object' || Array.isArray(e)) return e;
      const entry = {
        ...e,
        tags: Array.isArray(e.tags) ? [...e.tags] : e.tags,
        mood: Array.isArray(e.mood) ? [...e.mood] : e.mood,
        variants: Array.isArray(e.variants) ? [...e.variants] : e.variants,
      };
      if (e.hashes && typeof e.hashes === 'object' && !Array.isArray(e.hashes)) {
        entry.hashes = { ...e.hashes };
      } else if (e.hashes !== undefined) {
        entry.hashes = e.hashes;
      } else {
        delete entry.hashes;
      }
      return entry;
    }),
  };
}

function isContainedRelative(rel: string): boolean {
  if (rel.length === 0) return false;
  if (isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  return true;
}

type ContainedFileResult =
  | { ok: true; realFile: string; relativeSource: string; size: number }
  | { ok: false; message: string };

async function resolveContainedFile(
  realDir: string,
  relPath: string,
  maxBytes: number,
): Promise<ContainedFileResult> {
  const nameErr = validateVariantFilename(relPath);
  if (nameErr !== null) {
    return { ok: false, message: `unsafe path "${relPath}": ${nameErr}` };
  }
  if (isAbsolute(relPath)) {
    return { ok: false, message: `unsafe path "${relPath}": absolute paths are not permitted` };
  }

  const candidate = resolve(realDir, relPath);
  const relCandidate = relative(realDir, candidate);
  if (!isContainedRelative(relCandidate)) {
    return { ok: false, message: `path escapes pack directory: ${relPath}` };
  }

  let realFile: string;
  try {
    realFile = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, message: `file not found: ${relPath}` };
    }
    return {
      ok: false,
      message: `could not resolve ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const relReal = relative(realDir, realFile);
  if (!isContainedRelative(relReal)) {
    return { ok: false, message: `symlink or path escapes pack directory: ${relPath}` };
  }

  let fileStat;
  try {
    fileStat = await stat(realFile);
  } catch (err) {
    return {
      ok: false,
      message: `could not stat ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!fileStat.isFile()) {
    return { ok: false, message: `not a regular file: ${relPath}` };
  }

  if (fileStat.size > maxBytes) {
    return {
      ok: false,
      message: `file exceeds maximum size (${fileStat.size} > ${maxBytes} bytes): ${relPath}`,
    };
  }

  return {
    ok: true,
    realFile,
    relativeSource: relReal.split(sep).join('/'),
    size: fileStat.size,
  };
}

/**
 * Validate a file pack, put each `source: 'file'` variant into `store` as
 * `kind: 'audio'`, and record content hashes on the entry.
 */
export async function ingestFilePack(
  dir: string,
  store: AudioAssetSink,
  opts?: IngestFilePackOptions,
): Promise<IngestResult> {
  const errors: IngestError[] = [];
  const warnings: IngestError[] = [];
  const emptyManifest: SoundPackManifest = {
    name: '',
    version: '',
    description: '',
    author: '',
    entries: [],
  };

  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? opts.maxFileBytes
      : DEFAULT_MAX_FILE_BYTES;

  let realDir: string;
  try {
    realDir = await realpath(dir);
    const dirStat = await stat(realDir);
    if (!dirStat.isDirectory()) {
      return {
        manifest: emptyManifest,
        ingested: 0,
        errors: [{ field: 'dir', message: 'pack directory is not a directory' }],
        warnings,
      };
    }
  } catch (err) {
    return {
      manifest: emptyManifest,
      ingested: 0,
      errors: [
        {
          field: 'dir',
          message: `could not access pack directory: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      warnings,
    };
  }

  let manifest: SoundPackManifest;
  if (opts?.manifest) {
    manifest = cloneManifest(opts.manifest);
  } else {
    const manifestChecked = await resolveContainedFile(realDir, 'manifest.json', maxFileBytes);
    if (!manifestChecked.ok) {
      return {
        manifest: emptyManifest,
        ingested: 0,
        errors: [{ field: 'manifest', message: `could not read manifest.json: ${manifestChecked.message}` }],
        warnings,
      };
    }
    try {
      const text = await readFile(manifestChecked.realFile, 'utf8');
      manifest = cloneManifest(loadJson(text, { validate: false }));
    } catch (err) {
      return {
        manifest: emptyManifest,
        ingested: 0,
        errors: [
          {
            field: 'manifest',
            message: `could not read manifest.json: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        warnings,
      };
    }
  }

  const validate = opts?.validate !== false;
  if (validate) {
    const schemaErrors: ManifestError[] = validateManifest(manifest);
    if (schemaErrors.length > 0) {
      for (const e of schemaErrors) {
        errors.push({ field: e.field, message: e.message });
      }
      return { manifest, ingested: 0, errors, warnings };
    }
  }

  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.entries)) {
    return {
      manifest: emptyManifest,
      ingested: 0,
      errors: [...errors, { field: 'entries', message: 'entries must be an array' }],
      warnings,
    };
  }

  let ingested = 0;
  for (let i = 0; i < manifest.entries.length; i++) {
    const entry: SoundEntry = manifest.entries[i];
    if (!entry || typeof entry !== 'object') continue;
    if (entry.source !== 'file') continue;

    const existingHashes =
      entry.hashes && typeof entry.hashes === 'object' && !Array.isArray(entry.hashes)
        ? entry.hashes
        : undefined;
    const hashes = Object.assign(Object.create(null), existingHashes) as Record<string, string>;
    const variants = Array.isArray(entry.variants) ? entry.variants : [];
    if (variants.length === 0) {
      warnings.push({
        field: `entries[${i}].variants`,
        message: `file-source entry "${entry.id}" has no variants to ingest`,
      });
      continue;
    }

    for (let v = 0; v < variants.length; v++) {
      const variant = variants[v];
      if (typeof variant !== 'string' || variant.length === 0) {
        errors.push({
          field: `entries[${i}].variants[${v}]`,
          message: 'variant must be a non-empty filename',
        });
        continue;
      }

      const checked = await resolveContainedFile(realDir, variant, maxFileBytes);
      if (!checked.ok) {
        errors.push({
          field: `entries[${i}].variants[${v}]`,
          message: checked.message,
        });
        continue;
      }

      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(checked.realFile));
      } catch (err) {
        errors.push({
          field: `entries[${i}].variants[${v}]`,
          message: `could not read ${variant}: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      try {
        const meta = await store.put(bytes, {
          kind: 'audio',
          mimeType: mimeFromName(variant),
          tags: [
            `sound:${entry.id}`,
            `pack:${manifest.name}`,
            `variant:${basename(checked.relativeSource)}`,
          ],
          source: checked.relativeSource,
        });
        Object.defineProperty(hashes, variant, {
          value: meta.hash,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        ingested += 1;
      } catch (err) {
        errors.push({
          field: `entries[${i}].variants[${v}]`,
          message: `failed to store ${variant}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    entry.hashes = hashes;
  }

  return { manifest, ingested, errors, warnings };
}
