---
title: "Chapter 3 — Quick Start"
description: "Quick Start"
sidebar:
  order: 3
---

This section shows how to install the CLI, boot one of the 12 included starter worlds, and inspect or deterministically replay a saved run.

**Prerequisite:** **Node.js 20+** (Node 22 or 24 LTS recommended).

---

## Installing the CLI

Install the published CLI globally (matching the Quick Start cards on the landing page):

```bash
npm install -g @ai-rpg-engine/cli
```

Or launch directly without a global install:

```bash
npx @ai-rpg-engine/cli run
```

<details class="cw-toc-part">
<summary>From Source (monorepo contributors)</summary>

If you are developing against the monorepo itself rather than evaluating the published CLI:

```bash
git clone https://github.com/mcp-tool-shop-org/ai-rpg-engine.git
cd ai-rpg-engine
npm install
npx tsc --build
node packages/cli/dist/bin.js run
```

</details>

---

## Running a Game

Start the interactive terminal interface with:

```bash
ai-rpg-engine run
```

The CLI prompts you to pick one of the **12 starter worlds** (*The Chapel Threshold*, *Neon Lockbox*, *Gaslight Detective*, *Black Flag Requiem*, *Ashfall Dead*, *Dust Devil's Bargain*, *Signal Loss*, *Crimson Court*, *Iron Colosseum*, *Jade Veil*, *Salt Road Ledger*, or *Hue and Cry*) and create a character.

Sample session output:

```text
AI RPG Engine v4.2.0 — 12 Starter Worlds Ready (seed: 42)
▶ Selected: The Chapel Threshold (Dark Fantasy)

── Chapel Entrance · Dusk ───────────────────────────────
Cracked stone steps lead to weathered oak doors.
A hooded pilgrim watches the lantern gutter in the wind.

  [1] speak pilgrim   [2] inspect altar   [3] move nave
>
```

You see a scene panel describing the current location, an event log, and numbered action choices alongside a command prompt.

---

## Navigating the World

Players interact with the world either by typing a numbered shortcut (`1`, `2`, `3`) or by entering a command directly at the prompt:

| Command | Effect |
| :--- | :--- |
| `move crypt` | Move into an adjacent connected zone (`crypt`) |
| `inspect altar` | Examine a landmark or interactable in the current zone |
| `speak pilgrim` | Open a stateful dialogue tree with `pilgrim` |
| `attack ghoul` | Initiate combat action resolution against `ghoul` |

Both numbered selection and typed commands stay active simultaneously on every turn.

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

Type `save` during play first so the CLI writes `.ai-rpg-engine/save.json` relative to your current working directory. Once a save file exists, inspect its summary metadata from the CLI:

```bash
ai-rpg-engine inspect-save
```

*(If running without a global install, substitute `npx @ai-rpg-engine/cli inspect-save`; from a source checkout, use `node packages/cli/dist/bin.js inspect-save`.)*

This prints summary metadata and counts (`Game`, `Tick`, `Seed`, `Location`, entity/event/action counts, and `Globals`) without booting a full engine.

---

## Replay

AI RPG Engine supports deterministic replay from `.ai-rpg-engine/save.json` (run `save` during play first if no save file exists yet).

Every player action is recorded in the save's action log alongside the random seed. Use `replay --replay` to re-simulate every recorded action from the saved seed, or bare `replay` to restore the saved world state directly without re-simulating:

```bash
# Re-simulate the recorded action log from the saved seed
ai-rpg-engine replay --replay

# Restore the saved world state directly (no re-simulation)
ai-rpg-engine replay
```

*(With `npx` or a local source build, replace `ai-rpg-engine` with `npx @ai-rpg-engine/cli` or `node packages/cli/dist/bin.js`.)*

Replay is extremely useful for debugging and automated testing.

---

## Using from TypeScript or a Visual Client

<div class="cw-callout">

Embedding the engine in a TypeScript app or driving Godot 4 / a web client? Use `bootContentPack` from `@ai-rpg-engine/modules/host` (see [Chapter 57 — Composition Guide](/ai-rpg-engine/handbook/57-composition-guide/)) or connect over JSON-RPC 2.0 via `@ai-rpg-engine/sidecar` (see [Chapter 66 — Visual Clients](/ai-rpg-engine/handbook/66-visual-clients/)).

</div>

---

## Next Steps

The remaining chapters of this handbook explain how the engine works internally and how to build your own worlds:

- Define rooms and entities — [Chapter 14 — Rooms and Zones](/ai-rpg-engine/handbook/14-rooms-and-zones/) and [Chapter 15 — Entities](/ai-rpg-engine/handbook/15-entities/)
- Write branching dialogue trees — [Chapter 16 — Dialogue Trees](/ai-rpg-engine/handbook/16-dialogue-trees/)
- Build progression systems — [Chapter 11 — Progression System](/ai-rpg-engine/handbook/11-progression-system/)
- Create and test custom modules — [Chapter 18 — Writing a Module](/ai-rpg-engine/handbook/18-writing-a-module/) and [Chapter 19 — Testing Modules](/ai-rpg-engine/handbook/19-testing-modules/)
- Design custom rulesets — [Chapter 7 — Rulesets](/ai-rpg-engine/handbook/07-rulesets/)

Once you understand these pieces, you can build entirely new RPG worlds using AI RPG Engine.
