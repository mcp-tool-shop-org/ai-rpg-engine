# AI RPG Engine Handbook

A guide to building simulation-driven RPG worlds — from first room to experiment-driven balancing.

Current release: **v4.2.0** (one-call `bootContentPack` host, directed `ZoneState.edgeGates` & dynamic `world-spawns`, fixed-point v2 district dynamics, 18 tree-shakable `@ai-rpg-engine/modules/*` subpaths + scoped RNG & browser snapshot retention, headless `simulate`/`analyze`/`compare`, and opt-in `C2` combat timeline, telegraphs & shield/Break). See the [CHANGELOG](https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/CHANGELOG.md) for upgrade notes.

---

## Start Here

New to AI RPG Engine? Follow this path:

<div class="cw-callout">

**Fastest way to try a starter world:** [Jump to Chapter 3 — Quick Start](./03-quick-start.md) (`npm install -g @ai-rpg-engine/cli` or `npx @ai-rpg-engine/cli run`).

</div>

1. **[What AI RPG Engine Is](./01-what-ai-rpg-engine-is.md)** — overview and positioning
2. **[Engine Philosophy](./02-engine-philosophy.md)** — deterministic worlds, truth vs presentation
3. **[Quick Start](./03-quick-start.md)** — install, run, create your first content

---

## By Topic

### Building Worlds

Create rooms, entities, factions, quests, and content packs.

- [Content Files](./13-content-files.md) — how content is structured
- [Rooms and Zones](./14-rooms-and-zones.md) — spatial design
- [Entities](./15-entities.md) — NPCs, creatures, players
- [Dialogue Trees](./16-dialogue-trees.md) — branching conversations
- [Items and Status Effects](./17-items-and-status-effects.md) — equipment, consumables, buffs
- [Equipment](./30-equipment.md) — gear types, item provenance, relic growth
- [Character Profiles](./31-character-profiles.md) — progression state, injuries, reputation
- [The Chapel Threshold](./20-chapel-threshold.md) — fantasy starter walkthrough
- [Neon Lockbox](./21-neon-lockbox.md) — cyberpunk starter walkthrough

### Composing Games

Build your own game from engine pieces.

- [Composition Guide](./57-composition-guide.md) — the 5-step workflow for building a game
- [Create Your Own Starter](./58-create-your-own-starter.md) — scaffold a new game from the CLI or template
- [Plug-in Profiles](./59-plugin-profiles.md) — per-entity rule resolution: mixed-playstyle combat (shipped v2.5)
- [Build a Combat Pack](./55-combat-pack-guide.md) — deep combat authoring with buildCombatStack
- [Tuning Philosophy](./56-tuning-philosophy.md) — what to tune vs leave alone

### Combat & Abilities

Powers, statuses, resistances, AI intent, and balance tools.

- [Combat System](./47-combat-system.md) — roles, encounters, bosses, engagement, recovery
- [Abilities System](./48-abilities-system.md) — ability definitions, statuses, resistance, AI scoring, audit

### Understanding the Simulation

How the engine processes actions, events, perception, and cognition.

- [The Simulation Core](./04-simulation-core.md) — tick loop, world state, action pipeline
- [The Event System](./05-event-system.md) — structured events, subscriptions
- [AI Cognition](./08-ai-cognition.md) — beliefs, intent, morale, memory
- [Perception Layers](./09-perception-layers.md) — sensory channels, clarity, distortion
- [Narrative Authority](./12-narrative-authority.md) — truth vs presentation, unreliable narration
- [Visual Clients](./66-visual-clients.md) — sidecar hosts, felt audio, the Godot 4 dimetric client, and which lever each layer owns

### Living Systems

NPC agency, districts, companions, leverage, and strategic play.

- [NPC Agency](./37-npc-agency.md) — goals, obligations, loyalty breakpoints, consequence chains
- [District Life](./38-district-life.md) — commerce, morale, safety, mood derivation
- [Companions & Party Dynamics](./39-companions.md) — recruitment, morale, departure risk
- [Economy, Scarcity & Trade](./40-economy-trade.md) — supply categories, contextual value, faction economic agency
- [Crafting, Salvage & Item Transformation](./41-crafting-salvage.md) — materials, recipes, repair, modification, quality bonuses
- [Quest Webs & Emergent Opportunities](./42-quest-webs.md) — contracts, bounties, favors, supply runs, investigations
- [Endgames & Campaign Conclusions](./43-endgames.md) — arc detection, endgame triggers, resolution classes, finale rendering

