// apply-preview — safe file write with visible preview
// Shows what would be written, where, and how big.
// OVERWRITE previews a unified diff against the existing file.
// Writes only with explicit --confirm: sibling .bak then atomic tmp+rename.

import { randomBytes } from 'node:crypto';
import { readFile, mkdir, rename, unlink, lstat, open, realpath } from 'node:fs/promises';
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, join } from 'node:path';

export type ApplyPreviewInput = {
  content: string;
  targetPath: string;
  label?: string;
  projectRoot?: string;
};

export type ApplyPreviewResult = {
  targetPath: string;
  contentLength: number;
  existingFile: boolean;
  existingLength: number;
  delta: number;
  preview: string;
};

/**
 * Confirmed write: success lands a file, failure never does.
 * `deleted` (F-2d9f6b18) is set only by restoreFromBackup/undoLastApply when
 * undoing a CREATE removed the file rather than restoring a backup body --
 * ordinary applyConfirmed writes never set it.
 */
export type ApplyWriteResult =
  | { ok: true; path: string; bytes: number; backupPath?: string; deleted?: boolean }
  | { ok: false; error: string };

const PREVIEW_LINE_CAP = 40;

function normalizeForCompare(p: string): string {
  const normalized = resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * True when `resolved` is the project root or a descendant of it (lexical check).
 * Handles Windows drive roots (e.g. `E:\`) and case-insensitive drive/path comparisons.
 * Exported as THE sandbox predicate for every path that lands AI output on
 * disk (applyConfirmed, generatePreview, and the CLI's emit --write branch).
 * Prefer {@link withinRootReal} / {@link withinRootRealSync} for filesystem I/O
 * so symlinks and Windows junctions cannot escape the sandbox.
 */
export function withinRoot(resolved: string, projectRoot?: string): boolean {
  const root = normalizeForCompare(projectRoot ?? process.cwd());
  const target = normalizeForCompare(resolved);
  const rel = relative(root, target);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return false;
  return !isAbsolute(rel);
}

/**
 * Symlink- and junction-safe containment check (async).
 * Canonicalizes `projectRoot` and the deepest existing ancestor of `targetPath`
 * via `realpath()`, then checks containment with {@link withinRoot}.
 * Also rejects leaf symlinks whose resolved target escapes `projectRoot`.
 */
export async function withinRootReal(targetPath: string, projectRoot?: string): Promise<boolean> {
  const rawRoot = resolve(projectRoot ?? process.cwd());
  const resolvedTarget = resolve(rawRoot, targetPath);
  if (!withinRoot(resolvedTarget, rawRoot)) return false;

  let realRoot: string;
  try {
    realRoot = await realpath(rawRoot);
  } catch {
    realRoot = rawRoot;
  }

  // Walk upward from target until an existing ancestor is found so newly
  // created subpaths under a symlinked/junctioned directory are caught.
  // Before ascending past any component, inspect it with lstat() so dangling
  // symlinks / broken junctions (where realpath throws ENOENT) are refused.
  let probe = resolvedTarget;
  const tail: string[] = [];
  for (;;) {
    try {
      const realProbe = await realpath(probe);
      const canonical = tail.length > 0 ? join(realProbe, ...tail.slice().reverse()) : realProbe;
      return withinRoot(canonical, realRoot);
    } catch (err) {
      try {
        const li = await lstat(probe);
        if (li.isSymbolicLink()) return false;
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException | null)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          return false;
        }
      }
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return false;
      }
      const parent = dirname(probe);
      if (parent === probe) return withinRoot(resolvedTarget, realRoot);
      tail.push(probe.slice(parent.length).replace(/^[/\\]+/, ''));
      probe = parent;
    }
  }
}

/** Sync variant of {@link withinRootReal} for synchronous boundaries (e.g., loadProjectPack). */
export function withinRootRealSync(targetPath: string, projectRoot?: string): boolean {
  const rawRoot = resolve(projectRoot ?? process.cwd());
  const resolvedTarget = resolve(rawRoot, targetPath);
  if (!withinRoot(resolvedTarget, rawRoot)) return false;

  let realRoot: string;
  try {
    realRoot = realpathSync(rawRoot);
  } catch {
    realRoot = rawRoot;
  }

  let probe = resolvedTarget;
  const tail: string[] = [];
  for (;;) {
    try {
      const realProbe = realpathSync(probe);
      const canonical = tail.length > 0 ? join(realProbe, ...tail.slice().reverse()) : realProbe;
      return withinRoot(canonical, realRoot);
    } catch (err) {
      try {
        const li = lstatSync(probe);
        if (li.isSymbolicLink()) return false;
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException | null)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          return false;
        }
      }
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return false;
      }
      const parent = dirname(probe);
      if (parent === probe) return withinRoot(resolvedTarget, realRoot);
      tail.push(probe.slice(parent.length).replace(/^[/\\]+/, ''));
      probe = parent;
    }
  }
}

/**
 * Resolve a caller-supplied target against the sandbox root.
 * Relative paths land under `projectRoot` (default: process.cwd());
 * absolute paths replace the base (path.resolve already does this).
 */
export function resolveUnderRoot(targetPath: string, projectRoot?: string): string {
  return resolve(projectRoot ?? process.cwd(), targetPath);
}

type DiffOp = { kind: 'eq' | 'del' | 'ins'; line: string };

/** Line-level LCS ops (YAML drafts are small; O(n*m) is fine). */
export function diffLines(oldText: string, newText: string): DiffOp[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'eq', line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'del', line: a[i] });
      i++;
    } else {
      ops.push({ kind: 'ins', line: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ kind: 'del', line: a[i++] });
  while (j < m) ops.push({ kind: 'ins', line: b[j++] });
  return ops;
}

/** Unified diff (single hunk) of existing vs new payload. */
export function formatUnifiedDiff(oldText: string, newText: string, fileLabel: string): string {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const ops = diffLines(oldText, newText);
  const lines = [
    `--- ${fileLabel}`,
    `+++ ${fileLabel}`,
    `@@ -1,${a.length} +1,${b.length} @@`,
  ];
  let changed = false;
  for (const op of ops) {
    if (op.kind === 'eq') lines.push(` ${op.line}`);
    else if (op.kind === 'del') {
      lines.push(`-${op.line}`);
      changed = true;
    } else {
      lines.push(`+${op.line}`);
      changed = true;
    }
  }
  if (!changed) lines.push(' (no line changes)');
  return lines.join('\n');
}

function capPreviewBody(body: string): string {
  const lines = body.split('\n');
  if (lines.length <= PREVIEW_LINE_CAP) return body;
  return lines.slice(0, PREVIEW_LINE_CAP).join('\n')
    + `\n... (${lines.length - PREVIEW_LINE_CAP} more lines)`;
}

export async function generatePreview(input: ApplyPreviewInput): Promise<ApplyPreviewResult> {
  const resolved = resolveUnderRoot(input.targetPath, input.projectRoot);

  // Security: preview shares the same sandbox as the confirmed write. A
  // model/user-supplied targetPath that escapes the project root must NOT be
  // read here — otherwise preview becomes a file-existence/size oracle for
  // arbitrary on-disk paths outside the project. Block BEFORE any readFile.
  if (!(await withinRootReal(resolved, input.projectRoot))) {
    return {
      targetPath: resolved,
      contentLength: input.content.length,
      existingFile: false,
      existingLength: 0,
      delta: input.content.length,
      preview:
        `--- Apply Preview${input.label ? `: ${input.label}` : ''} ---\n` +
        `Target: ${resolved}\n` +
        `Status: BLOCKED — target path escapes project root\n\n` +
        `No preview generated (out-of-sandbox path).`,
    };
  }

  let existingContent = '';
  let existingFile = false;

  try {
    existingContent = await readFile(resolved, 'utf-8');
    existingFile = true;
  } catch {
    // File doesn't exist — that's fine
  }

  const contentLength = input.content.length;
  const existingLength = existingContent.length;
  const delta = contentLength - existingLength;

  const lines: string[] = [];
  lines.push(`--- Apply Preview${input.label ? `: ${input.label}` : ''} ---`);
  lines.push(`Target: ${resolved}`);
  lines.push(`Status: ${existingFile ? 'OVERWRITE' : 'CREATE'}`);
  lines.push(`Size: ${contentLength} bytes${existingFile ? ` (${delta >= 0 ? '+' : ''}${delta} from existing)` : ''}`);
  lines.push('');

  if (existingFile) {
    const diff = formatUnifiedDiff(existingContent, input.content, resolved);
    lines.push(capPreviewBody(diff));
  } else {
    const contentLines = input.content.split('\n');
    const previewLines = contentLines.slice(0, PREVIEW_LINE_CAP);
    for (const line of previewLines) {
      lines.push(`  ${line}`);
    }
    if (contentLines.length > PREVIEW_LINE_CAP) {
      lines.push(`  ... (${contentLines.length - PREVIEW_LINE_CAP} more lines)`);
    }
  }

  lines.push('');
  lines.push('To apply: re-run with --confirm');

  return {
    targetPath: resolved,
    contentLength,
    existingFile,
    existingLength,
    delta,
    preview: lines.join('\n'),
  };
}

async function atomicReplace(
  tmpPath: string,
  destPath: string,
  root: string,
  label: string,
): Promise<void> {
  try {
    await rename(tmpPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // Windows/locked filesystems may fail rename over an existing dest (EEXIST/EPERM/EACCES).
    // Mirror session.ts replaceExistingAtomic(): move dest aside to a unique swap backup,
    // move tmp into place, and restore dest from swap backup on failure — never copyFile
    // over dest and never unlink dest before tmp is in place.
    if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
      throw err;
    }
    await assertSafeWritePath(destPath, root, label);
    try {
      await lstat(destPath);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        throw err;
      }
      throw statErr;
    }
    const swapBak = `${destPath}.${process.pid}.${randomBytes(8).toString('hex')}.swapbak`;
    await assertSafeWritePath(swapBak, root, `${label} swap backup`);
    await rename(destPath, swapBak);
    try {
      await rename(tmpPath, destPath);
    } catch (replaceErr) {
      try { await rename(swapBak, destPath); } catch { /* dest unrestorable */ }
      throw replaceErr;
    }
    try { await unlink(swapBak); } catch { /* best-effort swap backup cleanup */ }
  }
}

export async function assertSafeWritePath(path: string, root: string, label: string): Promise<void> {
  if (!(await withinRootReal(path, root))) {
    throw new Error(`Error: ${label} path escapes project root (${path})`);
  }
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Error: refusing to write through symbolic link or non-regular file (${path})`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

export async function writeFileNoFollow(path: string, contents: string, root: string, label: string): Promise<void> {
  await assertSafeWritePath(path, root, label);
  const tmpPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  await assertSafeWritePath(tmpPath, root, `${label} temp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  let tmpCreated = false;
  try {
    const fh = await open(tmpPath, flags);
    tmpCreated = true;
    try {
      await fh.writeFile(contents, 'utf-8');
    } finally {
      await fh.close();
    }
    await assertSafeWritePath(path, root, label);
    await atomicReplace(tmpPath, path, root, label);
    tmpCreated = false;
  } catch (err) {
    if (tmpCreated) {
      try { await unlink(tmpPath); } catch { /* best-effort temp cleanup */ }
    }
    throw err;
  }
}

export async function applyConfirmed(input: ApplyPreviewInput): Promise<ApplyWriteResult> {
  const root = input.projectRoot ?? process.cwd();
  const resolved = resolveUnderRoot(input.targetPath, input.projectRoot);
  if (!(await withinRootReal(resolved, input.projectRoot))) {
    return { ok: false, error: `Error: target path escapes project root (${resolved})` };
  }
  await mkdir(dirname(resolved), { recursive: true });

  const tmpPath = `${resolved}.tmp`;
  try {
    await assertSafeWritePath(tmpPath, root, 'temp');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let existing: string | undefined;
  try {
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isFile()) {
      return { ok: false, error: `Error: refusing to overwrite symbolic link or non-regular file (${resolved})` };
    }
    existing = await readFile(resolved, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      return { ok: false, error: `Error: cannot read existing target (${resolved})` };
    }
  }

  let backupPath: string | undefined;
  if (existing !== undefined) {
    const candidateBackup = `${resolved}.bak`;
    try {
      await writeFileNoFollow(candidateBackup, existing, root, 'backup');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    backupPath = candidateBackup;
  }

  try {
    await writeFileNoFollow(tmpPath, input.content, root, 'temp');
    await atomicReplace(tmpPath, resolved, root, 'target');
  } catch (err) {
    try { await unlink(tmpPath); } catch { /* best-effort temp cleanup */ }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, path: resolved, bytes: input.content.length, backupPath };
}

/**
 * Restore `targetPath` from a sibling `.bak` (or an explicit backupPath), or
 * DELETE it when `wasCreate` says the write being undone had no backup
 * because it created the file (F-2d9f6b18). Used by optional session undo
 * of the last content_applied event.
 */
export async function restoreFromBackup(input: {
  targetPath: string;
  backupPath?: string;
  projectRoot?: string;
  /**
   * True when the content_applied write being undone was a CREATE: there is
   * no backup to restore from because none was ever written (applyConfirmed
   * only backs up a target that already existed). Undo instead removes the
   * file the write created. False/undefined preserves the pre-fix
   * behavior (probe backupPath, else `${resolved}.bak`) for OVERWRITE
   * undos and for legacy history details recorded before this field
   * existed.
   */
  wasCreate?: boolean;
}): Promise<ApplyWriteResult> {
  const resolved = resolveUnderRoot(input.targetPath, input.projectRoot);
  if (!(await withinRootReal(resolved, input.projectRoot))) {
    return { ok: false, error: `Error: target path escapes project root (${resolved})` };
  }

  if (input.wasCreate) {
    let bytes: number;
    try {
      const info = await lstat(resolved);
      if (info.isSymbolicLink()) {
        return { ok: false, error: `Error: refusing to remove symbolic link (${resolved})` };
      }
      bytes = info.size;
    } catch {
      return { ok: false, error: `Error: nothing to undo -- ${resolved} does not exist` };
    }
    await unlink(resolved);
    return { ok: true, path: resolved, bytes, deleted: true };
  }

  const bak = input.backupPath
    ? resolveUnderRoot(input.backupPath, input.projectRoot)
    : `${resolved}.bak`;
  if (!(await withinRootReal(bak, input.projectRoot))) {
    return { ok: false, error: `Error: backup path escapes project root (${bak})` };
  }
  let body: string;
  try {
    body = await readFile(bak, 'utf-8');
  } catch {
    return { ok: false, error: `Error: backup not found (${bak})` };
  }
  return applyConfirmed({ content: body, targetPath: resolved, projectRoot: input.projectRoot });
}

export type ParsedContentAppliedDetail = {
  targetPath: string;
  backupPath?: string;
  /**
   * True: the write was a CREATE (undo deletes). False: an OVERWRITE with a
   * real backupPath (undo restores from it). Undefined: a detail string
   * predating this field (F-2d9f6b18) or one this package never produces
   * itself (hand-written history) -- callers fall back to the legacy
   * backupPath-or-`.bak` probe rather than assume either direction.
   */
  wasCreate?: boolean;
  /**
   * True when this detail records the effect of an UNDO that deleted a
   * CREATE (formatUndoResultDetail's `(deleted by undo)` tag) -- there is
   * nothing left on disk and no backup to chain a further undo from, so
   * callers should refuse cleanly instead of guessing.
   */
  deletedByUndo?: boolean;
};

/**
 * Parse a `content_applied` history detail of the form
 * `path`, `path (create)`, `path (backup: path.bak)`, or
 * `path (deleted by undo)`.
 */
export function parseContentAppliedDetail(detail: string): ParsedContentAppliedDetail {
  const backupMatch = detail.match(/^(.*) \(backup: (.+)\)$/);
  if (backupMatch) {
    return { targetPath: backupMatch[1].trim(), backupPath: backupMatch[2].trim(), wasCreate: false };
  }
  const createMatch = detail.match(/^(.*) \(create\)$/);
  if (createMatch) {
    return { targetPath: createMatch[1].trim(), wasCreate: true };
  }
  const deletedMatch = detail.match(/^(.*) \(deleted by undo\)$/);
  if (deletedMatch) {
    return { targetPath: deletedMatch[1].trim(), deletedByUndo: true };
  }
  return { targetPath: detail.trim() };
}

/**
 * Build the `content_applied` history detail for a successful write
 * (F-2d9f6b18) -- the single producer `parseContentAppliedDetail` parses.
 * Explicitly tags CREATE vs OVERWRITE rather than letting readers infer it
 * from backup-suffix presence/absence.
 */
export function formatContentAppliedDetail(result: { path: string; backupPath?: string }): string {
  return result.backupPath
    ? `${result.path} (backup: ${result.backupPath})`
    : `${result.path} (create)`;
}

/**
 * Build the `content_applied` history detail for the RESULT of an undo
 * (F-2d9f6b18). A restore-from-backup undo produces an ordinary
 * ApplyWriteResult (backupPath set the same way a fresh OVERWRITE's would,
 * since restoreFromBackup's non-delete path runs through applyConfirmed) so
 * formatContentAppliedDetail already describes it correctly, and a further
 * /undo can restore right back to the content this one replaced. A
 * CREATE-undo instead DELETED the file (`result.deleted`): there is no
 * backup and no new content, so tag it distinctly rather than let it be
 * misparsed as a fresh CREATE (which a further /undo would then try to
 * delete again, based on a file that no longer exists).
 */
export function formatUndoResultDetail(result: { path: string; backupPath?: string; deleted?: boolean }): string {
  if (result.deleted) return `${result.path} (deleted by undo)`;
  return formatContentAppliedDetail(result);
}

/** Restore the last `content_applied` target from its backup (or target.bak). */
export async function undoLastApply(input: {
  history: ReadonlyArray<{ kind: string; detail: string }>;
  projectRoot?: string;
  targetPath?: string;
}): Promise<ApplyWriteResult> {
  const last = [...input.history].reverse().find((event) => event.kind === 'content_applied');
  const parsed = last ? parseContentAppliedDetail(last.detail) : undefined;
  const targetPath = input.targetPath ?? parsed?.targetPath;
  if (!targetPath) {
    return { ok: false, error: 'Error: nothing to undo (no content_applied event and no --write path)' };
  }
  if (parsed?.deletedByUndo) {
    return { ok: false, error: `Error: nothing to undo -- the last change already removed ${targetPath}` };
  }
  return restoreFromBackup({
    targetPath,
    backupPath: parsed?.backupPath,
    wasCreate: parsed?.wasCreate,
    projectRoot: input.projectRoot,
  });
}
