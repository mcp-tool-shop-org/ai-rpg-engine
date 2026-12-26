// Node.js filesystem loader for ContentPack JSON files (`@ai-rpg-engine/content-schema/node`).

import * as fs from 'node:fs';
import type { ContentPack } from './refs.js';
import { validateGameContent } from './refs.js';
import { formatErrors, type ValidationError } from './validate.js';
import { loadContent, type LoadFromFileResult } from './loader.js';
import { sanitizeDiagnosticText } from './diagnostic.js';

const MAX_FILE_DIAG_LEN = 256;

/** Default maximum content pack JSON file size (16 MiB; F-4dd861cb). */
export const DEFAULT_MAX_CONTENT_FILE_BYTES = 16 * 1024 * 1024;

export type LoadFromFileOptions = {
  /** Maximum file size in bytes (defaults to 16 MiB). */
  maxBytes?: number;
  /** Permit loading through a symlink target (defaults to false). */
  allowSymlinks?: boolean;
};

/**
 * Loads a content pack from a JSON file on local disk, then validates it.
 *
 * Pipeline (all local, deterministic — no network, no clock, no RNG):
 * 1. Inspect metadata via `fs.lstatSync` (rejecting non-regular files, symlinks
 *    by default, and files exceeding `maxBytes`; F-4dd861cb) and read the file.
 * 2. Parse the JSON. Malformed JSON is reported as a structured `file` error with a
 *    parse hint (CA-02 boundary discipline) — the caller never sees a raw `SyntaxError`.
 * 3. Run {@link loadContent} (structural + per-element validation) AND
 *    {@link validateGameContent} (cross-reference validation, deriving registries from
 *    the pack itself). Errors and advisories from both are merged; advisories never flip `ok`.
 *
 * On any boundary failure (read/parse) the returned `pack` is `{}` and `ok` is false.
 */
export function loadContentFromFile(
  filePath: string,
  options: LoadFromFileOptions = {},
): LoadFromFileResult {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    const got = options === null ? 'null' : Array.isArray(options) ? 'array' : typeof options;
    return {
      ok: false,
      errors: [
        {
          path: 'options',
          message: `options must be an object if provided (got ${got}) — pass { maxBytes?, allowSymlinks? } or omit options`,
        },
      ],
      pack: {},
      summary: `Content invalid (1 error): options must be an object if provided (got ${got}).`,
      advisories: [],
    };
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CONTENT_FILE_BYTES;
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return {
      ok: false,
      errors: [
        {
          path: 'options.maxBytes',
          message: `options.maxBytes must be a positive finite number (got ${String(maxBytes)}) — pass a byte limit > 0 or omit maxBytes to use the default (${DEFAULT_MAX_CONTENT_FILE_BYTES})`,
        },
      ],
      pack: {},
      summary: `Content invalid (1 error): options.maxBytes must be a positive finite number (got ${String(maxBytes)}).`,
      advisories: [],
    };
  }

  const safePath = sanitizeDiagnosticText(filePath, MAX_FILE_DIAG_LEN);

  // Boundary 1: inspect metadata & read the file. Wrap fs calls so ENOENT/EACCES/EISDIR
  // and oversized / non-regular files surface as structured errors rather than raw throws.
  let raw: string;
  try {
    let stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      if (options.allowSymlinks !== true) {
        return {
          ok: false,
          errors: [
            {
              path: 'file',
              message: `refusing to read symbolic link "${safePath}" — pass a regular file path or set allowSymlinks: true`,
            },
          ],
          pack: {},
          summary: `Content invalid (1 error): "${safePath}" is a symbolic link.`,
          advisories: [],
        };
      }
      stat = fs.statSync(filePath);
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        errors: [
          {
            path: 'file',
            message: `"${safePath}" is not a regular file — only regular JSON files can be loaded`,
          },
        ],
        pack: {},
        summary: `Content invalid (1 error): "${safePath}" is not a regular file.`,
        advisories: [],
      };
    }
    if (stat.size > maxBytes) {
      return {
        ok: false,
        errors: [
          {
            path: 'file',
            message:
              `"${safePath}" exceeds maximum allowed file size (${stat.size} bytes > ${maxBytes} bytes) — ` +
              'pass a larger options.maxBytes limit if this content pack is intentionally larger',
          },
        ],
        pack: {},
        summary: `Content invalid (1 error): "${safePath}" exceeds maximum file size (raise options.maxBytes to allow larger files).`,
        advisories: [],
      };
    }
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), MAX_FILE_DIAG_LEN);
    return {
      ok: false,
      errors: [
        {
          path: 'file',
          message: `could not read content file "${safePath}": ${reason} — check the path exists and is readable`,
        },
      ],
      pack: {},
      summary: `Content invalid (1 error): could not read "${safePath}".`,
      advisories: [],
    };
  }

  // Boundary 2: parse the JSON. Malformed JSON becomes a structured `file` error with a
  // hint — never a raw SyntaxError escaping to the caller.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), MAX_FILE_DIAG_LEN);
    return {
      ok: false,
      errors: [
        {
          path: 'file',
          message: `invalid JSON in "${safePath}": ${reason} — fix the JSON syntax (a trailing comma or unclosed bracket is the usual cause)`,
        },
      ],
      pack: {},
      summary: `Content invalid (1 error): "${safePath}" is not valid JSON.`,
      advisories: [],
    };
  }

  const structural = loadContent(parsed as ContentPack);

  const cross = structural.ok
    ? validateGameContent(structural.pack)
    : { errors: [] as ValidationError[], advisories: [] as ValidationError[] };

  const seenErrors = new Set<string>();
  const errors: ValidationError[] = [];
  for (const e of [...structural.errors, ...cross.errors]) {
    const key = `${e.path} ${e.message}`;
    if (seenErrors.has(key)) continue;
    seenErrors.add(key);
    errors.push(e);
  }

  const seenAdvisories = new Set<string>();
  const advisories: ValidationError[] = [];
  for (const a of [...structural.advisories, ...cross.advisories]) {
    const key = `${a.path} ${a.message}`;
    if (seenAdvisories.has(key)) continue;
    seenAdvisories.add(key);
    advisories.push(a);
  }

  const ok = errors.length === 0;
  const summary = ok
    ? structural.summary
    : `Content invalid (${errors.length} error${errors.length === 1 ? '' : 's'}):\n${formatErrors({ ok: false, errors })}` +
      (!structural.ok
        ? '\nNote: cross-reference validation (validateRefs / validateGameContent) was skipped due to structural errors above — fix them and re-run to check references.'
        : '');

  return {
    ok,
    errors,
    pack: structural.pack,
    summary,
    advisories,
  };
}
