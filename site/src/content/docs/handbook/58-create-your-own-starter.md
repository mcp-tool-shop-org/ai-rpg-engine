---
title: "Chapter 58 — Create Your Own Starter"
description: "Step-by-step guide to building a new starter from the template"
sidebar:
  order: 58
---

The fastest path to a new **code** game: scaffold from the CLI. A world the Godot stage can walk — rooms, a gate, a wet floor, people standing on diamonds — is a World Forge project, not a starter package. Salt Road is that worked example. This chapter is the simulation module. Chapter 66 is the host.

## Quick Start

```bash
ai-rpg-engine create-starter my-game
```

This generates `packages/starter-my-game/` with:
- `buildCombatStack` as the default combat composition
- A marked **starter-owned systems** section for your custom modules
- A pressure example (`createTensionPressure`) to build from
- A smoke test that validates the scaffold boots

Then:

```bash
cd packages/starter-my-game
npm install
npx tsc --noEmit
npx vitest run
```

### Options

```bash
ai-rpg-engine create-starter my-game --out=./somewhere-else
ai-rpg-engine create-starter my-game --force  # overwrite existing
```

## Manual Template Route

If you prefer to work without the CLI, the template is published on npm as an artifact to copy from (not a runtime dependency):

```bash
npm pack @ai-rpg-engine/starter-template
tar -xzf ai-rpg-engine-starter-template-*.tgz
mv package packages/starter-mygame
rm ai-rpg-engine-starter-template-*.tgz
```

Or inside the monorepo:

```bash
cp -r templates/starter packages/starter-mygame
```

## What You Own vs What the Stack Owns

| Layer | Owner | You Touch? |
|-------|-------|-----------|
| Combat formulas (hit/damage/dodge) | `buildCombatStack` | No |
| Cognition, engagement, tactics | `buildCombatStack` | No |
| Recovery, intent, narration | `buildCombatStack` | No |
| **Stat mapping** | **You** | Config only |
| **Resource profile** | **You** | Config only |
| **Traversal + zones** | **You** | Yes |
| **Entities + content** | **You** | Yes |
| **Custom modules** | **You** | Yes |
| **Ruleset definition** | **You** | Yes |

## The Four Files You Edit

### 1. `src/ruleset.ts` — Declarative contract

Define your stats, resources, verbs, and formulas. The three combat stats must map to `attack`, `precision`, and `resolve` via `buildCombatStack`'s `statMapping`.

```typescript
stats: [
  { id: 'brawn', name: 'Brawn', min: 1, max: 20, default: 5 },    // → attack
  { id: 'reflex', name: 'Reflex', min: 1, max: 20, default: 5 },  // → precision
  { id: 'nerve', name: 'Nerve', min: 1, max: 20, default: 5 },    // → resolve
],
```

Add your starter-specific resource — this is what makes your game feel different:

```typescript
resources: [
  { id: 'hp', name: 'HP', min: 0, max: 100, default: 25 },
  { id: 'guts', name: 'Guts', min: 0, max: 50, default: 10 },  // your pressure lever
],
```

### 2. `src/content.ts` (and `src/content.json`) — Entities and world

Define your manifest, player, enemies, NPCs, zones, and `pack` / `toContentPack()`. `ZoneDefinition` uses `id`, `name`, `tags`, and `neighbors` (no `roomId`).

The template also ships `src/content.json`, the serialized JSON twin of `toContentPack()` used by `ai-rpg-engine validate`, `ai-rpg-engine simulate`, `ai-rpg-engine run <pack.json>`, and `sidecar --content`. Among the 12 built-in starters, `@ai-rpg-engine/starter-fantasy` exports `./content.json` (`src/content.json`) as the reference JSON pack while the other 11 remain TypeScript-first. `src/starter.test.ts` asserts exact parity between `src/content.json` and `toContentPack()`, so whenever you edit `src/content.ts` or `src/ruleset.ts`, update `src/content.json` to match.

For data-only JSON hosts that do not ship a bespoke `createGame()` factory, prefer `bootContentPack(pack, options)` from `@ai-rpg-engine/modules/host` (see [Chapter 57 — Composition Guide](./57-composition-guide.md)). Code-first starters continue using `applyContentPack` directly inside `src/setup.ts`.