### Balancing Worlds

Analyze replay data, tune mechanics, run experiments.

- [AI-Assisted Worldbuilding](./36-ai-worldbuilding.md) — scaffold, critique, tune, experiment workflows
- [Deterministic Replay](./33-deterministic-replay.md) — reproduce and inspect any session
- [Observability](./34-observability.md) — runtime inspection, health checks

### Using Chat Mode

The interactive design studio.

- [AI-Assisted Worldbuilding](./36-ai-worldbuilding.md) — chat shell commands, guided workflows, studio UX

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

1. [What AI RPG Engine Is](./01-what-ai-rpg-engine-is.md)
2. [Engine Philosophy](./02-engine-philosophy.md)
3. [Quick Start](./03-quick-start.md)

</details>

<details class="cw-toc-part">
<summary>Part II — Engine Architecture (Chapters 4–7)</summary>

4. [The Simulation Core](./04-simulation-core.md)
5. [The Event System](./05-event-system.md)
6. [Modules](./06-modules.md)
7. [Rulesets](./07-rulesets.md)

</details>

<details class="cw-toc-part">
<summary>Part III — Simulation Systems (Chapters 8–12)</summary>

8. [AI Cognition](./08-ai-cognition.md)
9. [Perception Layers](./09-perception-layers.md)
10. [Environment Simulation](./10-environment-simulation.md)
11. [Progression System](./11-progression-system.md)
12. [Narrative Authority](./12-narrative-authority.md)

</details>

<details class="cw-toc-part">
<summary>Part IV — Authoring Games (Chapters 13–17)</summary>

13. [Content Files](./13-content-files.md)
14. [Rooms and Zones](./14-rooms-and-zones.md)
15. [Entities](./15-entities.md)
16. [Dialogue Trees](./16-dialogue-trees.md)
17. [Items and Status Effects](./17-items-and-status-effects.md)

</details>

<details class="cw-toc-part">
<summary>Part V — Building Modules (Chapters 18–19)</summary>

18. [Writing a Module](./18-writing-a-module.md)
19. [Testing Modules](./19-testing-modules.md)

</details>

<details class="cw-toc-part">
<summary>Part VI — Starter Examples (12 Starters)</summary>

