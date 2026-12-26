<p align="center">
  <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ai-rpg-engine/readme.png" width="400" alt="AI RPG Engine">
</p>

<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://mcp-tool-shop-org.github.io/ai-rpg-engine/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
</p>

# @ai-rpg-engine/starter-colony

> **Composition Example** — This starter demonstrates how to wire the engine for sci-fi colony survival. It is an example to learn from, not a template to copy. See the [Composition Guide](https://mcp-tool-shop-org.github.io/ai-rpg-engine/handbook/57-composition-guide/) to build your own game.

**Signal Loss** — Something beneath the colony is listening. And it just started talking back.

Part of the [AI RPG Engine](https://github.com/mcp-tool-shop-org/ai-rpg-engine) starter pack catalog.

## Theme

Sci-fi colony management + alien contact. Power is a shared colony resource — when it drops, systems fail in cascade. The alien presence perceives colonists as "disruptive resonance patterns."

## Quick Start

```typescript
import { createGame } from '@ai-rpg-engine/starter-colony';

const engine = createGame();
engine.submitAction('inspect');
```

## Patterns Demonstrated

| Feature | What Colony shows |
|---------|-------------------|
| **Engagement** | Chokepoint zone tags, squad-based backline/protector roles |
| **Resources** | Shared colony-wide power resource with environmental drain |
| **Environment** | Zone hazards triggering resource depletion, cascade failures |
| **Cognition** | Alien entity with non-human perception rule |

## Content

- **5 zones:** Command Module, Hydroponics Bay, Perimeter Fence, Signal Tower, Alien Cavern
- **2 NPCs:** Dr. Vasquez (scientist), Chief Okafor (security)
- **2 enemies:** Breached Drone, Resonance Entity
- **1 dialogue tree:** Dr. Vasquez briefing on alien signal and colony politics
- **1 progression tree:** Commander path (Field Engineer → Sharp Sensors → Unshakeable)
- **1 item:** Emergency Cell (restores 20 power)

## Unique Mechanics

| Verb | Description |
|------|-------------|
| `scan` | Sensor sweep using awareness |
| `allocate` | Redistribute power between colony systems |

## Stats & Resources

| Stat | Role |
|------|------|
| engineering | Fix and build systems |
| command | Leadership and crew morale |
| awareness | Sensors and perception |

| Resource | Range | Notes |
|----------|-------|-------|
| HP | 0–25 | Standard health |
| Power | 0–100 | Shared colony resource, regens 2/tick |
| Morale | 0–30 | Crew cohesion |

## What to Borrow

Environment-driven resource pressure and squad engagement roles. Study how the colony's power resource depletes from environmental events (not just combat), creating cascading system failures that force tactical resource allocation across the squad.

## License

MIT
