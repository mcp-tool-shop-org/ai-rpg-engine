# Scorecard

> Score a repo before remediation. Fill this out first, then use SHIP_GATE.md to fix.
> This is an audit snapshot — scores reflect the gate results at the date below, not a live readout.

**Repo:** mcp-tool-shop-org/ai-rpg-engine
**Date:** 2026-12-28 (v4.3.0 — `ENGINE_CAPABILITIES` manifest, non-blocking `optionalModules` gate, `createEquipmentModuleRegistry` adapter, edge/spawn dedup, bounded `statusCore` tail scan, stat-indexed `FileAssetStore`, deduplicated PR CI & PR-gated Astro site verification. Prior snapshots: v4.2.0 2026-12-26; v3.5.0 2026-07-26; v2.6.0 dogfood swarm 2026-07-18; original audit 2026-03-06 at v1.0.0).
**Type tags:** `[npm]` `[library]`

## Pre-Remediation Assessment

| Category | Score | Notes |
|----------|-------|-------|
| A. Security | 10/10 | SECURITY.md, threat model, no secrets, no telemetry |
| B. Error Handling | 10/10 | Structured events with verb + reason fields |
| C. Operator Docs | 10/10 | README, CHANGELOG, LICENSE, handbook (69 chapters + 4 appendices) |
| D. Shipping Hygiene | 10/10 | verify script, v4.3.0, dep scanning, clean packaging |
| E. Identity (soft) | 10/10 | Logo, 7 translations, landing page, repo metadata |
| **Overall** | **50/50** | |

## Key Gaps

None — all gates pass. Shipped at full score.

## Remediation Priority

No remediation needed.

## Post-Remediation

| Category | Before | After |
|----------|--------|-------|
| A. Security | 10/10 | 10/10 |
| B. Error Handling | 10/10 | 10/10 |
| C. Operator Docs | 10/10 | 10/10 |
| D. Shipping Hygiene | 10/10 | 10/10 |
| E. Identity (soft) | 10/10 | 10/10 |
| **Overall** | 50/50 | 50/50 |
