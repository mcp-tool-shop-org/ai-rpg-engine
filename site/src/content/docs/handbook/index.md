---
title: "AI RPG Engine Handbook"
description: "Complete guide to building simulation-driven text RPGs with AI RPG Engine"
sidebar:
  order: 0
---

A guide to building simulation-driven RPG worlds — from first room to experiment-driven balancing.

Current release: **v4.2.0** (one-call `bootContentPack` host, directed `ZoneState.edgeGates` & dynamic `world-spawns`, fixed-point v2 district dynamics, 18 tree-shakable `@ai-rpg-engine/modules/*` subpaths + scoped RNG & browser snapshot retention, headless `simulate`/`analyze`/`compare`, and opt-in `C2` combat timeline, telegraphs & shield/Break). See the [CHANGELOG](https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/CHANGELOG.md) for upgrade notes.

---

## Start Here

New to AI RPG Engine? Follow this path:

<div class="cw-callout">

**Fastest way to try a starter world:** [Jump to Chapter 3 — Quick Start](/ai-rpg-engine/handbook/03-quick-start/) (`npm install -g @ai-rpg-engine/cli` or `npx @ai-rpg-engine/cli run`).

</div>

1. **[What AI RPG Engine Is](/ai-rpg-engine/handbook/01-what-ai-rpg-engine-is/)** — overview and positioning
2. **[Engine Philosophy](/ai-rpg-engine/handbook/02-engine-philosophy/)** — deterministic worlds, truth vs presentation
3. **[Quick Start](/ai-rpg-engine/handbook/03-quick-start/)** — install, run, create your first content

---

## By Topic

### Building Worlds

Create rooms, entities, factions, quests, and content packs.

- [Content Files](/ai-rpg-engine/handbook/13-content-files/) — how content is structured
- [Rooms and Zones](/ai-rpg-engine/handbook/14-rooms-and-zones/) — spatial design
- [Entities](/ai-rpg-engine/handbook/15-entities/) — NPCs, creatures, players
- [Dialogue Trees](/ai-rpg-engine/handbook/16-dialogue-trees/) — branching conversations
- [Items and Status Effects](/ai-rpg-engine/handbook/17-items-and-status-effects/) — equipment, consumables, buffs
- [Equipment](/ai-rpg-engine/handbook/30-equipment/) — gear types, item provenance, relic growth
- [Character Profiles](/ai-rpg-engine/handbook/31-character-profiles/) — progression state, injuries, reputation
- [The Chapel Threshold](/ai-rpg-engine/handbook/20-chapel-threshold/) — fantasy starter walkthrough
- [Neon Lockbox](/ai-rpg-engine/handbook/21-neon-lockbox/) — cyberpunk starter walkthrough

### Composing Games

Build your own game from engine pieces.

- [Composition Guide](/ai-rpg-engine/handbook/57-composition-guide/) — the 5-step workflow for building a game
- [Create Your Own Starter](/ai-rpg-engine/handbook/58-create-your-own-starter/) — scaffold a new game from the CLI or template
- [Plug-in Profiles](/ai-rpg-engine/handbook/59-plugin-profiles/) — per-entity rule resolution: mixed-playstyle combat (shipped v2.5)
- [Build a Combat Pack](/ai-rpg-engine/handbook/55-combat-pack-guide/) — deep combat authoring with buildCombatStack
- [Tuning Philosophy](/ai-rpg-engine/handbook/56-tuning-philosophy/) — what to tune vs leave alone

### Combat & Abilities

Powers, statuses, resistances, AI intent, and balance tools.

- [Combat System](/ai-rpg-engine/handbook/47-combat-system/) — roles, encounters, bosses, engagement, recovery
- [Abilities System](/ai-rpg-engine/handbook/48-abilities-system/) — ability definitions, statuses, resistance, AI scoring, audit

### Understanding the Simulation

How the engine processes actions, events, perception, and cognition.

- [The Simulation Core](/ai-rpg-engine/handbook/04-simulation-core/) — tick loop, world state, action pipeline
- [The Event System](/ai-rpg-engine/handbook/05-event-system/) — structured events, subscriptions
- [AI Cognition](/ai-rpg-engine/handbook/08-ai-cognition/) — beliefs, intent, morale, memory
- [Perception Layers](/ai-rpg-engine/handbook/09-perception-layers/) — sensory channels, clarity, distortion
- [Narrative Authority](/ai-rpg-engine/handbook/12-narrative-authority/) — truth vs presentation, unreliable narration
- [Visual Clients](/ai-rpg-engine/handbook/66-visual-clients/) — sidecar hosts, felt audio, the Godot 4 dimetric client, and which lever each layer owns

