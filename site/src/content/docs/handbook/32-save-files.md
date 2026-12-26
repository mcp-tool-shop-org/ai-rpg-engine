---
title: "Chapter 32 — Save Files"
description: "Save Files"
sidebar:
  order: 32
---


> Part VIII — Debugging and Tools

State serialization.

## Topics

- **Save structure** — what gets serialized
- **Compatibility** — how saves interact with engine versions
- **Inspection** — reading save files for debugging

## What Gets Saved

The engine serializes the complete `WorldState`:

- all entity states (stats, resources, inventories, statuses)
- zone states (dynamic properties, hazard activation logs)
- module state (cognition beliefs, perception logs, progression unlocks)
- event history
- random seed state
- tick counter

## Inspecting Saves

Interactive sessions save to `.ai-rpg-engine/save.json` relative to the current working directory. Use the CLI to print a summary of that save file without loading a full engine:

```bash
ai-rpg-engine inspect-save
# or from a monorepo checkout:
node packages/cli/dist/bin.js inspect-save
# or without installing:
npx @ai-rpg-engine/cli inspect-save
```

`inspect-save` prints summary metadata and counts (`Game`, `Tick`, `Seed`, `Location`, `Entities` count, `Events` count, `Actions` count, and the `Globals` JSON object) so you can quickly check where a session stopped. For full entity states, inventories, belief states, or event payloads, inspect `.ai-rpg-engine/save.json` directly.

## Compatibility

Save files are versioned. The engine checks the save version against the current engine version and warns about incompatibilities. Content changes (new zones, modified entities) may invalidate saves, but engine-level changes are designed to be backwards-compatible where possible.
