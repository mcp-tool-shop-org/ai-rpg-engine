---
title: "Chapter 67 — Hue and Cry"
description: "Early-modern thief-taker starter walkthrough: dual warrant/infamy standing, three-state pursuit machine, and six pursuit verbs."
sidebar:
  order: 67
---

> Part VI — Starter Walkthroughs

The twelfth starter (`@ai-rpg-engine/starter-bounty-hunter`) drops you into an early-modern city with no police force and no wage. You play a **thief-taker** paid by the head by whoever wants that head — the Bounty Office on one side of the ward and the underworld on the other. The boss, **Jonathan Quill** (who calls himself Thief-Taker General), is not a monster: he is you, four years further down the same road, running both books at once.

Like [Salt Road Ledger](./62-salt-road-ledger.md), Hue and Cry is authored backwards from engine systems: emergent opportunities, a legible three-state pursuit machine built directly on `world-tick` heat and faction alert, and a pack-local verb module (`pursuit-core.ts`) that stays byte-identical when unused.

---

## Setting, Stats & Dual Reputation

The ruleset (`bountyHunterMinimalRuleset`) maps three stats straight onto combat — a thief-taker knows how to fight, even though fighting is the loudest and most expensive way to finish a job:

| Combat Role | Stat | Default | What It Represents |
|-------------|------|---------|--------------------|
| **Attack** | `grip` | 7 | Putting hands on someone who does not want to be taken |
| **Precision** | `nose` | 7 | Reading a room, a ledger, or a lie (also wired into `createPerceptionFilter({ perceptionStat: 'nose' })`) |
| **Resolve** | `authority` | 5 | Whether the room believes you have the right to be doing this |

### Two-Sided Reputation

Rather than a single karma bar, the pack splits standing into two opposing resources (`0–100`) that decide which half of the city will open a door to you:

- **`warrant`** (starts at `40`): Legal cover from the Bounty Office. Spent to take a mark lawfully (`collar`, requires `>= 10`) or post your own price on a name (`post-bounty`, requires `>= 15`). Restored by testifying (`impeach`, `+20`). Below the collar cutoff every taking is refused — you cannot pretend an assault is a warrant.
- **`infamy`** (starts at `20`): The underworld's read of you. Rises when you work the street (`fence` `+6`, `informant` `+3`) and falls when you testify for the office (`impeach` `-8`). High infamy lowers informant prices (`informantPrice(infamy)` scales linearly from `2×` base `12` coin at `0` infamy down to `0.5×` at `100`).
- **`stamina`** (starts at `14`, max `40`): The combat cost lever. `bountyHunterCombatProfile` has an empty `gains` array; `attack` spends `4` stamina (`+2` damage), `guard` spends `2`, and taking damage drains `2`. Solving every problem with the staff leaves you too winded to make the collar.

---

## The Pursuit State Machine

`pursuit-core.ts` never invents a parallel pursuit clock. It derives one of three visible states directly from `world.globals['player_heat']` and the highest `faction_alert_*` global:

| State | Threshold | Meaning |
|-------|-----------|---------|
| `COLD` | `heat < 10` and max faction alert `< 60` | Nobody is looking; work is cheap and doors stay open |
| `SEARCHED` | `heat >= 10` (`SEARCHED_HEAT`) | Somebody raised the cry and it has not died yet |
| `HUNTED` | `heat >= 25` (`HUNTED_HEAT`) or any faction alert `>= 60` (`ALERT_HUNTED`) | Active pursuit; `25` matches `world-tick`'s own `HEAT_ESCALATION_THRESHOLD` |

Every transition reports its exact numeric trigger via `pursuit.state.changed` so the player can always read *why* the cry rose or fell.

---

## The Six Pursuit Verbs

All six verbs live in `packages/starter-bounty-hunter/src/pursuit-core.ts` and persist lazily under `world.modules['pursuit-core']`:

| Verb | Side | Requirements & Costs | Effect & Event |
|------|------|----------------------|----------------|
| `collar <mark>` | Office | Co-located wanted mark alive at `<= ceil(maxHp / 2)` HP; `10` warrant | Spends `10` warrant, records an unconvicted mark (`pursuit.mark.collared`, awards `14` XP vs `12` XP for a kill) |
| `impeach [mark]` | Office | Holding an unconvicted collared mark | Marks convicted, gains `+20` warrant, loses `-8` infamy (`pursuit.mark.convicted`, `+10` XP, triggers `scene.conviction` stinger) |
| `post-bounty <name>` | Office | Known or wanted mark (alive, not already posted); `15` warrant | Spends `15` warrant, adds name to `posted[]` (`pursuit.bounty.posted`) |
| `informant <mark>` | Street | Live mark on the streets; `informantPrice(infamy)` coin (`6–24`) | Reveals `mark.zoneId`, records in `words`, gains `+3` infamy (`pursuit.word.bought`) |
| `fence <item>` | Street | Carried item + co-located living NPC tagged `fence` (Mother Slack) | Removes item, pays flat `8` coin, gains `+6` infamy (`pursuit.goods.fenced`) |
| `lay-low` | Quiet | Pursuit state is `SEARCHED` or `HUNTED` (refused while `COLD`) | Reduces `player_heat` by `6`, restores `+6` stamina (`pursuit.state.changed`) |

