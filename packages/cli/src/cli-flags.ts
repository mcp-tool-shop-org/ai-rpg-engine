// Shared strict CLI flag helpers.

export type JsonFlagParseResult =
  | { ok: true; json: boolean }
  | { ok: false; token: string };

/**
 * Strict `--json` boolean flag parser (F-0aa43e96).
 * Accepts bare `--json` only; rejects any `--json=<value>` form (including
 * `--json=false`, `--json=0`, `--json=`, or `--json=typo`) so callers fail
 * with exit code 1 instead of silently enabling JSON output.
 */
export function parseJsonFlag(
  args: readonly string[],
  valueSlots?: ReadonlySet<number>,
): JsonFlagParseResult {
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (valueSlots?.has(i)) continue;
    const arg = args[i];
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--json=')) {
      return { ok: false, token: arg };
    }
  }
  return { ok: true, json };
}
