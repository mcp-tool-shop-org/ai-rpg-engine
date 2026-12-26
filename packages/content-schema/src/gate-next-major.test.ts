import { describe, expect, it } from 'vitest';
import type { ContentPack } from './refs.js';
import {
  runLoadGate,
  formatGateReport,
  canonicalize,
  computeContentHash,
  computeContentHashV2,
  ALLOWED_PACK_KEYS,
  SIM_AFFECTING_KEYS,
  SIM_AFFECTING_KEYS_V2,
} from './gate.js';
import { satisfiesRange } from './semver-range.js';

// The missing-engineVersion hint names the range a pack should declare. It is
// built from the parsed engine version: from that release up to the next major,
// so the suggestion is always a range the running engine itself satisfies.
const emptyPack = {} as ContentPack;

function engineVersionHint(engineVersion: string): string {
  const r = runLoadGate(emptyPack, { engineVersion, manifest: {} });
  const check = r.checks.find((c) => c.check === 'engine-version');
  expect(check?.ok).toBe(false);
  return check?.hint ?? '';
}

function suggested(hint: string): string {
  return /e\.g\. "([^"]+)"/.exec(hint)?.[1] ?? '';
}

describe('load gate engine-version hint', () => {
  it('suggests a range from the running release up to its next major', () => {
    expect(engineVersionHint('4.0.0')).toContain('">=4.0.0 <5.0.0"');
    expect(engineVersionHint('12.3.4')).toContain('">=12.3.4 <13.0.0"');
  });

  it('drops a prerelease and a "v" prefix, so the engine satisfies its own suggestion', () => {
    expect(suggested(engineVersionHint('4.0.0-rc.1'))).toBe('>=4.0.0 <5.0.0');
    expect(suggested(engineVersionHint('v4.1.2'))).toBe('>=4.1.2 <5.0.0');
    expect(satisfiesRange('4.1.2', suggested(engineVersionHint('v4.1.2')))).toBe(true);
  });

  it('falls back to a generic example when the engine version does not parse', () => {
    expect(suggested(engineVersionHint('dev'))).toBe('>=4.0.0 <5.0.0');
    expect(suggested(engineVersionHint('4abc'))).toBe('>=4.0.0 <5.0.0');
  });
});

