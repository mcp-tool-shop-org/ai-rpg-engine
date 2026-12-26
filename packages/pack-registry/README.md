<p align="center">
  <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ai-rpg-engine/readme.png" width="400" alt="AI RPG Engine">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@ai-rpg-engine/pack-registry"><img src="https://img.shields.io/npm/v/@ai-rpg-engine/pack-registry.svg" alt="npm"></a>
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/ai-rpg-engine/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://mcp-tool-shop-org.github.io/ai-rpg-engine/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
</p>

# @ai-rpg-engine/pack-registry

Starter pack catalog, discovery, filtering, and quality rubric for [AI RPG Engine](https://github.com/mcp-tool-shop-org/ai-rpg-engine).

## Install

```bash
npm install @ai-rpg-engine/pack-registry
```

## What It Does

The pack registry is a runtime catalog of starter packs. Register packs, browse them by genre/difficulty/tone, and validate them against a 7-dimension quality rubric. It powers pack selection UIs and ensures every starter world meets a minimum quality bar.

## Usage

### Register and Discover Packs

```typescript
import { discoverInstalledPacks, registerPack, getAllPacks, filterPacks, getPackSummaries } from '@ai-rpg-engine/pack-registry';
import { createGame, packMeta, manifest, fantasyMinimalRuleset } from '@ai-rpg-engine/starter-fantasy';

// Discover installed packs (any package that exports packMeta + createGame)
const packs = await discoverInstalledPacks({
  from: { nodeResolution: ['@ai-rpg-engine/starter-fantasy'] },
});

// Or register a pack by hand
registerPack({
  meta: packMeta,
  manifest,
  ruleset: fantasyMinimalRuleset,
  createGame,
});

// Browse all registered packs
const summaries = getPackSummaries();
// [{ id, name, tagline, description, version, genres, genreLabels, difficulty, tones }]

// Filter by genre, difficulty, or tone
const darkPacks = filterPacks({ tone: 'dark' });
const beginnerPacks = filterPacks({ difficulty: 'beginner' });
```

### Pack Metadata

Each starter pack exports a `packMeta: PackMetadata` with structured fields:

| Field | Type | Description |
|-------|------|-------------|
| id | string | Unique identifier (matches manifest.id) |
| name | string | Human-readable name |
| tagline | string | One-line marketing tagline (listing title) |
| genres | PackGenre[] | Genre tags for filtering |
| difficulty | PackDifficulty | beginner, intermediate, or advanced |
| tones | PackTone[] | Narrative tone descriptors |
| tags | string[] | Free-form tags for search |
| engineVersion | string | Engine versions the pack supports, a semver range such as `>=4.0.0 <5.0.0` |
| version | string | Pack version |
| description | string | Short description (1-3 sentences) — listing subtitle |
| narratorTone | string | Tone string for the narrator |

### Quality Rubric

Validate packs against 7 dimensions of distinctiveness (6 hard dimensions plus 1 soft audio check):

```typescript
import { validatePackRubric, getAllPacks } from '@ai-rpg-engine/pack-registry';

const result = validatePackRubric(packEntry, getAllPacks());
// result.ok === true (hardScore >= 4/6 and no structuralGap on verbs/resources)
// result.hardScore === 6
// result.score === 7
// result.checks === [{ dimension: 'distinct-verbs', passed: true, detail: '...' }, ...]
```

| Dimension | What It Checks |
|-----------|---------------|
| distinct-verbs | Pack declares at least one non-base verb unique across the catalog |
| distinct-resource-pressure | Pack defines at least one resource beyond `hp` |
| distinct-faction-topology | At least one declared district has a `controllingFaction` |
| distinct-presentation-rule | Declared `meta.tones` set is distinct across the catalog |
| distinct-audio-palette | Soft check (`soft: true`, excluded from `hardScore`) — records whether an audio profile/tag is present |
| distinct-failure-mode | Resource set differs from other packs in the catalog |
| distinct-narrative-fantasy | Genre + tone combination differs from other packs in the catalog |

Pass condition: `hardScore >= 4` across the 6 non-soft dimensions and both `ruleset.verbs` and `ruleset.resources` arrays present (`!structuralGap`). Browser hosts without Node filesystem resolution can lift JSON `ContentPack` objects directly via `@ai-rpg-engine/pack-registry/browser` (`metaFromJsonPack`, `packEntryFromJsonPack`, `registerFromJsonPack`).

### Available Types

```typescript
import type {
  PackGenre,        // 'fantasy' | 'sci-fi' | 'cyberpunk' | 'horror' | ...
  PackDifficulty,   // 'beginner' | 'intermediate' | 'advanced'
  PackTone,         // 'dark' | 'gritty' | 'heroic' | 'noir' | ...
  PackMetadata,     // Full pack metadata
  PackEntry,        // Registry entry (meta + manifest + ruleset + catalogs + createGame)
  PackSummary,      // Compact display format
  PackFilter,       // Filter criteria
  RubricResult,     // Quality rubric output
} from '@ai-rpg-engine/pack-registry';
```

## Part of AI RPG Engine

This package is part of the [AI RPG Engine](https://github.com/mcp-tool-shop-org/ai-rpg-engine) monorepo. It works standalone for pack discovery or integrates with claude-rpg for the pack selection UI.

## License

MIT

---

Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>
