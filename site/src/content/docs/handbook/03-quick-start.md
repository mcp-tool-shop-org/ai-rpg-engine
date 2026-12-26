---
title: "Chapter 3 — Quick Start"
description: "Quick Start"
sidebar:
  order: 3
---


This section shows how to run AI RPG Engine and explore the included example worlds.

The examples are intentionally small, but they demonstrate how the engine works.

---

## Installing Dependencies

Clone the repository and install dependencies:

```bash
npm install
```

Then build the project:

```bash
npx tsc --build
```

---

## Running a Game

To run an AI RPG Engine game, use the CLI:

```bash
node packages/cli/dist/bin.js run
```

This starts the terminal interface and prompts you to choose a starter world and create a character.

You will see a scene panel describing the current location, an event log, and a command prompt.

---

## Navigating the World

Players interact with the world through commands.

Commands can be typed directly:

```text
move crypt
inspect altar
speak pilgrim
attack ghoul
```

The interface also presents numbered options for available actions.

You can select them by typing the number associated with the action.

Both approaches are supported simultaneously.

---

## Dialogue

Talking to characters uses dialogue trees.

When a conversation begins, the engine shows dialogue options that depend on the current world state.

Your choices can:

- reveal information
- change character attitudes
- modify world state
- trigger other systems

---

## Combat

Combat uses the same action system as exploration.

An attack command produces a chain of simulation events:

- contact check
- damage calculation
- resource changes
- status effects
- defeat conditions

These events are recorded in the event log and presented to the player.

---

## Saving Your Game

The engine can serialize the entire world state.

When you type `save` during play, the CLI writes `.ai-rpg-engine/save.json` relative to the current working directory. You can inspect a summary of that save file from the CLI:

```bash
node packages/cli/dist/bin.js inspect-save
```

If `@ai-rpg-engine/cli` is installed (or via `npx @ai-rpg-engine/cli`), run `ai-rpg-engine inspect-save` instead.

This prints summary metadata and counts (`Game`, `Tick`, `Seed`, `Location`, entity/event/action counts, and `Globals`) without loading a full engine.

---

## Replay

AI RPG Engine supports deterministic replay from `.ai-rpg-engine/save.json`.

Every player action is recorded in the save's action log alongside the random seed. Use `replay --replay` to re-simulate every recorded action from the saved seed, or bare `replay` to restore the saved world state directly without re-simulating:

```bash
# Re-simulate the recorded action log from the saved seed
node packages/cli/dist/bin.js replay --replay

# Restore the saved world state directly (no re-simulation)
node packages/cli/dist/bin.js replay
```

(With an installed CLI or `npx`, replace `node packages/cli/dist/bin.js` with `ai-rpg-engine` or `npx @ai-rpg-engine/cli`.)

Replay is extremely useful for debugging and automated testing.

---

## Next Steps

The remaining chapters of this handbook explain how the engine works internally and how to build your own worlds.

You will learn how to:

- define rooms and entities
- write dialogue trees
- build progression systems
- create new modules
- design new rulesets

Once you understand these pieces, you can build entirely new RPG worlds using the AI RPG Engine.