### 3. `src/setup.ts` — Composition root

This is where the composition contract lives. Export `[...BUILTIN_INTENT_PROFILES]` from `@ai-rpg-engine/modules`, pass them to `cognition: { profiles }`, and boot the world via `applyContentPack` with `unresolvedAiProfile: 'fail'`:

```typescript
import { applyContentPack } from '@ai-rpg-engine/content-schema';
import {
  BUILTIN_INTENT_PROFILES,
  getRegisteredIntentProfiles,
} from '@ai-rpg-engine/modules';
import type { IntentProfile } from '@ai-rpg-engine/modules';
import { manifest, pack } from './content.js';

export const myIntentProfiles: IntentProfile[] = [...BUILTIN_INTENT_PROFILES];

const combat = buildCombatStack({
  statMapping: { attack: 'brawn', precision: 'reflex', resolve: 'nerve' },
  playerId: 'player',
  recovery: { safeZoneTags: ['safe'] },
  cognition: { profiles: myIntentProfiles },
});

const engine = new Engine({
  manifest,
  seed: seed ?? 42,
  ruleset: myRuleset,
  modules: [
    traversalCore,
    statusCore,
    ...combat.modules,    // ← the full combat stack
    // YOUR MODULES HERE
    createMyCustomPressure(),
  ],
});

const applied = applyContentPack(engine, pack, {
  profiles: getRegisteredIntentProfiles(engine),
  unresolvedAiProfile: 'fail',
});
if (!applied.ok) {
  const detail = applied.errors.map((e) => `${e.path}: ${e.message}`).join('\n');
  throw new Error(`applyContentPack failed:\n${detail}`);
}
```

### 4. `src/starter.test.ts` — Smoke test

At minimum, verify:
- Ruleset validates against schema
- `createGame()` boots without throwing
- Your custom resource exists on the player

## Writing a Custom Module

```typescript
import type { EngineModule, ResolvedEvent, WorldState } from '@ai-rpg-engine/core';

function createMyPressure(): EngineModule {
  return {
    id: 'my-pressure',
    version: '1.0.0',
    register(ctx) {
      ctx.events.on('combat.damage.applied', (event: ResolvedEvent, world: WorldState) => {
        const p = world.entities[world.playerId ?? 'player'];
        if (p) {
          p.resources.guts = Math.max(0, (p.resources.guts ?? 0) - 3);
        }
      });
    },
  };
}
```

## Optional: Resource Profile

If your combat costs resources (stamina for attacks, mana for abilities), configure `resourceProfile`:

```typescript
buildCombatStack({
  statMapping: { attack: 'brawn', precision: 'reflex', resolve: 'nerve' },
  playerId: 'player',
  resourceProfile: {
    packId: 'my-game',
    gains: [
      { trigger: 'attack-hit', resourceId: 'tension', amount: 2 },
    ],
    spends: [
      { action: 'attack', resourceId: 'stamina', amount: 2, effects: { damageBonus: 1 } },
    ],
    drains: [],
    aiModifiers: [],
  },
});
```

## Optional: Cognition Config

Control AI belief decay and morale:

```typescript
buildCombatStack({
  // ...
  cognition: {
    profiles: myIntentProfiles,
    decay: { baseRate: 0.03, pruneThreshold: 0.1 },
    moraleFleeThresholds: { low: 20, critical: 10 },
  },
  // cognition: false,  // ← to exclude AI cognition entirely
});
```

## Checklist

- [ ] Three stats mapped to `attack`/`precision`/`resolve`
- [ ] At least one starter-specific resource
- [ ] `buildCombatStack` with `statMapping` (no custom formulas needed)
- [ ] At least one custom module demonstrating your game's pressure
- [ ] `src/content.json` kept in sync with `toContentPack()`
- [ ] `createGame()` boots and tests pass
- [ ] `package.json` name follows `@ai-rpg-engine/starter-*` convention

## Next: Give Each Archetype Its Own Rules

Once your starter boots, [Chapter 59 — Plug-in Profiles](./59-plugin-profiles.md) shows how to let different entities in the same world resolve combat through their own stat mappings — a `might` fighter and a `will` mystic in one fight.
