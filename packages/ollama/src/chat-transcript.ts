// Transcript persistence — save /load chat sessions.
// Transcripts are line-delimited JSON (one message per line).
// Chat engine calls save() after each exchange. Reads are on demand.

import { readFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { withinRootReal, resolveUnderRoot, writeFileNoFollow } from './apply-preview.js';
import type { ChatMessage, ChatTranscript } from './chat-types.js';

/** Sandboxed save: success returns the path written, failure never writes. */
export type TranscriptSaveResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export function createTranscript(sessionName: string | null): ChatTranscript {
  return {
    sessionName: sessionName ?? 'unnamed',
    startedAt: new Date().toISOString(),
    messages: [],
  };
}

export function addToTranscript(transcript: ChatTranscript, message: ChatMessage): void {
  transcript.messages.push(message);
}

/** Default transcript path: <projectRoot>/.ai-transcripts/<slug>-<date>.jsonl */
export function defaultTranscriptPath(projectRoot: string, sessionName: string | null): string {
  const slug = (sessionName ?? 'chat').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const date = new Date().toISOString().slice(0, 10);
  return join(projectRoot, '.ai-transcripts', `${slug}-${date}.jsonl`);
}

/**
 * Save transcript as JSONL (one JSON object per line).
 *
 * Sandboxed to `projectRoot` (default: process.cwd()) via the same
 * withinRoot() predicate apply-preview.ts's generatePreview/applyConfirmed
 * and the CLI's --write flag use for every other AI-output-to-disk path in
 * this package (v2.6 audit F-2992b0cf). saveTranscript/loadTranscript are
 * exported from the package's public index.ts, so a caller-supplied `path`
 * must be confined HERE, not merely by caller discipline — today's only
 * production call site (chat-shell.ts) always derives `path` from
 * defaultTranscriptPath(), which is already inside the sandbox.
 */
export async function saveTranscript(
  path: string,
  transcript: ChatTranscript,
  projectRoot?: string,
): Promise<TranscriptSaveResult> {
  const root = projectRoot ?? process.cwd();
  const resolved = resolveUnderRoot(path, root);
  if (!(await withinRootReal(resolved, root))) {
    return { ok: false, error: `Error: target path escapes project root (${resolved})` };
  }

  const header = JSON.stringify({
    _type: 'transcript',
    sessionName: transcript.sessionName,
    startedAt: transcript.startedAt,
    messageCount: transcript.messages.length,
  });

  const lines = [header];
  for (const msg of transcript.messages) {
    lines.push(JSON.stringify({
      role: msg.role,
      content: msg.content,
      timestamp: msg.timestamp,
      ...(msg.actions?.length ? { actions: msg.actions.map(a => ({ command: a.command, status: a.status })) } : {}),
    }));
  }

  await mkdir(dirname(resolved), { recursive: true });
  try {
    await writeFileNoFollow(resolved, lines.join('\n') + '\n', root, 'transcript');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
  return { ok: true, path: resolved };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Load a transcript from a JSONL file.
 *
 * Same project-root sandbox as saveTranscript() (v2.6 audit F-2992b0cf): a
 * path outside `projectRoot` is treated the same as "not found" — rejected
 * BEFORE the read, so this can never become a file-existence/content oracle
 * for arbitrary on-disk paths outside the project.
 */
export async function loadTranscript(path: string, projectRoot?: string): Promise<ChatTranscript | null> {
  const resolved = resolveUnderRoot(path, projectRoot);
  if (!(await withinRootReal(resolved, projectRoot))) return null;

  let raw: string;
  try {
    raw = await readFile(resolved, 'utf-8');
  } catch {
    return null;
  }

  const lines = raw.trim().split('\n').filter(l => l.length > 0);
  if (lines.length === 0) return null;

  // A malformed header means we can't trust the file's metadata — honor the
  // documented `ChatTranscript | null` contract and bail rather than throw.
  let rawHeader: unknown;
  try {
    rawHeader = JSON.parse(lines[0]);
  } catch {
    return null;
  }
  if (!isPlainObject(rawHeader)) return null;
  const header = rawHeader as { sessionName?: unknown; startedAt?: unknown };
  const messages: ChatMessage[] = [];

  for (let i = 1; i < lines.length; i++) {
    // Skip a corrupt line instead of throwing — one bad line shouldn't sink
    // the whole transcript (contract: never throw, return null on total failure).
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!isPlainObject(rawParsed)) continue;
    const parsed = rawParsed as {
      role?: ChatMessage['role'];
      content?: string;
      timestamp?: string;
      actions?: ChatMessage['actions'];
    };
    messages.push({
      role: parsed.role as ChatMessage['role'],
      content: parsed.content as string,
      timestamp: parsed.timestamp as string,
      ...(parsed.actions ? { actions: parsed.actions } : {}),
    });
  }

  return {
    sessionName: typeof header.sessionName === 'string' ? header.sessionName : 'unnamed',
    startedAt: typeof header.startedAt === 'string' ? header.startedAt : '',
    messages,
  };
}
