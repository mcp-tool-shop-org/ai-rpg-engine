<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ai-rpg-engine/readme.png" width="400" alt="AI RPG Engine">
</p>

# My Game

An [ai-rpg-engine](https://mcp-tool-shop-org.github.io/ai-rpg-engine/) content
pack, scaffolded from the starter template. The project is **standalone**: it
carries its own `tsconfig.json` and declares every dependency it needs
(including `typescript` and `vitest` as devDependencies), so it builds and
tests anywhere — no engine monorepo required.

## Getting started

From the project directory:

```bash
npm install        # pulls @ai-rpg-engine/* plus typescript + vitest
npx tsc --noEmit   # typecheck
npx vitest run     # run the pack's tests
```

## Make it yours

| File | What to edit |
|------|--------------|
| `package.json` | name and description |
| `src/content.ts` | `packMeta`, the `ContentPack` (`entities` / `zones` / `placements`), plus session catalogs (`buildCatalog`, `itemCatalog`, `districts`, `progressionTree`, `statusDefinitions`). Keep each enemy's `aiProfile` paired with a profile in `src/setup.ts`: `createGame()` throws on an unresolved profile, and `validate` / `sidecar --content` exit `1` (`SIDECAR_CONTENT_REFUSED`) when `src/content.json` names one not registered on the host unless `--unresolved-ai-profile warn` is passed. |
| `src/content.json` | JSON twin of `toContentPack()`, consumed by `ai-rpg-engine validate` and `sidecar --content`. `src/starter.test.ts` asserts exact parity between `src/content.json` and `toContentPack()`, so mirror every edit you make to `src/content.ts` or `src/ruleset.ts` here. |
| `src/ruleset.ts` | your stats, resources, verbs |
| `src/setup.ts` | wire your modules alongside `buildCombatStack`; the intent profiles list lives here |
| `src/starter.test.ts` | grows with your content — register dialogues/abilities in the integrity lists |

Two wiring rules worth knowing from day one:

- **Unresolved `aiProfile` / `entityAi` ids fail loudly.** Every profile id
  declared in `src/content.ts` (and `src/content.json`) must resolve against
  `cognition.profiles` in `src/setup.ts` (built-ins: `aggressive`, `cautious`,
  `territorial`, `calculating`, `passive`, `follower`; custom profiles require booting `sidecar <path>`
  against your built starter). `createGame()` runs with `unresolvedAiProfile: 'fail'`
  and throws on a mismatch, while `ai-rpg-engine validate` and `sidecar --content`
  exit `1` unless invoked with `--unresolved-ai-profile warn`.
- **`buildCombatStack` owns the combat stack** (cognition, tactics, resources,
  intent, recovery, narration). Your custom modules go in the marked
  starter-owned section of `src/setup.ts`.

See [Chapter 58 — Create Your Own Starter](https://mcp-tool-shop-org.github.io/ai-rpg-engine/handbook/58-create-your-own-starter/)
in the handbook for the full walkthrough.