---

## Wiring `wantedIds` & Starter Composition

`setup.ts` registers `createPursuitCore` with the explicit list of lawful marks that the Bounty Office will pay for:

```typescript
import { createPursuitCore } from './pursuit-core.js';

// Registers no namespace default until a pursuit verb actually writes state.
createPursuitCore({
  wantedIds: ['rookery-runner', 'bludger', 'nightman', 'jonathan-quill'],
});
```

Two additional wiring choices define the pack's feel:

- **Equipment & item chronicles:** `createEquipmentCore` and `createItemChronicleCore` wire seven authored items (`iron-darbies`, `bill-of-hue`, `constables-staff`, `scrivener-list`, `cordial-flask`, `stolen-plate`, `tyburn-ticket`). `cordial-flask` is also registered with `createInventoryCore([cordialFlaskEffect])` to restore `+8` stamina.
- **Genre table fallback:** `buildWorldStack` passes `tradeGenre: 'bounty-hunter'`, `craftingGenre: 'bounty-hunter'`, and `economyGenre: 'bounty-hunter'`. Because Hue and Cry's distinctive economy runs through warrants, informants, and `fence`, these intentionally fall back to the universal supply, stock, and recipe tables (see [Chapter 40](./40-economy-trade.md)).

---

## Factions, Districts & Map

Three factions divide seven zones across three districts:

| Faction | Members | Cohesion | Role |
|---------|---------|----------|------|
| `bounty-office` | `clerk-hesper` | `0.8` | Keeps the Board of Hue; Hesper starts allied (`player-trust: 66`) and greedy (`greed: 70`) so NPC goal opportunities offer `contract` jobs |
| `parish-watch` | `sergeant-pike`, `the-scrivener` | `0.5` | Pike (`recruitable`, `guard`) enables companion `escort` and `favor-request` opportunities |
| `thieves-company` | `mother-slack`, `bludger`, `nightman`, `jonathan-quill` | `0.9` | Runs the Flash House and the Rookery under Quill's double ledger |

| District | Controlling Faction | Zones | Mechanical Role |
|----------|---------------------|-------|-----------------|
| **The Ward** (`the-ward`) | `bounty-office` | `bounty-office`, `sessions-yard` | Lawful home base (`safe`, `home-base`); swearing-in dialogue grants `bill-of-hue` and emits `pursuit.sworn.in` |
| **The Shambles** (`the-shambles`) | `parish-watch` | `shambles`, `dead-wall` | Contested market bridge; triggers *The First Ticket* quest |
| **The Rookery** (`the-rookery`) | *none* (deliberately uncontrolled) | `rookery`, `flash-house`, `tyburn-road` | Carries the `no-recourse` stamina-draining hazard (`-2` stamina on entry), Mother Slack's fence table, and Quill's 3-phase boss confrontation on Tyburn Road |

---

## Quests & Boss Confrontation

Three staged quests anchor the loop:

1. **The First Ticket (`the-first-ticket`)** — offered on entering `shambles`; buy a word on `rookery-runner`, then collar him alive.
2. **Blood Money (`blood-money`)** — offered on entering `flash-house`; hear Mother Slack's terms, then cast your vote by either fencing goods or convicting a mark.
3. **The Thief-Taker General (`the-thief-taker-general`)** — offered on entering `tyburn-road`; face **Jonathan Quill**, whose three boss phases (`0.75`, `0.50`, `0.25` HP) strip away his respectable front from `offers-you-a-partnership` to `names-the-marks-he-sold-you` to `calls-in-the-company`.

---

## See Also

- [Salt Road Ledger](./62-salt-road-ledger.md) — sibling system-first starter with pack-local `contract-core`
- [District Life](./38-district-life.md) — uncontrolled districts, mood derivation, and fixed-point dynamics
- [Economy, Scarcity & Trade](./40-economy-trade.md) — universal fallback vs genre-authored trade tables
- [Composition Guide](./57-composition-guide.md) — how starter modules compose with `buildCombatStack` and `buildWorldStack`