describe('Wave 2 load-gate hardening — F-50cbc1e4, F-5e49ed45, F-d5714a12', () => {
  it('F-50cbc1e4: canonicalize detects cycles (while allowing shared DAG refs); runLoadGate guards non-object pack and sanitizes keys', () => {
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');

    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrow(/circular reference/i);

    const nullRes = runLoadGate(null as unknown as ContentPack, { engineVersion: '4.1.1' });
    expect(nullRes.ok).toBe(false);
    expect(nullRes.checks.find((c) => c.check === 'key-allowlist')?.ok).toBe(false);

    const dirtyKey = '\x1b[31mevil\nkey';
    const dirtyRes = runLoadGate(
      { [dirtyKey]: 1 } as unknown as ContentPack,
      { engineVersion: '4.1.1' },
    );
    expect(dirtyRes.ok).toBe(false);
    const allowCheck = dirtyRes.checks.find((c) => c.check === 'key-allowlist');
    expect(allowCheck?.actual).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(dirtyRes.report).not.toContain('\x1b');
    expect(dirtyRes.report).toContain('\\x1b[31mevil\\nkey');
  });

  it('F-5e49ed45: _debug is allowlisted and excluded from SIM_AFFECTING_KEYS', () => {
    expect([...ALLOWED_PACK_KEYS]).toContain('_debug');
    expect([...SIM_AFFECTING_KEYS]).not.toContain('_debug');
    const pack: ContentPack = {
      zones: [{ id: 'z', name: 'Z' }],
      _debug: { exportedAt: '2026-12-26', tool: 'world-forge' },
    };
    const r = runLoadGate(pack, { engineVersion: '4.1.1' });
    expect(r.ok, r.report).toBe(true);
    expect(computeContentHash(pack)).toBe(computeContentHash({ zones: [{ id: 'z', name: 'Z' }] }));
  });

  it('F-d5714a12: versioned sha256-v2 content hash covers items, itemPlacements, entityAi, ruleProfiles, and factions', () => {
    for (const k of ['items', 'itemPlacements', 'entityAi', 'ruleProfiles', 'factions']) {
      expect([...SIM_AFFECTING_KEYS_V2]).toContain(k);
    }
    const basePack: ContentPack = {
      zones: [{ id: 'z', name: 'Z' }],
      items: [{ id: 'sword', name: 'Sword' }],
      factions: { guild: { id: 'guild', name: 'Guild', reputation: 10, disposition: 'friendly' } },
    };
    const v2Hash = computeContentHashV2(basePack);
    expect(v2Hash.startsWith('sha256-v2:')).toBe(true);

    const okRes = runLoadGate(basePack, {
      engineVersion: '4.1.1',
      manifest: { engineVersion: '>=4.0.0 <5.0.0', contentHash: v2Hash },
    });
    expect(okRes.ok, okRes.report).toBe(true);

    const tamperedPack: ContentPack = {
      ...basePack,
      factions: { guild: { id: 'guild', name: 'Guild', reputation: 999, disposition: 'friendly' } },
    };
    const tamperedRes = runLoadGate(tamperedPack, {
      engineVersion: '4.1.1',
      manifest: { engineVersion: '>=4.0.0 <5.0.0', contentHash: v2Hash },
    });
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.report).toContain('Content hash mismatch');
  });

  it('F-e945c48e: sanitizes untrusted engineVersion and unresolved module IDs in gate diagnostics', () => {
    const versionRes = runLoadGate(
      { zones: [{ id: 'z', name: 'Z' }] },
      {
        engineVersion: '4.1.1',
        manifest: {
          engineVersion: '>=1.0.0\x1b[31m\nspoof',
          modules: [],
        },
      },
    );
    expect(versionRes.ok).toBe(false);
    expect(versionRes.report).not.toContain('\x1b');
    expect(versionRes.report).toContain('\\x1b[31m\\nspoof');

    const moduleRes = runLoadGate(
      { zones: [{ id: 'z', name: 'Z' }] },
      {
        engineVersion: '4.1.1',
        registeredModuleIds: ['combat-core'],
        manifest: {
          engineVersion: '>=4.0.0 <5.0.0',
          modules: ['bad\x1b[31m\nmod'],
        },
      },
    );
    expect(moduleRes.ok).toBe(false);
    expect(moduleRes.report).not.toContain('\x1b');
    expect(moduleRes.report).toContain('bad\\x1b[31m\\nmod');
  });

  it('F-5b4b2f91: sanitizes untrusted contentHash and bare-version prerelease suffixes in gate diagnostics and advisories', () => {
    const hashRes = runLoadGate(
      { zones: [{ id: 'z', name: 'Z' }] },
      {
        engineVersion: '4.1.1',
        manifest: {
          engineVersion: '>=4.0.0 <5.0.0',
          contentHash: 'sha256:deadbeef\x1b[31m\nspoof',
        },
      },
    );
    expect(hashRes.ok).toBe(false);
    const hashCheck = hashRes.checks.find((c) => c.check === 'content-hash');
    expect(hashCheck?.expected).not.toContain('\x1b');
    expect(hashCheck?.expected).not.toContain('\n');
    expect(hashCheck?.actual).not.toContain('\x1b');
    expect(hashCheck?.actual).not.toContain('\n');
    expect(hashCheck?.actual).toContain('sha256:deadbeef\\x1b[31m\\nspoof');
    expect(hashRes.report).not.toContain('\x1b');
    expect(hashRes.report).toContain('sha256:deadbeef\\x1b[31m\\nspoof');

    const bareRes = runLoadGate(
      { zones: [{ id: 'z', name: 'Z' }] },
      {
        engineVersion: '4.1.1',
        manifest: {
          engineVersion: '4.1.1-\x1b[31malpha\nline',
        },
      },
    );
    expect(bareRes.advisories.length).toBeGreaterThan(0);
    for (const a of bareRes.advisories) {
      expect(a.message).not.toContain('\x1b');
      expect(a.message).not.toContain('\n');
    }
    expect(bareRes.advisories.some((a) => a.message.includes('4.1.1-\\x1b[31malpha\\nline'))).toBe(true);
    expect(bareRes.report).not.toContain('\x1b');
  });

  it('F-24fe86e4: guards non-plain-object ctx and ctx.manifest (e.g. null) without throwing TypeError', () => {
    const nullManifestRes = runLoadGate(
      {} as ContentPack,
      { engineVersion: '4.1.1', manifest: null as unknown as Record<string, unknown> },
    );
    expect(nullManifestRes.ok).toBe(false);
    for (const id of ['engine-version', 'module-ids', 'content-hash'] as const) {
      const check = nullManifestRes.checks.find((c) => c.check === id);
      expect(check?.ok).toBe(false);
      expect(check?.message).toContain('ctx.manifest must be a plain object');
    }

    const nullCtxRes = runLoadGate(
      {} as ContentPack,
      null as unknown as Parameters<typeof runLoadGate>[1],
    );
    expect(nullCtxRes.ok).toBe(false);
    expect(nullCtxRes.checks.find((c) => c.check === 'engine-version')?.ok).toBe(false);
  });

  it('F-d093d84b: suggests closest allowlisted top-level key for typos in checkKeyAllowlist()', () => {
    const res = runLoadGate(
      { entites: [], zons: [] } as unknown as ContentPack,
      { engineVersion: '4.1.1' },
    );
    expect(res.ok).toBe(false);
    const check = res.checks.find((c) => c.check === 'key-allowlist');
    expect(check?.actual).toContain('entites (did you mean "entities"?)');
    expect(check?.actual).toContain('zons (did you mean "zones"?)');
  });

  it('F-9f6a1223: flags malformed contentHash formats distinctly from stale content-hash mismatches', () => {
    for (const badHash of ['md5:1234', 'SHA256:' + 'a'.repeat(64), 'sha256:deadbeef']) {
      const res = runLoadGate(
        { zones: [{ id: 'z', name: 'Z' }] },
        {
          engineVersion: '4.1.1',
          manifest: { engineVersion: '>=4.0.0 <5.0.0', contentHash: badHash },
        },
      );
      expect(res.ok).toBe(false);
      const check = res.checks.find((c) => c.check === 'content-hash');
      expect(check?.message).toContain('invalid format');
      expect(check?.message).toContain('sha256:');
      expect(check?.message).toContain('sha256-v2:');
      expect(check?.message).not.toContain('Content hash mismatch');
    }
  });

  it('F-a34d43a4: formatGateReport indents multiline expected/actual/hint continuation lines to column 12', () => {
    const res = runLoadGate(
      {},
      {
        engineVersion: '4.1.1',
        registeredModuleIds: ['combat-core'],
        manifest: {
          engineVersion: '>=4.0.0 <5.0.0',
          modules: ['combt-core', 'phantom-mod'],
        },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.report).toContain('  actual:   2 unresolved:\n            combt-core  — did you mean "combat-core"?\n            phantom-mod');

    const report = formatGateReport([
      {
        check: 'module-ids',
        ok: false,
        expected: 'line-a\nline-b',
        actual: 'act-1\nact-2',
        hint: 'fix-1\nfix-2',
      },
    ]);
    expect(report).toContain('  expected: line-a\n            line-b');
    expect(report).toContain('  actual:   act-1\n            act-2');
    expect(report).toContain('  fix:      fix-1\n            fix-2');
  });
});