20. [The Chapel Threshold (Fantasy)](./20-chapel-threshold.md)
21. [Neon Lockbox (Cyberpunk)](./21-neon-lockbox.md)
22. [Gaslight Detective (Victorian Mystery)](./22-gaslight-detective.md)
23. [Black Flag Requiem (Pirate)](./23-black-flag-requiem.md)
24. [Ashfall Dead (Zombie Survival)](./24-ashfall-dead.md)
25. [Dust Devil's Bargain (Weird West)](./25-dust-devils-bargain.md)
26. [Signal Loss (Sci-Fi Colony)](./26-signal-loss.md)
44. [Crimson Court (Vampire Horror)](./44-crimson-court.md)
45. [Iron Colosseum (Gladiator Historical)](./45-iron-colosseum.md)
46. [Jade Veil (Feudal Mystery)](./46-jade-veil.md)
62. [Salt Road Ledger (Mercantile)](./62-salt-road-ledger.md)
67. [Hue and Cry (Bounty Hunter)](./67-hue-and-cry.md)

</details>

<details class="cw-toc-part">
<summary>Part VII — Character Systems (Chapters 27–31)</summary>

27. [Character Creation](./27-character-creation.md)
28. [Asset Registry](./28-asset-registry.md)
29. [Image Generation](./29-image-generation.md)
30. [Equipment](./30-equipment.md)
31. [Character Profiles](./31-character-profiles.md)

</details>

<details class="cw-toc-part">
<summary>Part VIII — Debugging and Tools (Chapters 32–34)</summary>

32. [Save Files](./32-save-files.md)
33. [Deterministic Replay](./33-deterministic-replay.md)
34. [Observability](./34-observability.md)

</details>

<details class="cw-toc-part">
<summary>Part IX — Live Systems (Chapters 35–43)</summary>

35. [Planned Systems](./35-planned-systems.md)
36. [AI-Assisted Worldbuilding](./36-ai-worldbuilding.md)
37. [NPC Agency](./37-npc-agency.md)
38. [District Life](./38-district-life.md)
39. [Companions & Party Dynamics](./39-companions.md)
40. [Economy, Scarcity & Trade](./40-economy-trade.md)
41. [Crafting, Salvage & Item Transformation](./41-crafting-salvage.md)
42. [Quest Webs & Emergent Opportunities](./42-quest-webs.md)
42a. [Social Leverage & Opportunities](./42a-social-leverage-opportunities.md)
43. [Endgames & Campaign Conclusions](./43-endgames.md)

</details>

<details class="cw-toc-part">
<summary>Part X — Combat Reference (Chapters 47–56)</summary>

47. [Combat System](./47-combat-system.md) — Roles, encounters, bosses, recovery, defeat fallout
48. [Abilities System](./48-abilities-system.md) — Definitions, effects, status semantics, builders
49. [Combat Tactics](./49-combat-tactics.md) — The five actions, soft counters, brace/reposition
49a. [Combat Overview](./49a-combat-overview.md) — The six pillars, actions, states, authoring map
50. [Combat States](./50-combat-states.md) — GUARDED, OFF_BALANCE, EXPOSED, FLEEING
51. [Zone Positioning](./51-zone-positioning.md) — ENGAGED, PROTECTED, BACKLINE, ISOLATED, chokepoints
52. [Defeat Flow](./52-defeat-flow.md) — Morale cascade, FLEEING, frontline collapse
53. [Precision vs Force](./53-precision-vs-force.md) — Three stat dimensions, breakthrough, guard counter
54. [Companion Interception](./54-companion-interception.md) — Scored formula, role bonuses, AI cover
55. [Build a Combat Pack](./55-combat-pack-guide.md) — Author guide for buildCombatStack and stat mapping
56. [Tuning Philosophy](./56-tuning-philosophy.md) — What to tune, what to leave alone

</details>

<details class="cw-toc-part">
<summary>Part XI — Composition (Chapters 57–59)</summary>

57. [Composition Guide](./57-composition-guide.md) — Build your own game by composing engine modules
58. [Create Your Own Starter](./58-create-your-own-starter.md) — Scaffold a new game from the CLI or template
59. [Plug-in Profiles](./59-plugin-profiles.md) — Per-entity rule resolution: a might fighter and a will mystic in one fight

See also: [Profile Roadmap](https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/docs/profile-roadmap.md) — the original "why profiles" vision doc (Plug-in Profiles shipped in v2.5 — see Chapter 59)

</details>

<details class="cw-toc-part">
<summary>Part XII — On-Ledger Play (Chapters 60–61, Optional)</summary>

60. [XRPL Ledger Adapter](./60-xrpl-ledger-adapter.md)
61. [XRPL NFT Gear](./61-xrpl-nft-gear.md)

</details>

<details class="cw-toc-part">
<summary>Part XIII — Engine Practice & Hosts (Chapters 63–66)</summary>

63. [Running the Instrument](./63-running-the-instrument.md)
64. [Lighting a Dormant Layer](./64-lighting-a-dormant-layer.md)
65. [Consequences That Leave Marks](./65-consequences-that-leave-marks.md)
66. [Visual Clients](./66-visual-clients.md) — sidecar, felt, Godot dimetric harbour, lever ownership

</details>

<details class="cw-toc-part">
<summary>Appendices (A–D)</summary>

- [A. Event Vocabulary Reference](./appendix-a-event-vocabulary.md)
- [B. Schema Reference](./appendix-b-schema-reference.md)
- [C. Module API Reference](./appendix-c-module-api.md)
- [D. CLI Reference](./appendix-d-cli-reference.md)

</details>

---

AI RPG Engine does not tell you what kind of world to build. It gives you the tools to build one that behaves.
