---
title: "Chapter 1 — What AI RPG Engine Is"
description: "What AI RPG Engine Is"
sidebar:
  order: 1
---


AI RPG Engine is a composition simulation for RPGs.

It provides the systems needed to build interactive worlds: characters that think, environments that change, events that unfold according to rules rather than rigid scripts. The shipped no-GPU player is the terminal `run` loop. Hosts that draw pixels attach over the sidecar — the Godot 4 client is [`ai-rpg-stage`](https://github.com/mcp-tool-shop-org/ai-rpg-stage). The engine still does not emit pixels.

AI RPG Engine is designed around a simple idea:

> A believable world comes from systems interacting with each other.

Instead of writing a long chain of scripted scenes, you define rules and content:

- rooms and zones
- entities and characters
- dialogue trees
- items and abilities
- environmental conditions
- AI behaviors
- progression systems

The engine then runs those systems together.

When a player performs an action, the engine processes that action through the simulation and produces events that describe what happened.

Those events are then presented by a host: the terminal UI, or a sidecar client such as the Godot stage.

Because the engine separates simulation truth from presentation, it can support complex narrative techniques such as unreliable narration, perception differences between characters, and layered storytelling.

---

## Genre-Agnostic by Design

AI RPG Engine is genre-agnostic.

The same engine can power very different worlds because genre assumptions live in rulesets and content, not in the core runtime.

The repository includes 12 starter worlds spanning different genres:

| Starter | Genre |
|---------|-------|
| starter-fantasy | Dark fantasy |
| starter-cyberpunk | Cyberpunk |
| starter-detective | Victorian mystery |
| starter-pirate | High-seas pirate |
| starter-zombie | Zombie survival |
| starter-weird-west | Weird west |
| starter-colony | Sci-fi colony |
| starter-ronin | Feudal Japan |
| starter-vampire | Vampire horror |
| starter-gladiator | Historical gladiator |
| starter-merchant | Mercantile debt & trade |
| starter-bounty-hunter | Thief-taker pursuit |

All 12 run on the same engine without changing the core runtime. Each one demonstrates different composition patterns — stat mappings, resource profiles, engagement configurations, and ability sets.

---

## The Core Thesis

```text
simulation truth
+ modular rules
+ authored content
+ presentation layers
= reactive narrative worlds
```

That is the purpose of AI RPG Engine: a reusable foundation for building many kinds of simulation-driven terminal RPGs.