### Living Systems

NPC agency, districts, companions, leverage, and strategic play.

- [NPC Agency](/ai-rpg-engine/handbook/37-npc-agency/) — goals, obligations, loyalty breakpoints, consequence chains
- [District Life](/ai-rpg-engine/handbook/38-district-life/) — commerce, morale, safety, mood derivation
- [Companions & Party Dynamics](/ai-rpg-engine/handbook/39-companions/) — recruitment, morale, departure risk
- [Economy, Scarcity & Trade](/ai-rpg-engine/handbook/40-economy-trade/) — supply categories, contextual value, faction economic agency
- [Crafting, Salvage & Item Transformation](/ai-rpg-engine/handbook/41-crafting-salvage/) — materials, recipes, repair, modification, quality bonuses
- [Quest Webs & Emergent Opportunities](/ai-rpg-engine/handbook/42-quest-webs/) — contracts, bounties, favors, supply runs, investigations
- [Endgames & Campaign Conclusions](/ai-rpg-engine/handbook/43-endgames/) — arc detection, endgame triggers, resolution classes, finale rendering

### Balancing Worlds

Analyze replay data, tune mechanics, run experiments.

- [AI-Assisted Worldbuilding](/ai-rpg-engine/handbook/36-ai-worldbuilding/) — scaffold, critique, tune, experiment workflows
- [Deterministic Replay](/ai-rpg-engine/handbook/33-deterministic-replay/) — reproduce and inspect any session
- [Observability](/ai-rpg-engine/handbook/34-observability/) — runtime inspection, health checks

### Using Chat Mode

The interactive design studio.

- [AI-Assisted Worldbuilding](/ai-rpg-engine/handbook/36-ai-worldbuilding/) — chat shell commands, guided workflows, studio UX

---

## Diagrams

### Simulation Pipeline

<div class="cw-pipeline-flow" role="list" aria-label="Simulation Pipeline">
  <span class="cw-pipeline-step" role="listitem">action</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">validation</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">resolution</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">events</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">perception</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">cognition</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">faction beliefs</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">district metrics</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">economy tick</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">crafting/salvage</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">opportunities</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">arc &amp; endgame</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">NPC agency</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">companions</span>
</div>

### AI Authoring Pipeline

<div class="cw-pipeline-flow" role="list" aria-label="AI Authoring Pipeline">
  <span class="cw-pipeline-step" role="listitem">prompt</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">scaffold</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">critique</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">iterate</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">session memory</span>
</div>

### Studio Workflow

<div class="cw-pipeline-flow" role="list" aria-label="Studio Workflow">
  <span class="cw-pipeline-step" role="listitem">build</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">simulate</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">analyze</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">tune</span><span class="cw-pipeline-arrow" aria-hidden="true">→</span>
  <span class="cw-pipeline-step" role="listitem">experiment</span>
</div>

---

## Full Table of Contents

<details class="cw-toc-part" open>
<summary>Part I — Orientation (Chapters 1–3)</summary>

1. [What AI RPG Engine Is](/ai-rpg-engine/handbook/01-what-ai-rpg-engine-is/)
2. [Engine Philosophy](/ai-rpg-engine/handbook/02-engine-philosophy/)
3. [Quick Start](/ai-rpg-engine/handbook/03-quick-start/)

</details>

<details class="cw-toc-part">
<summary>Part II — Engine Architecture (Chapters 4–7)</summary>

4. [The Simulation Core](/ai-rpg-engine/handbook/04-simulation-core/)
5. [The Event System](/ai-rpg-engine/handbook/05-event-system/)
6. [Modules](/ai-rpg-engine/handbook/06-modules/)
7. [Rulesets](/ai-rpg-engine/handbook/07-rulesets/)

</details>

<details class="cw-toc-part">
<summary>Part III — Simulation Systems (Chapters 8–12)</summary>

