---
title: "Chapter 33 — Deterministic Replay"
description: "Deterministic Replay"
sidebar:
  order: 33
---


> Part VIII — Debugging and Tools

Action log replay.

## How It Works

Every player action is recorded in an action log alongside the random seed used for that session. Because the engine is deterministic, replaying the same actions with the same seed produces the exact same sequence of events.

## Running a Replay

Both modes read `.ai-rpg-engine/save.json` relative to the current working directory and match the saved `gameId` against the installed starter packs:

```bash
# Re-simulate every recorded action through a fresh engine from the saved seed
ai-rpg-engine replay --replay

# Restore the saved world state directly (no re-simulation)
ai-rpg-engine replay
```

From a monorepo checkout, invoke `node packages/cli/dist/bin.js replay --replay`; without a global install, use `npx @ai-rpg-engine/cli replay --replay`.

- **Default (`replay`)** restores the serialized world state (entities, event log, globals, and RNG state) into a wired engine without re-simulating the action log.
- **`--replay`** creates a fresh game from the saved seed and re-executes every recorded action in the action log to reproduce the session deterministically.

## Debugging Workflows

Replay is the primary debugging tool for AI RPG Engine:

1. **Reproduce a bug** — replay the session that triggered it
2. **Isolate the cause** — add logging or breakpoints and replay again
3. **Verify the fix** — replay the same session after changing code

Because events are deterministic, a bug that happened once will happen every time on replay.

## Regression Testing

Action logs can be committed to the repository as regression tests. If a code change causes different events from the same inputs, the replay will fail — catching unintended behavior changes automatically.

## Example

```text
3 actions → 13 events (deterministic)

Action 1: move crypt    → 4 events
Action 2: attack ghoul  → 6 events
Action 3: use draught   → 3 events
```

Every replay of this session produces exactly these 13 events in the same order.
