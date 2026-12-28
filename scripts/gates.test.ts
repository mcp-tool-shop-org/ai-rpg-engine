// Gate meta-tests — every quality gate this repo relies on must be shown to
// FIRE when the invariant it protects is mutated, or the gate is theater.
//
// Covers:
//   PG-2  docs-integrity DOCS-05 (version vs latest release tag)
//   PG-3  coverage ratchet declared in vitest.config.ts
//   PG-5  packaging gate (LICENSE/README + advertised main/types/bin/exports)
//   PG-6  docs-integrity I18N-01 (translated code spans stay in the source script)
//   CI    isolated-consumer / docker-smoke / release bar / job-scoped creds / pages PR compile
//
// The scripts under test run as child processes (black boxes), exactly as CI
// invokes them — so these tests exercise the real entry points, not internals.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import vitestConfig from '../vitest.config.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const docsIntegrity = join(repoRoot, 'docs', 'check-docs-integrity.mjs');
const checkPackaging = join(repoRoot, 'scripts', 'check-packaging.mjs');
const topoPublishOrder = join(repoRoot, 'scripts', 'topo-publish-order.mjs');

function runNode(args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    timeout: 110_000,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  };
}

// ---------------------------------------------------------------------------
// PG-2 — DOCS-05 must actually compare package.json to the latest release tag.
// Before the fix it asserted only semver FORMAT (any well-formed version
// passed, however stale). DOCS_INTEGRITY_LATEST_TAG injects the tag so the
// mutation needs no git surgery.
// ---------------------------------------------------------------------------
describe('PG-2: docs-integrity DOCS-05 tag-match gate', () => {
  it('FIRES when package.json version is behind the latest release tag', () => {
    const { status, output } = runNode([docsIntegrity], {
      DOCS_INTEGRITY_LATEST_TAG: 'v999.0.0',
    });
    expect(status, 'a version behind the release tag must fail the script').not.toBe(0);
    expect(output).toMatch(/FAIL - package\.json version .* is not behind the latest release tag/);
    expect(output).toContain('BEHIND the latest release tag v999.0.0');
  });

  it('passes (with a note, not a failure) when version is AHEAD — pre-release bumps do not break branch CI', () => {
    const { output } = runNode([docsIntegrity], {
      DOCS_INTEGRITY_LATEST_TAG: 'v0.0.1',
    });
    expect(output).toMatch(/ok {3}- package\.json version .* is not behind the latest release tag \(v0\.0\.1\)/);
    expect(output).toContain('ahead of v0.0.1');
    expect(output).not.toContain('BEHIND');
  });

  it('degrades gracefully when the latest tag is not a vX.Y.Z release tag', () => {
    const { output } = runNode([docsIntegrity], {
      DOCS_INTEGRITY_LATEST_TAG: 'dogfood-save-123',
    });
    expect(output).toContain('skip - latest tag "dogfood-save-123" is not vX.Y.Z');
  });

  it('real-git path: either enforces the tag match or skips with a clear shallow-checkout message', () => {
    // In a full checkout this exercises the real `git tag` discovery; in a
    // shallow CI checkout it must degrade to the documented skip — never to a
    // spurious failure or a silent pass without explanation.
    const { output } = runNode([docsIntegrity]);
    const enforced = / - package\.json version .* is not behind the latest release tag/.test(output);
    const skipped = output.includes('skip - no v* release tags visible');
    expect(enforced || skipped).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PG-3 — the coverage ratchet must stay declared and meaningful. The ratchet
// itself is enforced by `vitest run --coverage` (CI's coverage step); this
// structural guard makes sure it cannot be silently deleted or zeroed.
// ---------------------------------------------------------------------------
describe('PG-3: coverage ratchet is declared and non-vacuous', () => {
  it('vitest.config.ts declares coverage thresholds for all four metrics', () => {
    const coverage = (vitestConfig as { test?: { coverage?: { thresholds?: Record<string, unknown> } } })
      .test?.coverage;
    expect(coverage?.thresholds, 'coverage.thresholds must not be removed').toBeDefined();
    const t = coverage!.thresholds!;
    for (const metric of ['statements', 'branches', 'functions', 'lines'] as const) {
      expect(typeof t[metric], `thresholds.${metric} must be a number`).toBe('number');
      // A floor of 0/near-0 would make the ratchet vacuous. Measured baseline
      // (2026-11-21, CI run 44891915264): stmts 90.23 / branch 84.84 /
      // funcs 90.13 / lines 90.23. Floors only ratchet UP.
      expect(t[metric] as number, `thresholds.${metric} must stay a real floor`).toBeGreaterThanOrEqual(60);
    }
  });
  it('vitest.config.ts declares explicit non-default testTimeout and hookTimeout', () => {
    const testCfg = (vitestConfig as { test?: { testTimeout?: unknown; hookTimeout?: unknown } }).test;
    expect(typeof testCfg?.testTimeout, 'testTimeout must be configured explicitly').toBe('number');
    expect(typeof testCfg?.hookTimeout, 'hookTimeout must be configured explicitly').toBe('number');
    expect(testCfg!.testTimeout as number).toBeGreaterThanOrEqual(15_000);
    expect(testCfg!.hookTimeout as number).toBeGreaterThanOrEqual(20_000);
  });
});

// ---------------------------------------------------------------------------
// PG-5 — the packaging gate must FAIL a publishable package whose tarball
// lacks LICENSE (the exact G3 failure: `files` listed LICENSE, no file on
// disk, npm silently dropped it, artifact published license-less).
// ---------------------------------------------------------------------------
describe('PG-5: packaging gate (LICENSE/README in publish tarball)', () => {
  let fixtureDir: string;

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'gate-fixture-'));
    writeFileSync(
      join(fixtureDir, 'package.json'),
      JSON.stringify(
        {
          name: 'gate-fixture-pkg',
          version: '0.0.0',
          // G3 shape: LICENSE listed in files but absent on disk — npm drops
          // it silently instead of erroring.
          files: ['index.js', 'LICENSE'],
          license: 'MIT',
        },
        null,
        2,
      ),
    );
    writeFileSync(join(fixtureDir, 'index.js'), 'export {};\n');
    writeFileSync(join(fixtureDir, 'README.md'), '# gate fixture\n');
  });

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('FIRES on a package whose tarball is missing LICENSE (G3 reproduction)', () => {
    const { status, output } = runNode([checkPackaging, `--dir=${fixtureDir}`]);
    expect(status, 'missing LICENSE must fail the gate').not.toBe(0);
    expect(output).toContain('gate-fixture-pkg');
    expect(output).toContain('LICENSE');
    // The hint must teach the failure mode, not just report it.
    expect(output).toContain('npm silently drops');
  }, 120_000);

  it('passes once LICENSE exists on disk', () => {
    writeFileSync(join(fixtureDir, 'LICENSE'), 'MIT\n');
    const { status, output } = runNode([checkPackaging, `--dir=${fixtureDir}`]);
    expect(output).toContain('ok    gate-fixture-pkg');
    expect(status).toBe(0);
  }, 120_000);
});

