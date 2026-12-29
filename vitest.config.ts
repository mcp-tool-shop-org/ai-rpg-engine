import { defineConfig } from 'vitest/config';

// Vitest 4 ships `coverageConfigDefaults.exclude` as an empty array (v3 carried
// the built-in list below). This config historically spread that default to
// drop node_modules, dist output, type decls, test files, and tool config from
// the coverage denominator. We inline the v3 default set so the measured
// product surface — and therefore the ratchet floors below — stays identical
// across the v3->v4 bump instead of silently inflating with test and build
// files. The Rollup virtual-module entries from v3's list ("**/virtual:*",
// "**/__x00__*" and the NUL-byte "**/\0*") are intentionally omitted: they only
// ever matched synthetic module IDs, never on-disk source, and the NUL pattern
// matches everything under vitest 4's tinyglobby matcher (it would zero out the
// whole coverage set).
const vitestDefaultCoverageExclude = [
  'coverage/**',
  'dist/**',
  '**/node_modules/**',
  '**/[.]**',
  'packages/*/test?(s)/**',
  '**/*.d.ts',
  'cypress/**',
  'test?(s)/**',
  'test?(-*).?(c|m)[jt]s?(x)',
  '**/*{.,-}{test,spec,bench,benchmark}?(-d).?(c|m)[jt]s?(x)',
  '**/__tests__/**',
  '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
  '**/vitest.{workspace,projects}.[jt]s?(on)',
  '**/.{eslint,mocha,prettier}rc.{?(c|m)js,yml}',
];

const isCiOrCoverage =
  Boolean(process.env.CI) ||
  process.argv.some((arg) => arg === '--coverage' || arg.startsWith('--coverage='));

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'templates/*/src/**/*.test.ts',
      // Gate meta-tests: prove the repo's quality gates (docs-integrity,
      // packaging/LICENSE, coverage ratchet) actually fire when their
      // protected invariant is mutated. See scripts/gates.test.ts.
      'scripts/**/*.test.ts',
    ],
    environment: 'node',
    // Raised from Vitest's 5s/10s defaults so V8 AST-aware coverage runs on
    // Node 22 CI runners do not flake under shared-runner CPU contention.
    testTimeout: isCiOrCoverage ? 20_000 : 15_000,
    hookTimeout: isCiOrCoverage ? 30_000 : 20_000,
    coverage: {
      // Measure product code only. The site (including its minified Astro
      // build output), docs scripts, and repo gate scripts are not product
      // surface — counting them at 0% dilutes the number the ratchet guards.
      // Gate scripts are exercised as black boxes by scripts/gates.test.ts
      // (child processes — invisible to v8 coverage by design).
      //
      // An explicit `include` reproduces vitest 3's measured set: v3 walked
      // every source file of a covered extension minus the excludes, whereas
      // vitest 4 with an undefined `include` reports only files a test imported
      // — which would drop never-imported product files from the denominator
      // and move the ratchet number. Pinning the product surface
      // (packages/*/src and templates/*/src) keeps it identical to the recorded
      // baseline.
      provider: 'v8',
      include: [
        'packages/*/src/**/*.ts',
        'templates/*/src/**/*.ts',
      ],
      exclude: [
        ...vitestDefaultCoverageExclude,
        'site/**',
        'docs/**',
        'scripts/**',
      ],
      // Coverage ratchet (PG-3): floors sit just below the measured baseline so
      // `vitest run --coverage` — the CI coverage step — goes red on a
      // regression. RATCHET RULE: when coverage climbs, raise these floors to
      // just below the new number; never lower them to admit a regression.
      // Guarded by a meta-test in scripts/gates.test.ts so the ratchet cannot be
      // silently deleted.
      //
      // RE-BASELINED for vitest 4 (2026-12-05). Vitest 4 makes AST-aware V8
      // remapping the only, default coverage mode (the opt-out
      // `experimentalAstAwareRemapping` flag and the old v8-to-istanbul path are
      // both removed). The AST remapper discovers more branches/statements than
      // v3's remapper, so the SAME passing suite reports lower percentages — a
      // measurement-basis change, not a test regression (all 8518 tests still
      // pass; no assertion changed). Upstream classifies this as breaking for
      // exactly this reason. The prior v3 baseline was 2026-11-21, CI run
      // 44891915264: stmts 90.23 / branch 84.84 / funcs 90.13 / lines 90.23. The
      // numbers below are the vitest 4 measurement of the identical product
      // surface (packages/*/src + templates/*/src), floored to just under each:
      // stmts 83.27 / branch 72.33 / funcs 89.81 / lines 85.38.
      thresholds: {
        statements: 83,
        branches: 72,
        functions: 89,
        lines: 85,
      },
    },
  },
});
