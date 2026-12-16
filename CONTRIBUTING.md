# Contributing to AI RPG Engine

Thank you for your interest in contributing to AI RPG Engine.

## Development Setup

Prerequisites:
- Node.js `>=20` (CI tests Node 22 and 24)
- `npm` (monorepo managed via npm workspaces and `package-lock.json`)

Install dependencies, build all workspace packages, and run the verification suite:

```bash
npm ci
npm run lint
npm run build
npm test
npm run typecheck:tests
```

Note: Build before running `npm run typecheck:tests` because cross-package imports resolve against each workspace package's built `dist/` output.

## Additional Quality Gates

- Docs integrity check: `node docs/check-docs-integrity.mjs`
- Architecture boundary check: `npx @dogfood-lab/atlas@1.28.0 check`
- Packaging gate: `node scripts/check-packaging.mjs`

## Engineering Standards

- **Determinism first:** Simulation state, RNG streams, and replay logs must stay reproducible across runs.
- **Strict TypeScript:** Keep source and tests free of type errors (`npm run build`, `npm run typecheck:tests`) and ESLint errors (`npm run lint`).
- **Tests required:** Include unit or property-based (`fast-check`) tests covering new behavior, edge cases, and failure modes. All tests must run offline without external network calls or live LLM daemons.
- **No secrets or credentials:** Never commit secrets, wallet seeds, tokens, or unredacted sensitive data.

## Pull Request Process

1. Open an issue or discuss substantial architectural changes before implementing them.
2. Create a focused branch from `main` with clear, atomic commits.
3. Ensure `npm run lint`, `npm run build`, `npm test`, `npm run typecheck:tests`, and `node docs/check-docs-integrity.mjs` pass cleanly.
4. Submit a pull request describing the change, invariants preserved, and verification performed.

## Security Issues

Do **not** open a public issue for security vulnerabilities. Please report them privately via [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/ai-rpg-engine/security/advisories/new) or as described in [SECURITY.md](SECURITY.md).