8. [AI Cognition](/ai-rpg-engine/handbook/08-ai-cognition/)
9. [Perception Layers](/ai-rpg-engine/handbook/09-perception-layers/)
10. [Environment Simulation](/ai-rpg-engine/handbook/10-environment-simulation/)
11. [Progression System](/ai-rpg-engine/handbook/11-progression-system/)
12. [Narrative Authority](/ai-rpg-engine/handbook/12-narrative-authority/)

</details>

<details class="cw-toc-part">
<summary>Part IV — Authoring Games (Chapters 13–17)</summary>

13. [Content Files](/ai-rpg-engine/handbook/13-content-files/)
14. [Rooms and Zones](/ai-rpg-engine/handbook/14-rooms-and-zones/)
15. [Entities](/ai-rpg-engine/handbook/15-entities/)
16. [Dialogue Trees](/ai-rpg-engine/handbook/16-dialogue-trees/)
17. [Items and Status Effects](/ai-rpg-engine/handbook/17-items-and-status-effects/)

</details>

<details class="cw-toc-part">
<summary>Part V — Building Modules (Chapters 18–19)</summary>

18. [Writing a Module](/ai-rpg-engine/handbook/18-writing-a-module/)
19. [Testing Modules](/ai-rpg-engine/handbook/19-testing-modules/)

</details>

<details class="cw-toc-part">
<summary>Part VI — Starter Examples (12 Starters)</summary>