// PG-5 advertised entry points: files[] listing dist/index.js is not proof
// the tarball contains it. npm drops the missing path; LICENSE+README still
// pack and the old gate printed ok. A publishable package whose `main`
// points at a dist that was never built must FAIL.
describe('PG-5: packaging gate advertised entry points (main in tarball)', () => {
  it('FIRES when files lists dist/index.js, main points at it, and dist is missing', () => {
    const emptyDistDir = mkdtempSync(join(tmpdir(), 'gate-empty-dist-'));
    try {
      writeFileSync(
        join(emptyDistDir, 'package.json'),
        JSON.stringify(
          {
            name: 'gate-fixture-empty-dist',
            version: '0.0.0',
            main: './dist/index.js',
            files: ['dist/index.js', 'LICENSE', 'README.md'],
            license: 'MIT',
          },
          null,
          2,
        ),
      );
      writeFileSync(join(emptyDistDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(emptyDistDir, 'README.md'), '# empty dist fixture\n');
      const { status, output } = runNode([checkPackaging, `--dir=${emptyDistDir}`]);
      expect(status, 'missing advertised main must fail the gate').not.toBe(0);
      expect(output).toContain('gate-fixture-empty-dist');
      expect(output).toMatch(/dist\/index\.js/);
    } finally {
      rmSync(emptyDistDir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// PG-6 — I18N-01 must FAIL a translated README whose inline code spans were
// transliterated out of the source script. The real failure: README.hi.md
// shipped `रन <पथ>` for `run <path>`, `--चेकपॉइंट` for `--checkpoint`, and
// `@ai-rpg-इंजन/कोर` for `@ai-rpg-engine/core` — a CLI command, a flag, and an
// npm package name that do not work when copied out of the docs.
//
// DOCS_INTEGRITY_I18N_ROOT points the scan at a fixture tree, so the mutation
// needs no edit to a tracked README.
// ---------------------------------------------------------------------------
describe('PG-6: docs-integrity I18N-01 code-span script gate', () => {
  let i18nDir: string;

  beforeAll(() => {
    i18nDir = mkdtempSync(join(tmpdir(), 'gate-i18n-'));
    writeFileSync(join(i18nDir, 'README.md'), 'Run `run <path>` with `@ai-rpg-engine/core`.\n');
    // Clean translation: prose translated, identifiers left in Latin.
    writeFileSync(join(i18nDir, 'README.es.md'), 'Ejecuta `run <path>` con `@ai-rpg-engine/core`.\n');
  });

  afterAll(() => {
    rmSync(i18nDir, { recursive: true, force: true });
  });

  it('passes when translated code spans keep the source script', () => {
    const { status, output } = runNode([docsIntegrity], { DOCS_INTEGRITY_I18N_ROOT: i18nDir });
    expect(output).toMatch(/ok {3}- no translated README transliterates a code identifier/);
    expect(status).toBe(0);
  }, 120_000);

  it('FIRES when a translated code span is transliterated (README.hi.md reproduction)', () => {
    writeFileSync(
      join(i18nDir, 'README.hi.md'),
      'शुरू करने के लिए `रन <पथ>` चलाएँ, `@ai-rpg-इंजन/कोर` के साथ।\n',
    );
    const { status, output } = runNode([docsIntegrity], { DOCS_INTEGRITY_I18N_ROOT: i18nDir });
    expect(status, 'a transliterated identifier must fail the script').not.toBe(0);
    expect(output).toMatch(/FAIL - no translated README transliterates a code identifier/);
    // The report must name the file, the offending span, and the script — a
    // bare count would not tell a maintainer what to fix.
    expect(output).toContain('README.hi.md');
    expect(output).toContain('`रन <पथ>`');
    expect(output).toContain('Devanagari');
  }, 120_000);

  it('does not flag a non-Latin code span the SOURCE already uses', () => {
    // The invariant is "stay in the source script", not "Latin only": a source
    // that puts Devanagari in a code span (a string literal, a locale sample)
    // permits it downstream instead of failing a legitimate doc.
    const okDir = mkdtempSync(join(tmpdir(), 'gate-i18n-ok-'));
    try {
      writeFileSync(join(okDir, 'README.md'), 'Locale sample: `नमस्ते` and `run`.\n');
      writeFileSync(join(okDir, 'README.hi.md'), 'लोकेल नमूना: `नमस्ते` और `run`।\n');
      const { status, output } = runNode([docsIntegrity], { DOCS_INTEGRITY_I18N_ROOT: okDir });
      expect(output).toMatch(/ok {3}- no translated README transliterates a code identifier/);
      expect(status).toBe(0);
    } finally {
      rmSync(okDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('ignores non-Latin backtick template literals inside fenced code blocks (F-384b9ab3)', () => {
    const fencedDir = mkdtempSync(join(tmpdir(), 'gate-i18n-fenced-'));
    try {
      writeFileSync(join(fencedDir, 'README.md'), 'Run `run <path>`.\n');
      writeFileSync(
        join(fencedDir, 'README.hi.md'),
        [
          'चलाएँ `run <path>`।',
          '',
          '```js',
          'const msg = `नमस्ते ${name}`;',
          '```',
          '',
          '~~~js',
          'const other = `रन <पथ>`;',
          '~~~',
          '',
        ].join('\n'),
      );
      const { status, output } = runNode([docsIntegrity], { DOCS_INTEGRITY_I18N_ROOT: fencedDir });
      expect(output).toMatch(/ok {3}- no translated README transliterates a code identifier/);
      expect(status).toBe(0);
    } finally {
      rmSync(fencedDir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Workflow wiring — ship gates that exist as scripts must actually run in CI
// and on the credentialed publish path. A missing step is the same class of
// theater as a gate that never fires: the script is local-only ritual.
// ---------------------------------------------------------------------------
describe('workflow wiring: ship gates run in CI and release', () => {
  const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const docsIntegrityYml = readFileSync(join(repoRoot, '.github/workflows/docs-integrity.yml'), 'utf8');
  const release = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const pages = readFileSync(join(repoRoot, '.github/workflows/pages.yml'), 'utf8');

  it('ci.yml and docs-integrity.yml gate push to main and unify concurrency keys across PR and main', () => {
    for (const [label, wf] of [
      ['ci.yml', ci],
      ['docs-integrity.yml', docsIntegrityYml],
    ] as const) {
      expect(wf, `${label} must restrict push to main`).toMatch(/on:\s*\r?\n\s+push:\s*\r?\n\s+branches:\s*\[main\]/);
      expect(wf, `${label} must unify concurrency group`).toContain(
        'group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      );
      expect(wf, `${label} must protect main runs from self-cancellation`).toContain(
        "cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
      );
    }
    // ci.yml pull_request stays unfiltered so docs-only PRs still report required checks.
    expect(ci).toMatch(/^\s{2}pull_request:\s*$/m);
  });

  it('ci.yml path filters include Dockerfile and tsconfig.tests.json', () => {
    expect(ci).toContain("'Dockerfile'");
    expect(ci).toContain("'tsconfig.tests.json'");
  });

  it('ci.yml node-22 leg runs the isolated-consumer proof', () => {
    expect(ci).toContain('node scripts/verify-isolated-consumer.mjs');
    expect(ci).toMatch(
      /Isolated-consumer proof[\s\S]{0,200}if: matrix\.node-version == 22/,
    );
  });

  it('ci.yml godot-digest disables checkout credentials, checks --import SCRIPT ERROR, and asserts exact vector count', () => {
    const godot = ci.slice(ci.indexOf('godot-digest:'), ci.indexOf('docker-smoke:'));
    expect(godot).toContain('persist-credentials: false');
    expect(godot).toContain('/tmp/godot-import.log');
    expect(godot).toMatch(/grep -Eq 'SCRIPT ERROR' \/tmp\/godot-import\.log/);
    expect(godot).toContain('EXPECTED_COUNT=$((VECTOR_LINES + 5))');
    expect(godot).toContain('grep -Fxq "DIGEST_VECTORS_OK count=${EXPECTED_COUNT}" /tmp/godot-digest.log');
  });

  it('ci.yml docker-smoke job loads the image and docker-runs --help (no push)', () => {
    expect(ci).toMatch(/docker-smoke:/);
    expect(ci).toContain('docker/setup-buildx-action@');
    expect(ci).toMatch(/load:\s*true/);
    expect(ci).toMatch(/push:\s*false/);
    expect(ci).toContain('docker run --rm ai-rpg-engine:ci-smoke --help');
    expect(ci).toContain('GIT_SHA=${{ github.sha }}');
  });

  it('ci.yml docker-smoke SHA-pins trivy HIGH,CRITICAL on the loaded image', () => {
    const smoke = ci.slice(ci.indexOf('docker-smoke:'));
    expect(smoke).toMatch(/aquasecurity\/trivy-action@[0-9a-f]{40}/);
    expect(smoke).toContain('image-ref: ai-rpg-engine:ci-smoke');
    expect(smoke).toMatch(/severity:\s*HIGH,CRITICAL/);
    expect(smoke).toMatch(/vuln-type:\s*os,library/);
    expect(smoke).toMatch(/exit-code:\s*'1'/);
    const helpAt = smoke.indexOf('docker run --rm ai-rpg-engine:ci-smoke --help');
    const trivyAt = smoke.indexOf('aquasecurity/trivy-action@');
    expect(helpAt).toBeGreaterThan(-1);
    expect(trivyAt).toBeGreaterThan(helpAt);
  });

  it('release.yml npm job runs the node-22-class gates before any publish', () => {
    const npmJob = release.slice(
      release.indexOf('name: Publish npm packages'),
      release.indexOf('name: Build & push CLI image'),
    );
    expect(npmJob).toContain('npm run lint');
    expect(npmJob).toContain('npm run typecheck:tests');
    expect(npmJob).toContain('node scripts/verify-mixed-game-viability.mjs');
    expect(npmJob).toContain('node scripts/check-packaging.mjs');
    expect(npmJob).toContain('node scripts/verify-isolated-consumer.mjs');
    const consumerAt = npmJob.indexOf('node scripts/verify-isolated-consumer.mjs');
    const publishAt = npmJob.indexOf('npm publish -w');
    expect(consumerAt).toBeGreaterThan(-1);
    expect(publishAt).toBeGreaterThan(consumerAt);
  });

  it('release.yml pins npm to an exact 11.x version, not @latest', () => {
    expect(release).not.toMatch(/npm install -g npm@latest/);
    expect(release).toMatch(/npm install -g npm@11\.\d+\.\d+ --ignore-scripts/);
  });

  it('release.yml docker needs npm, smokes before attested push, and does not share npm OIDC', () => {
    const dockerJob = release.slice(release.indexOf('name: Build & push CLI image'));
    expect(dockerJob).toMatch(/needs:\s*\[npm\]/);
    expect(dockerJob).toContain('docker run --rm ai-rpg-engine:ci-smoke --help');
    expect(dockerJob).toMatch(/load:\s*true/);
    expect(dockerJob).toMatch(/push:\s*false/);
    expect(dockerJob).toMatch(/push:\s*true/);
    expect(dockerJob).toMatch(/sbom:\s*true/);
    expect(dockerJob).toMatch(/provenance:\s*mode=max/);
    const smokeAt = dockerJob.indexOf('Smoke — CLI --help');
    const sbomAt = dockerJob.indexOf('sbom:');
    expect(smokeAt).toBeGreaterThan(-1);
    expect(sbomAt).toBeGreaterThan(smokeAt);
    expect(dockerJob).not.toMatch(/id-token:\s*write/);
    expect(dockerJob).toMatch(/packages:\s*write/);
  });

  it('release.yml live push is multi-arch with SHA-pinned qemu and no load', () => {
    const dockerJob = release.slice(release.indexOf('name: Build & push CLI image'));
    expect(dockerJob).toMatch(/docker\/setup-qemu-action@[0-9a-f]{40}/);
    expect(dockerJob).toContain('linux/amd64,linux/arm64');
    expect(dockerJob).toMatch(/load:\s*false/);
    expect(dockerJob).toContain("github.event_name == 'release' && github.event.release.prerelease == false");
  });

  it('release.yml scans ci-smoke with SHA-pinned trivy after smoke and before push', () => {
    const dockerJob = release.slice(release.indexOf('name: Build & push CLI image'));
    expect(dockerJob).toMatch(/aquasecurity\/trivy-action@[0-9a-f]{40}/);
    expect(dockerJob).toMatch(/severity:\s*HIGH,CRITICAL/);
    expect(dockerJob).toMatch(/vuln-type:\s*os,library/);
    expect(dockerJob).toMatch(/exit-code:\s*'1'/);
    const smokeAt = dockerJob.indexOf('Smoke — CLI --help');
    const trivyAt = dockerJob.indexOf('aquasecurity/trivy-action@');
    const sbomAt = dockerJob.indexOf('sbom:');
    expect(trivyAt).toBeGreaterThan(smokeAt);
    expect(sbomAt).toBeGreaterThan(trivyAt);
  });

  it('release.yml live path round-trips npm registry and GHCR after publish/push', () => {
    const npmJob = release.slice(
      release.indexOf('name: Publish npm packages'),
      release.indexOf('name: Build & push CLI image'),
    );
    expect(npmJob).toContain('npm install -g --prefix');
    expect(npmJob).toContain('@ai-rpg-engine/cli@');
    expect(npmJob).toContain('ai-rpg-engine --help');
    const consumerAt = npmJob.indexOf('node scripts/verify-isolated-consumer.mjs');
    const publishAt = npmJob.indexOf('npm publish -w');
    const installAt = npmJob.indexOf('npm install -g --prefix');
    expect(consumerAt).toBeGreaterThan(-1);
    expect(publishAt).toBeGreaterThan(consumerAt);
    expect(installAt).toBeGreaterThan(publishAt);

    const roundTripStep = npmJob.slice(npmJob.indexOf('- name: Registry round-trip'));
    expect(roundTripStep).toMatch(/^\s*timeout-minutes:\s*10\b/m);
    expect(roundTripStep).toContain('RELEASE_PRERELEASE: ${{ github.event.release.prerelease }}');
    expect(roundTripStep).toContain('delays=(5 10 20 30 45 45)');
    expect(roundTripStep).toContain('max_attempts=$(( ${#delays[@]} + 1 ))');

    const loopMatch = roundTripStep.match(/([ \t]*)while true; do([\s\S]+?)\r?\n\1done\b/);
    expect(loopMatch, 'Registry round-trip step must wrap npm install and version check in a while true; do ... done retry loop').toBeTruthy();
    const retryLoop = loopMatch![2];
    expect(retryLoop).toContain('npm install -g --prefix "$prefix" --registry=https://registry.npmjs.org "@ai-rpg-engine/cli@$ver"');
    expect(retryLoop).toContain('E404|ETARGET');
    expect(retryLoop).not.toMatch(/echo\s+"\$install_out"\s*\|/);
    expect(retryLoop).toMatch(/if ! grep -Eq [^\r\n]+<<<"\$install_out"; then[\s\S]{0,260}exit 1\s+fi/);
    expect(retryLoop).toContain('node - "$prefix" "$ver" <<\'EOF\'');
    expect(retryLoop).not.toContain('createRequire');
    expect(retryLoop).not.toContain('req.resolve');
    expect(retryLoop).toContain('isPrerelease');
    expect(retryLoop).toContain("process.env.RELEASE_PRERELEASE === 'true'");
    expect(retryLoop).toMatch(/if \[ "\$check_ec" -eq 0 \]; then[\s\S]{0,40}break/);
    expect(retryLoop).toMatch(/if \[ "\$check_ec" -ne 2 \]; then[\s\S]{0,180}exit 1/);
    expect(retryLoop).toMatch(/if \[ "\$attempt" -ge "\$max_attempts" \]; then[\s\S]{0,180}exit 1/);
    expect(retryLoop).toContain('sleep "$delay"');

    const afterLoop = roundTripStep.slice(roundTripStep.indexOf(loopMatch![0]) + loopMatch![0].length);
    expect(afterLoop).toContain('ai-rpg-engine --help');

    const dockerJob = release.slice(release.indexOf('name: Build & push CLI image'));
    expect(dockerJob).toContain('docker pull');
    expect(dockerJob).toContain('docker rmi');
    expect(dockerJob).toContain('docker run --rm');
  });

  it('Dockerfile pins node:24-bookworm-slim by digest and writes OCI source/revision/created labels', () => {
    const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/FROM node:24-bookworm-slim@sha256:[a-f0-9]{64} AS build/);
    expect(dockerfile).toMatch(/FROM node:24-bookworm-slim@sha256:[a-f0-9]{64} AS runtime/);
    expect(dockerfile).toContain('ARG GIT_SHA');
    expect(dockerfile).toContain('ARG VCS_REF');
    expect(dockerfile).toContain('ARG SOURCE_DATE_EPOCH');
    expect(dockerfile).toContain(
      'org.opencontainers.image.source="https://github.com/mcp-tool-shop-org/ai-rpg-engine"',
    );
    expect(dockerfile).toContain('org.opencontainers.image.revision');
    expect(dockerfile).toContain('org.opencontainers.image.created');
    expect(dockerfile).not.toMatch(/FROM node:24-bookworm-slim(?!@sha256:)/);
  });

  it('release.yml keeps id-token write on the npm job only', () => {
    const header = release.slice(0, release.indexOf('jobs:'));
    expect(header).not.toMatch(/id-token:\s*write/);
    expect(header).not.toMatch(/packages:\s*write/);
    const npmJob = release.slice(
      release.indexOf('name: Publish npm packages'),
      release.indexOf('name: Build & push CLI image'),
    );
    expect(npmJob).toMatch(/id-token:\s*write/);
    expect(npmJob).not.toMatch(/packages:\s*write/);
  });

  it('pages.yml compiles and verifies the Astro handbook on pull_request; deploy stays main-only', () => {
    expect(pages).toMatch(/pull_request:\s*\r?\n\s*paths:/);
    expect(pages).toContain("'site/**'");
    expect(pages).toContain('npm ci --ignore-scripts');
    expect(pages).toContain('npm audit --omit=dev --audit-level=high');
    expect(pages).toContain('npm run check');
    expect(pages).toContain('npm run build');
    expect(pages).toContain('node scripts/verify-site.mjs');
    expect(pages).toContain(
      'group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
    );
    expect(pages).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}");
    expect(pages).toMatch(/if:\s*github\.ref == 'refs\/heads\/main' && github\.event_name != 'pull_request'/);
  });

  it('scorecard.yml guards both upload steps on results.sarif presence and sets overwrite: true (F-1598eeee)', () => {
    const scorecard = readFileSync(join(repoRoot, '.github/workflows/scorecard.yml'), 'utf8');
    const guards = scorecard.match(/if:\s*\$\{\{\s*always\(\)\s*&&\s*hashFiles\('results\.sarif'\)\s*!=\s*''\s*\}\}/g) ?? [];
    expect(guards).toHaveLength(2);
    expect(scorecard).toContain('overwrite: true');
  });

  it('release.yml restricts {{major}}.{{minor}} to non-prerelease releases and traps temp prefix cleanup (F-5aa4b3cf)', () => {
    expect(release).toContain(
      "type=semver,pattern={{major}}.{{minor}},enable=${{ github.event_name == 'release' && github.event.release.prerelease == false }}",
    );
    expect(release).toContain('trap \'rm -rf "${prefix:-}"\' EXIT');
    expect(release).not.toContain('2026-09-16');
  });
});

describe('release.yml registry version check against real package exports', () => {
  function extractReleaseVersionCheck(): string {
    const releaseYml = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const match = releaseYml.match(/node - "\$prefix" "\$ver" <<'EOF'[^\r\n]*\r?\n([\s\S]*?)\r?\n([ \t]*)EOF/);
    expect(match, 'release.yml must contain node - "$prefix" "$ver" <<\'EOF\' script').toBeTruthy();
    const indent = match![2];
    const indentRe = indent ? new RegExp(`^${indent}`, 'gm') : null;
    return indentRe ? match![1].replace(indentRe, '') : match![1];
  }

  function realExports(pkgDir: string): Record<string, unknown> {
    const raw = JSON.parse(readFileSync(join(repoRoot, 'packages', pkgDir, 'package.json'), 'utf8')) as {
      exports?: Record<string, unknown>;
    };
    expect(raw.exports).toBeDefined();
    // Assert `./package.json` is not required in exports (allowing subpath exports without breaking the check).
    expect(raw.exports).not.toHaveProperty('./package.json');
    return raw.exports!;
  }

  function writePkg(dir: string, manifest: Record<string, unknown>, writePackageJson = true): void {
    mkdirSync(dir, { recursive: true });
    if (writePackageJson) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
    }
  }

  function buildRealExportsTree(opts: {
    cliVersion?: string;
    coreVersion?: string;
    sidecarVersion?: string;
    presentationVersion?: string;
    nestedCoreVersion?: string;
    omitCorePkgJson?: boolean;
    omitPresentationPkg?: boolean;
    omitCliPkgJson?: boolean;
  } = {}): string {
    const prefix = mkdtempSync(join(tmpdir(), 'release-exports-fixture-'));
    const nmRoot = join(prefix, 'lib', 'node_modules');
    const cliDir = join(nmRoot, '@ai-rpg-engine', 'cli');
    const coreDir = join(nmRoot, '@ai-rpg-engine', 'core');
    const sidecarDir = join(cliDir, 'node_modules', '@ai-rpg-engine', 'sidecar');
    const presDir = join(sidecarDir, 'node_modules', '@ai-rpg-engine', 'presentation');

    writePkg(
      cliDir,
      {
        name: '@ai-rpg-engine/cli',
        version: opts.cliVersion ?? '3.12.2',
        type: 'module',
        exports: realExports('cli'),
        dependencies: {
          '@ai-rpg-engine/core': '*',
          '@ai-rpg-engine/sidecar': '*',
        },
      },
      !opts.omitCliPkgJson,
    );
    writePkg(
      coreDir,
      {
        name: '@ai-rpg-engine/core',
        version: opts.coreVersion ?? '3.12.2',
        type: 'module',
        exports: realExports('core'),
      },
      !opts.omitCorePkgJson,
    );
    writePkg(sidecarDir, {
      name: '@ai-rpg-engine/sidecar',
      version: opts.sidecarVersion ?? '3.12.2',
      type: 'module',
      exports: realExports('sidecar'),
      dependencies: {
        '@ai-rpg-engine/presentation': '*',
      },
    });
    if (!opts.omitPresentationPkg) {
      writePkg(presDir, {
        name: '@ai-rpg-engine/presentation',
        version: opts.presentationVersion ?? '3.12.2',
        type: 'module',
        exports: realExports('presentation'),
      });
    }
    if (opts.nestedCoreVersion !== undefined) {
      writePkg(join(cliDir, 'node_modules', '@ai-rpg-engine', 'core'), {
        name: '@ai-rpg-engine/core',
        version: opts.nestedCoreVersion,
        type: 'module',
        exports: realExports('core'),
      });
    }
    return prefix;
  }

  function runExtractedCheck(
    prefix: string,
    ver: string,
    extraEnv: Record<string, string | undefined> = {},
  ) {
    const script = extractReleaseVersionCheck();
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.RELEASE_PRERELEASE;
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
    const res = spawnSync(process.execPath, ['-', prefix, ver], {
      input: script,
      encoding: 'utf8',
      env: childEnv,
      timeout: 30_000,
    });
    return {
      status: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      combined: `${res.stdout ?? ''}\n${res.stderr ?? ''}`,
    };
  }

  it('passes when CLI and nested/transitive @ai-rpg-engine/* packages with real exports match $ver', () => {
    const prefix = buildRealExportsTree();
    try {
      const res = runExtractedCheck(prefix, '3.12.2');
      expect(res.status, res.combined).toBe(0);
      expect(res.stdout).toContain('verified 4 @ai-rpg-engine/* packages at 3.12.2');
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });

  it('returns retryable mismatch (exit 2) naming any stale nested or transitive sibling without a raw stack', () => {
    const presStale = buildRealExportsTree({ presentationVersion: '3.12.1' });
    try {
      const res = runExtractedCheck(presStale, '3.12.2');
      expect(res.status, res.combined).toBe(2);
      expect(res.stderr).toContain('@ai-rpg-engine/presentation@3.12.1');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(presStale, { recursive: true, force: true });
    }

    const nestedShadowStale = buildRealExportsTree({ nestedCoreVersion: '3.12.1' });
    try {
      const res = runExtractedCheck(nestedShadowStale, '3.12.2');
      expect(res.status, res.combined).toBe(2);
      expect(res.stderr).toContain('@ai-rpg-engine/core@3.12.1');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(nestedShadowStale, { recursive: true, force: true });
    }
  });

  it('fails immediately (exit 1) when a package is missing its package.json, with no raw stack', () => {
    const missingCorePkg = buildRealExportsTree({ omitCorePkgJson: true });
    try {
      const res = runExtractedCheck(missingCorePkg, '3.12.2');
      expect(res.status, res.combined).toBe(1);
      expect(res.stderr).toContain('@ai-rpg-engine/core');
      expect(res.stderr).toContain('package.json');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(missingCorePkg, { recursive: true, force: true });
    }

    const missingTransitive = buildRealExportsTree({ omitPresentationPkg: true });
    try {
      const res = runExtractedCheck(missingTransitive, '3.12.2');
      expect(res.status, res.combined).toBe(1);
      expect(res.stderr).toContain('@ai-rpg-engine/presentation');
      expect(res.stderr).toContain('package.json');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(missingTransitive, { recursive: true, force: true });
    }

    const missingCli = buildRealExportsTree({ omitCliPkgJson: true });
    try {
      const res = runExtractedCheck(missingCli, '3.12.2');
      expect(res.status, res.combined).toBe(1);
      expect(res.stderr).toContain('@ai-rpg-engine/cli');
      expect(res.stderr).toContain('package.json');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(missingCli, { recursive: true, force: true });
    }
  });

  it('for prerelease $ver (--tag next), skips sibling checks when CLI matches and still refuses stale CLI', () => {
    const nextOk = buildRealExportsTree({ cliVersion: '3.13.0-next.1', coreVersion: '3.12.2', sidecarVersion: '3.12.2', presentationVersion: '3.12.2' });
    try {
      const res = runExtractedCheck(nextOk, '3.13.0-next.1');
      expect(res.status, res.combined).toBe(0);
      expect(res.stdout).toContain('@ai-rpg-engine/cli@3.13.0-next.1');
      expect(res.stdout).toMatch(/prerelease/i);
    } finally {
      rmSync(nextOk, { recursive: true, force: true });
    }

    const nextStaleCli = buildRealExportsTree({ cliVersion: '3.12.2' });
    try {
      const res = runExtractedCheck(nextStaleCli, '3.13.0-next.1');
      expect(res.status, res.combined).toBe(2);
      expect(res.stderr).toContain('@ai-rpg-engine/cli@3.12.2');
    } finally {
      rmSync(nextStaleCli, { recursive: true, force: true });
    }
  });

  it('passes when RELEASE_PRERELEASE=true on a plain version with older siblings, and still exits 2 when CLI itself is stale', () => {
    const flaggedPlainOk = buildRealExportsTree({
      cliVersion: '3.13.0',
      coreVersion: '3.12.2',
      sidecarVersion: '3.12.2',
      presentationVersion: '3.12.2',
    });
    try {
      const res = runExtractedCheck(flaggedPlainOk, '3.13.0', { RELEASE_PRERELEASE: 'true' });
      expect(res.status, res.combined).toBe(0);
      expect(res.stdout).toContain('@ai-rpg-engine/cli@3.13.0');
      expect(res.stdout).toMatch(/prerelease/i);
    } finally {
      rmSync(flaggedPlainOk, { recursive: true, force: true });
    }

    const flaggedPlainStaleCli = buildRealExportsTree({
      cliVersion: '3.12.2',
      coreVersion: '3.12.2',
      sidecarVersion: '3.12.2',
      presentationVersion: '3.12.2',
    });
    try {
      const res = runExtractedCheck(flaggedPlainStaleCli, '3.13.0', { RELEASE_PRERELEASE: 'true' });
      expect(res.status, res.combined).toBe(2);
      expect(res.stderr).toContain('@ai-rpg-engine/cli@3.12.2');
      expect(res.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(flaggedPlainStaleCli, { recursive: true, force: true });
    }
  });

  it('still checks sibling versions on an unflagged plain version (RELEASE_PRERELEASE unset or false)', () => {
    const unflaggedStaleSiblings = buildRealExportsTree({
      cliVersion: '3.13.0',
      coreVersion: '3.12.2',
      sidecarVersion: '3.12.2',
      presentationVersion: '3.12.2',
    });
    try {
      const resUnset = runExtractedCheck(unflaggedStaleSiblings, '3.13.0');
      expect(resUnset.status, resUnset.combined).toBe(2);
      expect(resUnset.stderr).toContain('@ai-rpg-engine/core@3.12.2');
      expect(resUnset.stderr).toContain('@ai-rpg-engine/sidecar@3.12.2');
      expect(resUnset.stderr).toContain('@ai-rpg-engine/presentation@3.12.2');
      expect(resUnset.combined).not.toMatch(/\n\s+at\s+/);

      const resFalse = runExtractedCheck(unflaggedStaleSiblings, '3.13.0', { RELEASE_PRERELEASE: 'false' });
      expect(resFalse.status, resFalse.combined).toBe(2);
      expect(resFalse.stderr).toContain('@ai-rpg-engine/core@3.12.2');
      expect(resFalse.combined).not.toMatch(/\n\s+at\s+/);
    } finally {
      rmSync(unflaggedStaleSiblings, { recursive: true, force: true });
    }
  });
});

describe('release.yml publish tag-selection parity with prerelease detection', () => {
  function resolveBashExecutable(): string {
    if (process.platform === 'win32') {
      const candidates = [
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
        'C:\\Program Files\\Git\\bin\\bash.exe',
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
    }
    return 'bash';
  }

  function extractPublishLiveScript(): string {
    const releaseYml = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
    const stepStart = releaseYml.indexOf('- name: Publish (live, idempotent)');
    expect(stepStart, 'release.yml must define Publish (live, idempotent)').toBeGreaterThan(-1);
    const stepSlice = releaseYml.slice(stepStart);
    const runMatch = stepSlice.match(
      /run:\s*\|\r?\n([\s\S]*?)\r?\n(?:[ \t]*\r?\n|[ \t]*#[^\r\n]*\r?\n)*[ \t]*-\s+name:/,
    );
    expect(runMatch, 'Publish (live, idempotent) must contain a multiline run block').toBeTruthy();
    const lines = runMatch![1].split(/\r?\n/);
    const indents = lines.filter((l) => l.trim().length > 0).map((l) => l.match(/^[ \t]*/)![0].length);
    const minIndent = Math.min(...indents);
    return lines.map((l) => l.slice(minIndent)).join('\n');
  }

  function runExtractedPublish(
    version: string,
    extraEnv: Record<string, string | undefined> = {},
  ): { status: number | null; stdout: string; stderr: string; publishCalls: string[] } {
    const rawScript = extractPublishLiveScript();
    const workspace = mkdtempSync(join(tmpdir(), 'release-publish-fixture-'));
    try {
      mkdirSync(join(workspace, 'packages', 'core'), { recursive: true });
      mkdirSync(join(workspace, 'packages', 'cli'), { recursive: true });
      mkdirSync(join(workspace, 'templates'), { recursive: true });
      mkdirSync(join(workspace, 'scripts'), { recursive: true });
      writeFileSync(
        join(workspace, 'scripts', 'topo-publish-order.mjs'),
        readFileSync(topoPublishOrder, 'utf8'),
      );
      writeFileSync(
        join(workspace, 'packages', 'core', 'package.json'),
        JSON.stringify({ name: '@ai-rpg-engine/core', version }),
      );
      writeFileSync(
        join(workspace, 'packages', 'cli', 'package.json'),
        JSON.stringify({ name: '@ai-rpg-engine/cli', version }),
      );
      const logFile = join(workspace, 'publish-calls.log').replace(/\\/g, '/');
      const shim = [
        `PUBLISH_LOG="${logFile}"`,
        'npm() {',
        '  if [ "$1" = "view" ]; then',
        '    echo "E404 version not found"',
        '    return 1',
        '  fi',
        '  printf \'%s\\n\' "$*" >> "$PUBLISH_LOG"',
        '}',
      ].join('\n');
      const wrappedScript = rawScript.replace('set -euo pipefail', `set -euo pipefail\n${shim}`);
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.RELEASE_PRERELEASE;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete childEnv[k];
        else childEnv[k] = v;
      }
      const res = spawnSync(resolveBashExecutable(), ['-s'], {
        cwd: workspace,
        input: wrappedScript,
        encoding: 'utf8',
        env: childEnv,
        timeout: 30_000,
      });
      const publishCalls = existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .split(/\r?\n/)
            .filter(Boolean)
        : [];
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        publishCalls,
      };
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }

  it('passes --tag next for a flagged plain version (RELEASE_PRERELEASE=true)', () => {
    const res = runExtractedPublish('3.13.0', { RELEASE_PRERELEASE: 'true' });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.publishCalls).toHaveLength(2);
    for (const call of res.publishCalls) {
      expect(call).toContain('publish ');
      expect(call).toContain('--tag next');
    }
  });

  it('passes --tag next for an unflagged hyphenated version (RELEASE_PRERELEASE=false)', () => {
    const res = runExtractedPublish('3.13.0-next.1', { RELEASE_PRERELEASE: 'false' });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.publishCalls).toHaveLength(2);
    for (const call of res.publishCalls) {
      expect(call).toContain('--tag next');
    }
  });

  it('passes --tag next when RELEASE_PRERELEASE is empty (workflow_dispatch) with a hyphenated version', () => {
    for (const ver of ['3.13.0-rc.1', '3.13.0-rc.1+20261124']) {
      const res = runExtractedPublish(ver, { RELEASE_PRERELEASE: '' });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.publishCalls).toHaveLength(2);
      for (const call of res.publishCalls) {
        expect(call).toContain('--tag next');
      }
    }
  });

  it('publishes to latest (no --tag next) for unflagged plain versions, including hyphens only in +build metadata', () => {
    for (const envVal of ['false', '', undefined] as const) {
      for (const ver of ['3.13.0', '3.13.0+2026-11-24']) {
        const res = runExtractedPublish(ver, { RELEASE_PRERELEASE: envVal });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        expect(res.publishCalls).toHaveLength(2);
        for (const call of res.publishCalls) {
          expect(call).toMatch(/^publish -w @ai-rpg-engine\/(cli|core) --access public --provenance$/);
          expect(call).not.toContain('--tag');
        }
      }
    }
  });
});

describe('PG-5: extended exports (types/node/require), browser purity, and starter dep manifests', () => {
  it('FIRES when exports.types or exports.require target is missing from tarball (F-1d405e28)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-exports-ext-'));
    try {
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# ext\n');
      writeFileSync(join(dir, 'index.js'), 'export const x = 1;\n');
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'gate-ext-pkg',
          version: '0.0.0',
          type: 'module',
          exports: {
            '.': {
              types: './dist/index.d.ts',
              import: './index.js',
              require: './dist/index.cjs',
            },
          },
          files: ['index.js', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('dist/index.d.ts');
      expect(output).toContain('dist/index.cjs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('FIRES when a browser export target statically imports node:* (F-1d405e28)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-browser-node-'));
    try {
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# browser\n');
      writeFileSync(join(dir, 'browser.js'), "import fs from 'node:fs';\nexport const x = fs;\n");
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'gate-browser-pkg',
          version: '0.0.0',
          type: 'module',
          exports: {
            '.': {
              browser: './browser.js',
              import: './browser.js',
            },
          },
          files: ['browser.js', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('node:fs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('FIRES when a starter package imports an undeclared @ai-rpg-engine/* dependency (F-0fae1b61)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-starter-dep-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# starter\n');
      writeFileSync(join(dir, 'index.js'), 'export {};\n');
      writeFileSync(join(dir, 'src', 'content.ts'), "import type { BuildCatalog } from '@ai-rpg-engine/character-creation';\nexport type X = BuildCatalog;\n");
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/starter-gate-fixture',
          version: '0.0.0',
          type: 'module',
          main: './index.js',
          files: ['index.js', 'LICENSE', 'README.md'],
          dependencies: {},
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('@ai-rpg-engine/character-creation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('FIRES on dynamic import("node:*") and transitive relative JS imports in browser targets (F-44ea80d6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-browser-trans-'));
    try {
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# browser trans\n');
      writeFileSync(join(dir, 'browser.js'), "import { read } from './helper.js';\nexport const fn = () => import('node:crypto').then(() => read());\n");
      writeFileSync(join(dir, 'helper.js'), "export { readFileSync as read } from 'node:fs';\n");
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'gate-browser-trans-pkg',
          version: '0.0.0',
          type: 'module',
          exports: { '.': { browser: './browser.js', import: './browser.js' } },
          files: ['browser.js', 'helper.js', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('node:crypto');
      expect(output).toContain('node:fs');
      expect(output).toContain('browser.js -> helper.js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('ignores node:* mentions in comments, strings, and regex literals for browser targets (F-44ea80d6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-browser-clean-'));
    try {
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# browser clean\n');
      writeFileSync(join(dir, 'browser.d.ts'), 'export declare const url: string;\n');
      writeFileSync(
        join(dir, 'browser.js'),
        [
          "// import fs from 'node:fs';",
          '/* require("node:path") */',
          'export const url = "https://example.com/a//b";',
          "export const msg = \"import('node:os')\";",
          'export const re = /import\\s+"node:fs"/;',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'gate-browser-clean-pkg',
          version: '0.0.0',
          type: 'module',
          exports: { '.': { types: './browser.d.ts', browser: './browser.js', import: './browser.js' } },
          files: ['browser.js', 'browser.d.ts', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status, output).toBe(0);
      expect(output).toContain('ok    gate-browser-clean-pkg');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('recurses into src/ subdirs and catches side-effect, re-export, and dynamic imports while ignoring JSDoc (F-44ea80d6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-starter-deep-'));
    try {
      mkdirSync(join(dir, 'src', 'nested'), { recursive: true });
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# starter deep\n');
      writeFileSync(join(dir, 'index.js'), 'export {};\n');
      writeFileSync(
        join(dir, 'src', 'nested', 'mod.ts'),
        [
          "/** @see import('@ai-rpg-engine/fake-jsdoc-only') */",
          "import '@ai-rpg-engine/side-effect-pkg';",
          "export { thing } from '@ai-rpg-engine/reexport-pkg';",
          "export const load = () => import('@ai-rpg-engine/dynamic-pkg');",
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/starter-deep-fixture',
          version: '0.0.0',
          type: 'module',
          main: './index.js',
          files: ['index.js', 'LICENSE', 'README.md'],
          dependencies: {},
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('src/nested/mod.ts');
      expect(output).toContain('@ai-rpg-engine/side-effect-pkg');
      expect(output).toContain('@ai-rpg-engine/reexport-pkg');
      expect(output).toContain('@ai-rpg-engine/dynamic-pkg');
      expect(output).not.toContain('@ai-rpg-engine/fake-jsdoc-only');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('accepts peerDependencies and optionalDependencies for starter imports (F-65598d06)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-starter-peer-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(dir, 'README.md'), '# starter peer\n');
      writeFileSync(join(dir, 'index.js'), 'export {};\n');
      writeFileSync(
        join(dir, 'src', 'mod.ts'),
        [
          "import '@ai-rpg-engine/peer-pkg';",
          "import '@ai-rpg-engine/opt-pkg';",
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/starter-peer-fixture',
          version: '0.0.0',
          type: 'module',
          main: './index.js',
          files: ['index.js', 'LICENSE', 'README.md'],
          dependencies: {},
          peerDependencies: { '@ai-rpg-engine/peer-pkg': '^4.0.0' },
          optionalDependencies: { '@ai-rpg-engine/opt-pkg': '^4.0.0' },
          license: 'MIT',
        }, null, 2),
      );
      const { status, output } = runNode([checkPackaging, `--dir=${dir}`]);
      expect(status, output).toBe(0);
      expect(output).toContain('ok    @ai-rpg-engine/starter-peer-fixture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('prints category-specific failure headers and hints for browser node:* and starter dep failures (F-b5d4b5c8)', () => {
    const browserDir = mkdtempSync(join(tmpdir(), 'gate-hint-browser-'));
    const depDir = mkdtempSync(join(tmpdir(), 'gate-hint-dep-'));
    try {
      writeFileSync(join(browserDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(browserDir, 'README.md'), '# browser\n');
      writeFileSync(join(browserDir, 'browser.d.ts'), 'export declare const x: unknown;\n');
      writeFileSync(join(browserDir, 'browser.js'), "import fs from 'node:fs';\nexport const x = fs;\n");
      writeFileSync(
        join(browserDir, 'package.json'),
        JSON.stringify({
          name: 'gate-hint-browser-pkg',
          version: '0.0.0',
          type: 'module',
          exports: { '.': { types: './browser.d.ts', browser: './browser.js', import: './browser.js' } },
          files: ['browser.js', 'browser.d.ts', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const browserRes = runNode([checkPackaging, `--dir=${browserDir}`]);
      expect(browserRes.status).not.toBe(0);
      expect(browserRes.output).toContain('failed the packaging gate:');
      expect(browserRes.output).toContain('Hint (browser `node:*` imports):');
      expect(browserRes.output).not.toContain('would publish without required files');
      expect(browserRes.output).not.toContain('Copy the root LICENSE');

      mkdirSync(join(depDir, 'src'), { recursive: true });
      writeFileSync(join(depDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(depDir, 'README.md'), '# starter\n');
      writeFileSync(join(depDir, 'index.js'), 'export {};\n');
      writeFileSync(join(depDir, 'src', 'index.ts'), "import '@ai-rpg-engine/missing-dep';\n");
      writeFileSync(
        join(depDir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/starter-hint-dep',
          version: '0.0.0',
          type: 'module',
          main: './index.js',
          files: ['index.js', 'LICENSE', 'README.md'],
          dependencies: {},
          license: 'MIT',
        }, null, 2),
      );
      const depRes = runNode([checkPackaging, `--dir=${depDir}`]);
      expect(depRes.status).not.toBe(0);
      expect(depRes.output).toContain('failed the packaging gate:');
      expect(depRes.output).toContain('Hint (undeclared starter dependencies):');
      expect(depRes.output).not.toContain('would publish without required files');
      expect(depRes.output).not.toContain('Copy the root LICENSE');
    } finally {
      rmSync(browserDir, { recursive: true, force: true });
      rmSync(depDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('traverses shorthand string exports on workspace packages when scanning browser node:* imports (F-91af5d35)', () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'gate-string-exports-ws-'));
    try {
      const depPkgDir = join(wsRoot, 'packages', 'shorthand-dep');
      const consumerPkgDir = join(wsRoot, 'packages', 'browser-consumer');
      mkdirSync(join(depPkgDir, 'dist'), { recursive: true });
      mkdirSync(consumerPkgDir, { recursive: true });
      writeFileSync(
        join(wsRoot, 'package.json'),
        JSON.stringify({ name: 'ws-root', private: true, workspaces: ['packages/*'] }, null, 2),
      );
      writeFileSync(
        join(depPkgDir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/shorthand-dep',
          version: '0.0.0',
          type: 'module',
          exports: './dist/index.js',
          files: ['dist/index.js', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      writeFileSync(join(depPkgDir, 'dist', 'index.js'), "import path from 'node:path';\nexport const p = path.join('a', 'b');\n");
      writeFileSync(join(depPkgDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(depPkgDir, 'README.md'), '# dep\n');

      writeFileSync(
        join(consumerPkgDir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/browser-consumer',
          version: '0.0.0',
          type: 'module',
          exports: { '.': { types: './browser.d.ts', browser: './browser.js', import: './browser.js' } },
          files: ['browser.js', 'browser.d.ts', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      writeFileSync(join(consumerPkgDir, 'browser.d.ts'), 'export declare const out: string;\n');
      writeFileSync(join(consumerPkgDir, 'browser.js'), "import { p } from '@ai-rpg-engine/shorthand-dep';\nexport const out = p;\n");
      writeFileSync(join(consumerPkgDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(consumerPkgDir, 'README.md'), '# consumer\n');

      const { status, output } = runNode([checkPackaging, `--root=${wsRoot}`, `--dir=${consumerPkgDir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('node:path');
      expect(output).toContain('Hint (browser `node:*` imports):');
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('FIRES when a runtime subpath export omits "types" or lists "types" after "import"/"default" (F-33334dbb)', () => {
    const missingTypesDir = mkdtempSync(join(tmpdir(), 'gate-subpath-no-types-'));
    const wrongOrderDir = mkdtempSync(join(tmpdir(), 'gate-subpath-order-'));
    const okDir = mkdtempSync(join(tmpdir(), 'gate-subpath-ok-'));
    try {
      for (const dir of [missingTypesDir, wrongOrderDir, okDir]) {
        mkdirSync(join(dir, 'dist'), { recursive: true });
        writeFileSync(join(dir, 'LICENSE'), 'MIT\n');
        writeFileSync(join(dir, 'README.md'), '# subpath\n');
        writeFileSync(join(dir, 'dist', 'index.js'), 'export const root = 1;\n');
        writeFileSync(join(dir, 'dist', 'index.d.ts'), 'export declare const root: number;\n');
        writeFileSync(join(dir, 'dist', 'host.js'), 'export const host = 1;\n');
        writeFileSync(join(dir, 'dist', 'host.d.ts'), 'export declare const host: number;\n');
        writeFileSync(join(dir, 'data.json'), '{"ok":true}\n');
      }

      writeFileSync(
        join(missingTypesDir, 'package.json'),
        JSON.stringify({
          name: 'gate-subpath-no-types',
          version: '0.0.0',
          type: 'module',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './host': { import: './dist/host.js' },
          },
          files: ['dist', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const missingRes = runNode([checkPackaging, `--dir=${missingTypesDir}`]);
      expect(missingRes.status).not.toBe(0);
      expect(missingRes.output).toContain('exports["./host"]');
      expect(missingRes.output).toContain('missing a "types" condition');
      expect(missingRes.output).toContain('Hint (exports types condition ordering):');

      writeFileSync(
        join(wrongOrderDir, 'package.json'),
        JSON.stringify({
          name: 'gate-subpath-wrong-order',
          version: '0.0.0',
          type: 'module',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './host': { import: './dist/host.js', types: './dist/host.d.ts' },
          },
          files: ['dist', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const orderRes = runNode([checkPackaging, `--dir=${wrongOrderDir}`]);
      expect(orderRes.status).not.toBe(0);
      expect(orderRes.output).toContain('exports["./host"]');
      expect(orderRes.output).toContain('"types" condition must precede "import"');
      expect(orderRes.output).toContain('Hint (exports types condition ordering):');

      writeFileSync(
        join(okDir, 'package.json'),
        JSON.stringify({
          name: 'gate-subpath-ok',
          version: '0.0.0',
          type: 'module',
          exports: {
            '.': {
              browser: { types: './dist/index.d.ts', import: './dist/index.js' },
              types: './dist/index.d.ts',
              import: './dist/index.js',
            },
            './host': { types: './dist/host.d.ts', import: './dist/host.js' },
            './data.json': './data.json',
          },
          files: ['dist', 'data.json', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      const okRes = runNode([checkPackaging, `--dir=${okDir}`]);
      expect(okRes.status, okRes.output).toBe(0);
      expect(okRes.output).toContain('ok    gate-subpath-ok');
    } finally {
      rmSync(missingTypesDir, { recursive: true, force: true });
      rmSync(wrongOrderDir, { recursive: true, force: true });
      rmSync(okDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('traverses wildcard subpath exports on workspace packages when scanning browser node:* imports (F-33334dbb)', () => {
    const wsRoot = mkdtempSync(join(tmpdir(), 'gate-wildcard-exports-ws-'));
    try {
      const depPkgDir = join(wsRoot, 'packages', 'wildcard-dep');
      const consumerPkgDir = join(wsRoot, 'packages', 'wildcard-consumer');
      mkdirSync(join(depPkgDir, 'dist'), { recursive: true });
      mkdirSync(consumerPkgDir, { recursive: true });
      writeFileSync(
        join(wsRoot, 'package.json'),
        JSON.stringify({ name: 'ws-root', private: true, workspaces: ['packages/*'] }, null, 2),
      );
      writeFileSync(
        join(depPkgDir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/wildcard-dep',
          version: '0.0.0',
          type: 'module',
          exports: {
            './*': {
              browser: { types: './dist/*.d.ts', import: './dist/*.js' },
              types: './dist/*.d.ts',
              import: './dist/*.js',
            },
          },
          files: ['dist', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      writeFileSync(join(depPkgDir, 'dist', 'host.js'), "import fs from 'node:fs';\nexport const r = fs;\n");
      writeFileSync(join(depPkgDir, 'dist', 'host.d.ts'), 'export declare const r: unknown;\n');
      writeFileSync(join(depPkgDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(depPkgDir, 'README.md'), '# dep\n');

      writeFileSync(
        join(consumerPkgDir, 'package.json'),
        JSON.stringify({
          name: '@ai-rpg-engine/wildcard-consumer',
          version: '0.0.0',
          type: 'module',
          exports: { '.': { types: './browser.d.ts', browser: './browser.js', import: './browser.js' } },
          files: ['browser.js', 'browser.d.ts', 'LICENSE', 'README.md'],
          license: 'MIT',
        }, null, 2),
      );
      writeFileSync(join(consumerPkgDir, 'browser.d.ts'), 'export declare const x: unknown;\n');
      writeFileSync(join(consumerPkgDir, 'browser.js'), "import { r } from '@ai-rpg-engine/wildcard-dep/host';\nexport const x = r;\n");
      writeFileSync(join(consumerPkgDir, 'LICENSE'), 'MIT\n');
      writeFileSync(join(consumerPkgDir, 'README.md'), '# consumer\n');

      const { status, output } = runNode([checkPackaging, `--root=${wsRoot}`, `--dir=${consumerPkgDir}`]);
      expect(status).not.toBe(0);
      expect(output).toContain('node:fs');
      expect(output).toContain('Hint (browser `node:*` imports):');
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('isolated-consumer cleanup and offline toolchain diagnostics (F-ba6d3ac3, F-5b96fc67)', () => {
  const verifyIsolated = join(repoRoot, 'scripts', 'verify-isolated-consumer.mjs');

  it('never calls process.exit inside host script logic while preserving process.exit(1) inside generated proof.ts', () => {
    const src = readFileSync(verifyIsolated, 'utf8');
    const proofStart = src.indexOf("writeFileSync(join(appDir, 'src', 'proof.ts'), `");
    const proofEnd = src.indexOf("console.log('PASSED ('", proofStart);
    expect(proofStart).toBeGreaterThan(-1);
    expect(proofEnd).toBeGreaterThan(proofStart);
    const proofTemplate = src.slice(proofStart, proofEnd);
    const hostCode = src.slice(0, proofStart) + src.slice(proofEnd);
    expect(proofTemplate).toContain('process.exit(1)');
    expect(hostCode).not.toMatch(/\bprocess\.exit\s*\(/);
  });

  it('cleans up temp dir on failure and names missing offline toolchain paths with npm ci hint', () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'isolated-offline-root-'));
    try {
      mkdirSync(join(emptyRoot, 'packages', 'core'), { recursive: true });
      writeFileSync(join(emptyRoot, 'package.json'), JSON.stringify({ name: 'empty-root', private: true, workspaces: [] }));
      writeFileSync(join(emptyRoot, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@ai-rpg-engine/core', version: '1.0.0' }));

      const { status, output } = runNode([verifyIsolated, `--root=${emptyRoot}`, '--offline']);
      expect(status).toBe(1);
      expect(output).toContain(join(emptyRoot, 'node_modules', 'typescript'));
      expect(output).toContain(join(emptyRoot, 'node_modules', '@types', 'node'));
      expect(output).toContain('npm ci');

      const tempMatch = output.match(/^Temp:\s*(.+)$/m);
      expect(tempMatch, `expected Temp: line in output:\n${output}`).toBeTruthy();
      const leakedDir = tempMatch![1].trim();
      expect(existsSync(leakedDir), `temp dir ${leakedDir} was leaked after failure`).toBe(false);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('emits static TypeScript subpath type checks and runs a --conditions=browser runtime import pass (F-33334dbb)', () => {
    const src = readFileSync(verifyIsolated, 'utf8');
    expect(src).toContain('import type * as _subpathTypes_');
    expect(src).toContain('_StaticSubpathTypeProof');
    expect(src).toContain('hasBrowserCondition');
    expect(src).toContain('node --conditions=browser browser-proof.mjs');
    expect(src).toContain('BROWSER_PASSED');
  });
});

describe('release.yml publish order helper and fail-closed wiring (F-0c1bb291, F-631b3157)', () => {
  function resolveBash(): string {
    if (process.platform === 'win32') {
      const candidates = [
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
        'C:\\Program Files\\Git\\bin\\bash.exe',
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
    }
    return 'bash';
  }

  it('orders packages across dependencies, peerDependencies, and optionalDependencies and skips private', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'topo-order-ok-'));
    try {
      const write = (rel: string, pkg: Record<string, unknown>) => {
        mkdirSync(join(workspace, rel), { recursive: true });
        writeFileSync(join(workspace, rel, 'package.json'), JSON.stringify(pkg, null, 2));
      };
      write('packages/app', {
        name: '@scope/app',
        dependencies: { '@scope/mid': '1.0.0' },
        optionalDependencies: { '@scope/opt': '1.0.0' },
      });
      write('packages/mid', {
        name: '@scope/mid',
        peerDependencies: { '@scope/base': '1.0.0' },
      });
      write('packages/opt', { name: '@scope/opt' });
      write('packages/base', { name: '@scope/base' });
      write('packages/secret', { name: '@scope/secret', private: true });
      const res = spawnSync(process.execPath, [topoPublishOrder, `--root=${workspace}`], {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status, res.stderr).toBe(0);
      const order = res.stdout.trim().split(/\r?\n/);
      expect(order).not.toContain('packages/secret');
      expect(order.indexOf('packages/base')).toBeLessThan(order.indexOf('packages/mid'));
      expect(order.indexOf('packages/mid')).toBeLessThan(order.indexOf('packages/app'));
      expect(order.indexOf('packages/opt')).toBeLessThan(order.indexOf('packages/app'));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('resolves repo root via import.meta.url even when invoked from scripts/ and fails closed on empty roots (F-0e79e3b9)', () => {
    const fromScripts = spawnSync(process.execPath, [topoPublishOrder], {
      cwd: join(repoRoot, 'scripts'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(fromScripts.status, fromScripts.stderr).toBe(0);
    const lines = fromScripts.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines).toContain('packages/core');

    const emptyWs = mkdtempSync(join(tmpdir(), 'topo-order-empty-'));
    try {
      const missingDirs = spawnSync(process.execPath, [topoPublishOrder, `--root=${emptyWs}`], {
        cwd: emptyWs,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(missingDirs.status).toBe(1);
      expect(missingDirs.stderr).toContain('Neither packages/ nor templates/ exists');

      mkdirSync(join(emptyWs, 'packages'), { recursive: true });
      const noPkgs = spawnSync(process.execPath, [topoPublishOrder, `--root=${emptyWs}`], {
        cwd: emptyWs,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(noPkgs.status).toBe(1);
      expect(noPkgs.stderr).toContain('No publishable workspace packages found');
    } finally {
      rmSync(emptyWs, { recursive: true, force: true });
    }
  });

  it('exits 1 on circular dependencies (including optionalDependencies) and malformed package.json', () => {
    const cycleWs = mkdtempSync(join(tmpdir(), 'topo-order-cycle-'));
    try {
      mkdirSync(join(cycleWs, 'packages', 'a'), { recursive: true });
      mkdirSync(join(cycleWs, 'packages', 'b'), { recursive: true });
      writeFileSync(
        join(cycleWs, 'packages', 'a', 'package.json'),
        JSON.stringify({ name: '@scope/a', optionalDependencies: { '@scope/b': '1.0.0' } }),
      );
      writeFileSync(
        join(cycleWs, 'packages', 'b', 'package.json'),
        JSON.stringify({ name: '@scope/b', dependencies: { '@scope/a': '1.0.0' } }),
      );
      const res = spawnSync(process.execPath, [topoPublishOrder, `--root=${cycleWs}`], {
        cwd: cycleWs,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Circular workspace dependency detected');
    } finally {
      rmSync(cycleWs, { recursive: true, force: true });
    }

    const badWs = mkdtempSync(join(tmpdir(), 'topo-order-bad-'));
    try {
      mkdirSync(join(badWs, 'packages', 'bad'), { recursive: true });
      writeFileSync(join(badWs, 'packages', 'bad', 'package.json'), '{ not json');
      const res = spawnSync(process.execPath, [topoPublishOrder, `--root=${badWs}`], {
        cwd: badWs,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Malformed package.json');
    } finally {
      rmSync(badWs, { recursive: true, force: true });
    }
  });

  it('both release.yml publish steps invoke scripts/topo-publish-order.mjs fail-closed without process substitution', () => {
    const releaseYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
    expect(releaseYml).not.toMatch(/mapfile\s+-t\s+ORDERED_DIRS\s*<\s*<\(/);
    const invocations = releaseYml.match(/raw_ordered="\$\(node scripts\/topo-publish-order\.mjs\)"/g) ?? [];
    expect(invocations).toHaveLength(2);
    const emptyGuards = releaseYml.match(/topological publish order is empty — refusing to publish/g) ?? [];
    expect(emptyGuards).toHaveLength(4);

    // Execute the real dry-run step against a cyclic workspace to prove bash exits non-zero.
    const stepStart = releaseYml.indexOf('- name: Publish (dry-run)');
    const stepSlice = releaseYml.slice(stepStart);
    const runMatch = stepSlice.match(/run:\s*\|\r?\n([\s\S]*?)\r?\n(?:[ \t]*\r?\n)*[ \t]*-\s+name:/);
    expect(runMatch).toBeTruthy();
    const lines = runMatch![1].split(/\r?\n/);
    const indents = lines.filter((l) => l.trim().length > 0).map((l) => l.match(/^[ \t]*/)![0].length);
    const minIndent = Math.min(...indents);
    const dryRunScript = lines.map((l) => l.slice(minIndent)).join('\n');

    const cycleWs = mkdtempSync(join(tmpdir(), 'release-failclosed-'));
    try {
      mkdirSync(join(cycleWs, 'scripts'), { recursive: true });
      mkdirSync(join(cycleWs, 'packages', 'a'), { recursive: true });
      mkdirSync(join(cycleWs, 'packages', 'b'), { recursive: true });
      writeFileSync(join(cycleWs, 'scripts', 'topo-publish-order.mjs'), readFileSync(topoPublishOrder, 'utf8'));
      writeFileSync(
        join(cycleWs, 'packages', 'a', 'package.json'),
        JSON.stringify({ name: '@scope/a', dependencies: { '@scope/b': '1.0.0' } }),
      );
      writeFileSync(
        join(cycleWs, 'packages', 'b', 'package.json'),
        JSON.stringify({ name: '@scope/b', dependencies: { '@scope/a': '1.0.0' } }),
      );
      const res = spawnSync(resolveBash(), ['-s'], {
        cwd: cycleWs,
        input: dryRunScript,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status, `stdout=${res.stdout}\nstderr=${res.stderr}`).not.toBe(0);
      expect(res.stderr).toContain('Circular workspace dependency detected');
    } finally {
      rmSync(cycleWs, { recursive: true, force: true });
    }
  });
});

describe('site/scripts/verify-site.mjs post-build gate', () => {
  const verifySite = join(repoRoot, 'site', 'scripts', 'verify-site.mjs');

  function createValidSiteFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'site-verify-fixture-'));
    mkdirSync(join(dir, 'handbook'), { recursive: true });
    mkdirSync(join(dir, 'pagefind'), { recursive: true });
    mkdirSync(join(dir, '_astro'), { recursive: true });
    writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n');
    writeFileSync(join(dir, 'sitemap-index.xml'), '<sitemapindex></sitemapindex>\n');
    writeFileSync(join(dir, 'pagefind', 'pagefind.js'), 'export {};\n');
    writeFileSync(join(dir, '_astro', 'logo.png'), 'PNG\n');
    writeFileSync(
      join(dir, 'index.html'),
      [
        '<!doctype html>',
        '<html><head><link rel="icon" href="/ai-rpg-engine/favicon.svg"></head>',
        '<body><a href="handbook/">Handbook</a><img src="/ai-rpg-engine/_astro/logo.png" alt="logo"></body></html>',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'handbook', 'index.html'),
      '<!doctype html><html><body><a href="/ai-rpg-engine/">Home</a></body></html>\n',
    );
    writeFileSync(
      join(dir, '404.html'),
      '<!doctype html><html><body><a href="/ai-rpg-engine/">Back home</a></body></html>\n',
    );
    return dir;
  }

  it('passes on a valid minimal site dist tree', () => {
    const dir = createValidSiteFixture();
    try {
      const res = runNode([verifySite, `--dist=${dir}`]);
      expect(res.status, res.output).toBe(0);
      expect(res.output).toContain('site verification passed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('FIRES on a broken internal link, broken image, missing base prefix, or missing 404.html', () => {
    const dir = createValidSiteFixture();
    try {
      rmSync(join(dir, '404.html'));
      writeFileSync(
        join(dir, 'index.html'),
        [
          '<!doctype html>',
          '<html><body>',
          '<a href="/ai-rpg-engine/handbook/missing-chapter/">Broken</a>',
          '<a href="/handbook/">No base</a>',
          '<img src="/ai-rpg-engine/missing.png" alt="broken">',
          '</body></html>',
        ].join('\n'),
      );
      const res = runNode([verifySite, `--dist=${dir}`]);
      expect(res.status, 'broken site fixture must fail closed').not.toBe(0);
      expect(res.output).toContain('missing or empty required artifact: 404.html');
      expect(res.output).toContain('/ai-rpg-engine/handbook/missing-chapter/');
      expect(res.output).toContain('missing base prefix "/ai-rpg-engine/"');
      expect(res.output).toContain('broken image "/ai-rpg-engine/missing.png"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


