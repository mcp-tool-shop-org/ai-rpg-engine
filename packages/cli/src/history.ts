// Run history — one JSON line per COMPLETED session (victory or defeat; a
// mid-session quit records nothing), appended to runs.jsonl in the CLI's save
// directory. The adventure select surfaces the last few as a "Recent runs"
// block, so the table remembers how the last stories ended.
//
// Failure posture mirrors saveGameGuarded (CS-C-008): every fs touch is
// guarded — a history write/read failure prints one structured line (or
// silently yields no history for reads) and NEVER crashes or blocks the
// session. History is a nicety; the game is the point.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeDiagnosticText } from '@ai-rpg-engine/content-schema';
import { glyphsFor } from '@ai-rpg-engine/terminal-ui';

let historyAtomicWriteSeq = 0;

function writeFileAtomicSync(dest: string, content: string): void {
  const tmpPath = `${dest}.tmp-${process.pid}-${++historyAtomicWriteSeq}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, dest);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best-effort cleanup of temp file
    }
    throw err;
  }
}

/** One completed session, as recorded in runs.jsonl. */
export type RunRecord = {
  /** ISO timestamp of the session end. */
  ts: string;
  /** The pack's manifest id (world.meta.gameId's authority). */
  packId: string;
  outcome: 'victory' | 'defeat';
  /** The campaign-layer trigger id, when evaluateEndgame's thresholds fired. */
  endingId?: string;
  /** Rounds survived (world.meta.tick). */
  rounds: number;
  /** Enemies defeated. */
  kills: number;
  /** XP earned (see computeSessionStats). */
  xp: number;
};

export const RUNS_FILE_NAME = 'runs.jsonl';

/** How many history entries the adventure select shows. */
export const RECENT_RUNS_SHOWN = 3;

/** Retained JSONL lines after prune-on-append (a small multiple of the display cap). */
export const HISTORY_KEEP_LINES = RECENT_RUNS_SHOWN * 10;

/** Skip readFileSync (and degrade to []) when runs.jsonl is larger than this. */
export const HISTORY_MAX_BYTES = 64 * 1024;

/**
 * Append one run record to `<saveDir>/runs.jsonl` (creating the directory on
 * first write, same as the save path). Returns false — never throws — when
 * the filesystem refuses; the caller keeps the session flow either way.
 */
export function appendRunRecord(
  record: RunRecord,
  saveDir: string,
  log: (msg: string) => void = console.log,
): boolean {
  const filePath = path.join(saveDir, RUNS_FILE_NAME);
  const line = JSON.stringify(record) + '\n';
  try {
    if (!fs.existsSync(saveDir)) {
      fs.mkdirSync(saveDir, { recursive: true });
    }
    // Over-budget files are rotated (rewrite as this one record) rather than
    // appended-then-fully-read: the read of a multi-MB jsonl is the OOM the
    // header promises never to take inside the interactive loop.
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        throw new Error('runs.jsonl is not a regular file');
      }
      if (stat.size > HISTORY_MAX_BYTES) {
        writeFileAtomicSync(filePath, line);
        return true;
      }
      fs.appendFileSync(filePath, line, 'utf-8');
      pruneRunHistory(filePath);
    } else {
      writeFileAtomicSync(filePath, line);
    }
  } catch (err) {
    const reason = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 240);
    const displayPath = sanitizeDiagnosticText(path.resolve(filePath), 240);
    log(`  [HISTORY_WRITE_FAILED] Could not record this run in ${displayPath}: ${reason}`);
    return false;
  }
  return true;
}

/** Keep the last HISTORY_KEEP_LINES non-empty records. Best-effort — a prune
 *  failure leaves the extra lines in place rather than losing the append. */
function pruneRunHistory(filePath: string): void {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return;
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length <= HISTORY_KEEP_LINES) return;
  writeFileAtomicSync(filePath, lines.slice(-HISTORY_KEEP_LINES).join('\n') + '\n');
}

/** Shape guard for one parsed history line — foreign/corrupt lines are skipped. */
function isRunRecord(value: unknown): value is RunRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.ts === 'string' &&
    typeof r.packId === 'string' &&
    (r.outcome === 'victory' || r.outcome === 'defeat') &&
    typeof r.rounds === 'number' &&
    Number.isFinite(r.rounds) &&
    typeof r.kills === 'number' &&
    Number.isFinite(r.kills) &&
    typeof r.xp === 'number' &&
    Number.isFinite(r.xp)
  );
}

/**
 * Read the most recent `limit` completed runs, NEWEST FIRST. Missing file,
 * unreadable file, and corrupt lines all degrade to "less history" — never
 * a throw (the adventure select must render with or without a past).
 */
export function readRunHistory(
  saveDir: string,
  limit = RECENT_RUNS_SHOWN,
  log: (msg: string) => void = console.log,
): RunRecord[] {
  const filePath = path.join(saveDir, RUNS_FILE_NAME);
  let raw: string;
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return [];
    if (stat.size > HISTORY_MAX_BYTES) {
      const displayPath = sanitizeDiagnosticText(path.resolve(filePath), 240);
      log(`  [HISTORY_TOO_LARGE] ${displayPath} is ${stat.size} bytes (limit ${HISTORY_MAX_BYTES}); skipping history rather than loading it.`);
      return [];
    }
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }

  const records: RunRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRunRecord(parsed)) records.push(parsed);
    } catch {
      // Corrupt line — skip it; the rest of the history still counts.
    }
  }
  return records.slice(-limit).reverse();
}

/**
 * The "Recent runs" block for the adventure select — '' when there is no
 * history so the caller can skip the section cleanly. `packNames` maps pack
 * ids to display names; unknown
 * ids (a pack no longer installed) fall back to the raw id.
 */
export function formatRecentRuns(
  records: RunRecord[],
  packNames: Map<string, string> = new Map(),
): string {
  if (records.length === 0) return '';
  const g = glyphsFor();
  const lines: string[] = ['  Recent runs:'];
  for (const r of records) {
    const mark = r.outcome === 'victory' ? g.victory : g.defeat;
    const name = sanitizeDiagnosticText(packNames.get(r.packId) ?? r.packId, 120);
    const rounds = `${r.rounds} round${r.rounds === 1 ? '' : 's'}`;
    const kills = `${r.kills} kill${r.kills === 1 ? '' : 's'}`;
    const day = sanitizeDiagnosticText(r.ts.slice(0, 10), 32);
    lines.push(`    ${mark} ${g.emDash} ${name} ${g.midDot} ${rounds}, ${kills} ${g.midDot} ${day}`);
  }
  return lines.join('\n');
}