20. [The Chapel Threshold (Fantasy)](/ai-rpg-engine/handbook/20-chapel-threshold/)
21. [Neon Lockbox (Cyberpunk)](/ai-rpg-engine/handbook/21-neon-lockbox/)
22. [Gaslight Detective (Victorian Mystery)](/ai-rpg-engine/handbook/22-gaslight-detective/)
23. [Black Flag Requiem (Pirate)](/ai-rpg-engine/handbook/23-black-flag-requiem/)
24. [Ashfall Dead (Zombie Survival)](/ai-rpg-engine/handbook/24-ashfall-dead/)
25. [Dust Devil's Bargain (Weird West)](/ai-rpg-engine/handbook/25-dust-devils-bargain/)
26. [Signal Loss (Sci-Fi Colony)](/ai-rpg-engine/handbook/26-signal-loss/)
44. [Crimson Court (Vampire Horror)](/ai-rpg-engine/handbook/44-crimson-court/)
45. [Iron Colosseum (Gladiator Historical)](/ai-rpg-engine/handbook/45-iron-colosseum/)
46. [Jade Veil (Feudal Mystery)](/ai-rpg-engine/handbook/46-jade-veil/)
62. [Salt Road Ledger (Mercantile)](/ai-rpg-engine/handbook/62-salt-road-ledger/)
67. [Hue and Cry (Bounty Hunter)](/ai-rpg-engine/handbook/67-hue-and-cry/)

</details>

<details class="cw-toc-part">
<summary>Part VII — Character Systems (Chapters 27–31)</summary>

27. [Character Creation](/ai-rpg-engine/handbook/27-character-creation/)
28. [Asset Registry](/ai-rpg-engine/handbook/28-asset-registry/)
29. [Image Generation](/ai-rpg-engine/handbook/29-image-generation/)
30. [Equipment](/ai-rpg-engine/handbook/30-equipment/)
31. [Character Profiles](/ai-rpg-engine/handbook/31-character-profiles/)

</details>

<details class="cw-toc-part">
<summary>Part VIII — Debugging and Tools (Chapters 32–34)</summary>

32. [Save Files](/ai-rpg-engine/handbook/32-save-files/)
33. [Deterministic Replay](/ai-rpg-engine/handbook/33-deterministic-replay/)
34. [Observability](/ai-rpg-engine/handbook/34-observability/)

</details>

<details class="cw-toc-part">
<summary>Part IX — Live Systems (Chapters 35–43)</summary>

35. [Planned Systems](/ai-rpg-engine/handbook/35-planned-systems/)
36. [AI-Assisted Worldbuilding](/ai-rpg-engine/handbook/36-ai-worldbuilding/)
37. [NPC Agency](/ai-rpg-engine/handbook/37-npc-agency/)
38. [District Life](/ai-rpg-engine/handbook/38-district-life/)
39. [Companions & Party Dynamics](/ai-rpg-engine/handbook/39-companions/)
40. [Economy, Scarcity & Trade](/ai-rpg-engine/handbook/40-economy-trade/)
41. [Crafting, Salvage & Item Transformation](/ai-rpg-engine/handbook/41-crafting-salvage/)
42. [Quest Webs & Emergent Opportunities](/ai-rpg-engine/handbook/42-quest-webs/)
42a. [Social Leverage & Opportunities](/ai-rpg-engine/handbook/42a-social-leverage-opportunities/)
43. [Endgames & Campaign Conclusions](/ai-rpg-engine/handbook/43-endgames/)

</details>

<details class="cw-toc-part">
<summary>Part X — Combat Reference (Chapters 47–56)</summary>

47. [Combat System](/ai-rpg-engine/handbook/47-combat-system/) — Roles, encounters, bosses, recovery, defeat fallout
48. [Abilities System](/ai-rpg-engine/handbook/48-abilities-system/) — Definitions, effects, status semantics, builders
49. [Combat Tactics](/ai-rpg-engine/handbook/49-combat-tactics/) — The five actions, soft counters, brace/reposition
49a. [Combat Overview](/ai-rpg-engine/handbook/49a-combat-overview/) — The six pillars, actions, states, authoring map
50. [Combat States](/ai-rpg-engine/handbook/50-combat-states/) — GUARDED, OFF_BALANCE, EXPOSED, FLEEING
51. [Zone Positioning](/ai-rpg-engine/handbook/51-zone-positioning/) — ENGAGED, PROTECTED, BACKLINE, ISOLATED, chokepoints
52. [Defeat Flow](/ai-rpg-engine/handbook/52-defeat-flow/) — Morale cascade, FLEEING, frontline collapse
53. [Precision vs Force](/ai-rpg-engine/handbook/53-precision-vs-force/) — Three stat dimensions, breakthrough, guard counter
54. [Companion Interception](/ai-rpg-engine/handbook/54-companion-interception/) — Scored formula, role bonuses, AI cover
55. [Build a Combat Pack](/ai-rpg-engine/handbook/55-combat-pack-guide/) — Author guide for buildCombatStack and stat mapping
56. [Tuning Philosophy](/ai-rpg-engine/handbook/56-tuning-philosophy/) — What to tune, what to leave alone

</details>

<details class="cw-toc-part">
<summary>Part XI — Composition (Chapters 57–59)</summary>

57. [Composition Guide](/ai-rpg-engine/handbook/57-composition-guide/) — Build your own game by composing engine modules
58. [Create Your Own Starter](/ai-rpg-engine/handbook/58-create-your-own-starter/) — Scaffold a new game from the CLI or template
59. [Plug-in Profiles](/ai-rpg-engine/handbook/59-plugin-profiles/) — Per-entity rule resolution: a might fighter and a will mystic in one fight

See also: [Profile Roadmap](https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/docs/profile-roadmap.md) — the original "why profiles" vision doc (Plug-in Profiles shipped in v2.5 — see Chapter 59)

</details>

<details class="cw-toc-part">
<summary>Part XII — On-Ledger Play (Chapters 60–61, Optional)</summary>

60. [XRPL Ledger Adapter](/ai-rpg-engine/handbook/60-xrpl-ledger-adapter/)
61. [XRPL NFT Gear](/ai-rpg-engine/handbook/61-xrpl-nft-gear/)

</details>

<details class="cw-toc-part">
<summary>Part XIII — Engine Practice & Hosts (Chapters 63–66)</summary>

63. [Running the Instrument](/ai-rpg-engine/handbook/63-running-the-instrument/)
64. [Lighting a Dormant Layer](/ai-rpg-engine/handbook/64-lighting-a-dormant-layer/)
65. [Consequences That Leave Marks](/ai-rpg-engine/handbook/65-consequences-that-leave-marks/)
66. [Visual Clients](/ai-rpg-engine/handbook/66-visual-clients/) — sidecar, felt, Godot dimetric harbour, lever ownership

</details>

<details class="cw-toc-part">
<summary>Appendices (A–D)</summary>

- [A. Event Vocabulary Reference](/ai-rpg-engine/handbook/appendix-a-event-vocabulary/)
- [B. Schema Reference](/ai-rpg-engine/handbook/appendix-b-schema-reference/)
- [C. Module API Reference](/ai-rpg-engine/handbook/appendix-c-module-api/)
- [D. CLI Reference](/ai-rpg-engine/handbook/appendix-d-cli-reference/)

</details>

---

AI RPG Engine does not tell you what kind of world to build. It gives you the tools to build one that behaves.
