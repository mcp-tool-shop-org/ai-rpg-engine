#!/usr/bin/env node

/**
 * verify-isolated-consumer.mjs
 *
 * True artifact proof — leaves the monorepo and proves npm package behavior.
 *
 * Steps:
 *   1. Packs every non-private workspace into tarballs (not a hardcoded four)
 *   2. Creates a fresh temp project (outside the monorepo)
 *   3. Installs from tarballs (no workspace resolution)
 *   4. Writes a TypeScript consumer file (README quickstart pattern, PLUS
 *      the per-entity rule-profile surface: two ruleProfileId entities
 *      resolving through their own mappings, buildProfile/validateProfileSet)
 *      and loads sidecar + one starter from the packed artifacts
 *   5. Compiles with tsc --noEmit (type-check only)
 *   6. Compiles with tsc and runs the Engine proof
 *   7. Starts the packed CLI binary (`--help`) so a missing dist/bin.js fails
 *   8. Cleans up
 *
 * Usage:
 *   node scripts/verify-isolated-consumer.mjs
 *   node scripts/verify-isolated-consumer.mjs --offline
 *   ISOLATED_CONSUMER_OFFLINE=1 node scripts/verify-isolated-consumer.mjs
 *
 * Offline/local toolchain: pass `--offline` or set `ISOLATED_CONSUMER_OFFLINE=1`
 * to link local `typescript` and `@types/node` from this repo's `node_modules/`
 * instead of fetching them from live npm.
 *
 * Exit 0 = consumer artifact is proven
 * Exit 1 = broken consumer experience
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, readdirSync, existsSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const ROOT = rootArg ? rootArg.slice('--root='.length) : join(dirname(fileURLToPath(import.meta.url)), '..');
const OFFLINE_TOOLCHAIN =
  process.argv.includes('--offline') || process.env.ISOLATED_CONSUMER_OFFLINE === '1';

function extractTypesTarget(target) {
  if (typeof target === 'string') return /\.d\.[cm]?ts$/.test(target) ? target : null;
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const runtimeKeys = ['import', 'default', 'require', 'node', 'browser'];
    if (runtimeKeys.some((k) => k in target)) return null;
    if (typeof target.types === 'string') return target.types;
  }
  return null;
}

function extractJsonTarget(target) {
  if (typeof target === 'string') return target.replace(/^\.\//, '');
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    for (const k of ['import', 'default', 'browser', 'node']) {
      if (typeof target[k] === 'string') return target[k].replace(/^\.\//, '');
    }
  }
  return null;
}

function hasBrowserCondition(exp) {
  if (!exp || typeof exp !== 'object') return false;
  if (Array.isArray(exp)) return exp.some((item) => hasBrowserCondition(item));
  if ('browser' in exp) return true;
  return Object.values(exp).some((val) => hasBrowserCondition(val));
}

/** Every publishable workspace — private packages are skipped. */
function publishableWorkspaces() {
  const { workspaces = [] } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const result = [];
  for (const pattern of workspaces) {
    if (!pattern.endsWith('/*')) {
      const dir = join(ROOT, pattern);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.private === true) continue;
      result.push({ rel: pattern.replace(/\\/g, '/'), name: pkg.name });
      continue;
    }
    const parentRel = pattern.slice(0, -2);
    const parent = join(ROOT, parentRel);
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.private === true) continue;
      result.push({ rel: `${parentRel}/${entry.name}`, name: pkg.name });
    }
  }
  return result;
}

function run(cmd, opts = {}) {
  try {
    return execSync(cmd, { encoding: 'utf-8', stdio: 'pipe', timeout: 180_000, ...opts });
  } catch (e) {
    const detail = String(e.stderr || e.stdout || e.message || '').trim();
    throw new Error(`Command failed: ${cmd}${detail ? `\n${detail}` : ''}`);
  }
}

function resolveOfflineToolchain() {
  const localTs = join(ROOT, 'node_modules', 'typescript');
  const localNodeTypes = join(ROOT, 'node_modules', '@types', 'node');
  const missing = [localTs, localNodeTypes].filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(
      'Offline toolchain requested, but required local package(s) are missing:\n' +
      missing.map((p) => `  - ${p}`).join('\n') +
      `\nHint: run \`npm ci\` at the repo root (${ROOT}), or omit --offline when network access is available.`,
    );
  }
  return { localTs, localNodeTypes };
}

function main() {
  console.log('=== Isolated Consumer Verification ===\n');

  // 1. Create temp directories
  const tmpBase = mkdtempSync(join(tmpdir(), 'ai-rpg-isolated-'));
  const tarballDir = join(tmpBase, 'tarballs');
  const appDir = join(tmpBase, 'app');
  mkdirSync(tarballDir);
  mkdirSync(appDir);

  console.log(`Temp: ${tmpBase}`);

  try {
    // Fail fast on missing offline toolchain before spending time packing tarballs.
    const offlineToolchain = OFFLINE_TOOLCHAIN ? resolveOfflineToolchain() : null;

    // The proof's manifest declares the engine version it targets. Read it from
    // the packages being packed so the proof can never drift stale again.
    const ENGINE_VERSION = JSON.parse(
      readFileSync(join(ROOT, 'packages', 'core', 'package.json'), 'utf-8'),
    ).version;

    // 2. Pack tarballs — every non-private workspace, including CLI / sidecar / starters
    const toPack = publishableWorkspaces();
    if (toPack.length === 0) {
      throw new Error('No publishable workspaces found');
    }
    const packedNames = new Set(toPack.map((p) => p.name));
    for (const required of ['@ai-rpg-engine/cli', '@ai-rpg-engine/sidecar', '@ai-rpg-engine/starter-fantasy']) {
      if (!packedNames.has(required)) {
        throw new Error(`Required package ${required} is not a publishable workspace`);
      }
    }
  console.log(`\n[1/6] Packing ${toPack.length} tarballs...`);
  for (const p of toPack) {
    run(`npm pack --workspace "${p.rel}" --pack-destination "${tarballDir}"`, { cwd: ROOT, timeout: 60_000 });
  }
  console.log(`      Done — ${toPack.length} tarballs packed`);

  // Discover all starter packages, subpath exports, and browser export targets dynamically from packed workspaces
  const starterPkgs = toPack
    .filter((p) => p.name.startsWith('@ai-rpg-engine/starter-') && p.name !== '@ai-rpg-engine/starter-template')
    .map((p) => p.name)
    .sort();
  const subpathChecks = [];
  const typesSubpathChecks = [];
  const browserSpecifiers = [];
  for (const p of toPack) {
    const pkg = JSON.parse(readFileSync(join(ROOT, p.rel, 'package.json'), 'utf8'));
    if (!pkg.exports || typeof pkg.exports !== 'object') continue;
    const exportKeys = Object.keys(pkg.exports);
    const isSubpathMap = exportKeys.some((k) => k.startsWith('.'));
    if (!isSubpathMap) {
      if (hasBrowserCondition(pkg.exports) && !browserSpecifiers.includes(p.name)) {
        browserSpecifiers.push(p.name);
      }
      continue;
    }
    if ('.' in pkg.exports && hasBrowserCondition(pkg.exports['.']) && !browserSpecifiers.includes(p.name)) {
      browserSpecifiers.push(p.name);
    }
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (!key.startsWith('./') || key === './package.json') continue;
      // Wildcard subpath patterns (e.g. "./*") cannot be imported literally.
      if (key.includes('*')) continue;
      const typesOnlyTarget = extractTypesTarget(target);
      if (typesOnlyTarget) {
        typesSubpathChecks.push({
          name: p.name,
          subpath: key.slice(2),
          specifier: `${p.name}/${key.slice(2)}`,
          target: typesOnlyTarget.replace(/^\.\//, ''),
        });
        continue;
      }
      const isJson = key.endsWith('.json');
      const specifier = `${p.name}/${key.slice(2)}`;
      subpathChecks.push({
        name: p.name,
        subpath: key.slice(2),
        specifier,
        isJson,
        target: isJson ? (extractJsonTarget(target) ?? key.slice(2)) : undefined,
      });
      if (!isJson && (key === './browser' || hasBrowserCondition(target)) && !browserSpecifiers.includes(specifier)) {
        browserSpecifiers.push(specifier);
      }
    }
  }

  // 3. Init fresh project
  console.log('[2/6] Creating fresh project...');
  run('npm init -y', { cwd: appDir });
  // Set ESM
  const appPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8'));
  appPkg.type = 'module';
  writeFileSync(join(appDir, 'package.json'), JSON.stringify(appPkg, null, 2));

  // 4. Install from tarballs
  console.log('[3/6] Installing from tarballs...');
  const tarballs = readdirSync(tarballDir).filter(f => f.endsWith('.tgz')).map(f => join(tarballDir, f));
  run(`npm install ${OFFLINE_TOOLCHAIN ? '--offline ' : ''}${tarballs.map(t => `"${t}"`).join(' ')}`, { cwd: appDir, timeout: 300_000 });
  if (offlineToolchain) {
    cpSync(offlineToolchain.localTs, join(appDir, 'node_modules', 'typescript'), { recursive: true });
    mkdirSync(join(appDir, 'node_modules', '@types'), { recursive: true });
    cpSync(offlineToolchain.localNodeTypes, join(appDir, 'node_modules', '@types', 'node'), { recursive: true });
  } else {
    run('npm install -D --prefer-offline typescript@~5.7 @types/node', { cwd: appDir });
  }
  console.log('      Done — installed from artifacts');

  // 5. Write tsconfig + proof file
  console.log('[4/6] Writing consumer proof...');

  writeFileSync(join(appDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      strict: true,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      outDir: 'dist',
      esModuleInterop: true,
      skipLibCheck: true,
    },
    include: ['src'],
  }, null, 2));

  mkdirSync(join(appDir, 'src'));

  const starterImports = starterPkgs
    .map((name, i) => `import { createGame as createStarterGame_${i}, pack as starterPack_${i}, toContentPack as starterToContentPack_${i} } from '${name}';`)
    .join('\n');
  const starterChecks = starterPkgs
    .map((name, i) => `  { name: '${name}', createGame: createStarterGame_${i}, pack: starterPack_${i}, toContentPack: starterToContentPack_${i} },`)
    .join('\n');
  const jsSubpathSpecs = subpathChecks.filter((s) => !s.isJson).map((s) => s.specifier);
  const staticSubpathSpecs = [
    ...jsSubpathSpecs,
    ...typesSubpathChecks.map((s) => s.specifier),
  ];
  const staticSubpathTypeImports = staticSubpathSpecs
    .map((spec, i) => `import type * as _subpathTypes_${i} from '${spec}';`)
    .join('\n');
  const staticSubpathTypeRefs = staticSubpathSpecs.length > 0
    ? `type _StaticSubpathTypeProof = [\n${staticSubpathSpecs.map((_, i) => `  typeof _subpathTypes_${i},`).join('\n')}\n];\nconst _staticSubpathTypeProof: _StaticSubpathTypeProof | null = null;\nvoid _staticSubpathTypeProof;`
    : '';
  const jsSubpathChecks = jsSubpathSpecs
    .map((spec) => `  '${spec}',`)
    .join('\n');
  const jsonSubpathChecks = subpathChecks
    .filter((s) => s.isJson)
    .map((s) => `  { name: '${s.name}', subpath: '${s.subpath}', target: '${s.target}' },`)
    .join('\n');
  const typesSubpathCheckLines = typesSubpathChecks
    .map((s) => `  { name: '${s.name}', subpath: '${s.subpath}', target: '${s.target}' },`)
    .join('\n');

  writeFileSync(join(appDir, 'src', 'proof.ts'), `
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '@ai-rpg-engine/core';
import type { GameManifest, EntityState, ZoneState, RuleProfile } from '@ai-rpg-engine/core';
import { buildCombatStack, traversalCore, statusCore, createDialogueCore, buildProfile, validateProfileSet } from '@ai-rpg-engine/modules';
import type { Profile } from '@ai-rpg-engine/modules';
import { ALL_METHODS } from '@ai-rpg-engine/sidecar';
${starterImports}
${staticSubpathTypeImports}
${staticSubpathTypeRefs}

const manifest: GameManifest = {
  id: 'isolated-proof',
  title: 'Isolated Consumer Proof',
  version: '1.0.0',
  engineVersion: '${ENGINE_VERSION}',
  ruleset: 'proof',
  modules: ['combat', 'traversal', 'dialogue'],
  contentPacks: [],
};

const combat = buildCombatStack({
  statMapping: { attack: 'might', precision: 'agility', resolve: 'will' },
  playerId: 'hero',
  biasTags: ['undead', 'beast'],
});

const engine = new Engine({
  manifest,
  modules: [statusCore, ...combat.modules, traversalCore, createDialogueCore([])],
});

const player: EntityState = {
  id: 'hero', blueprintId: 'hero', type: 'player', name: 'Hero',
  tags: ['human', 'player'], stats: { might: 14, agility: 12, will: 10 },
  resources: { hp: 30, stamina: 20 }, statuses: [], zoneId: 'arena',
};

const enemy: EntityState = {
  id: 'wolf-1', blueprintId: 'wolf', type: 'npc', name: 'Wolf',
  tags: ['beast', 'hostile'], stats: { might: 10, agility: 14, will: 5 },
  resources: { hp: 18, stamina: 12 }, statuses: [], zoneId: 'arena',
  ai: { profileId: 'aggressive', goals: ['kill-player'], fears: [], alertLevel: 90, knowledge: {} },
};

const zones: ZoneState[] = [
  { id: 'arena', roomId: 'arena', name: 'Arena', tags: ['outdoor', 'combat-zone'], neighbors: [] },
];

engine.store.state.playerId = 'hero';
engine.store.state.locationId = 'arena';
engine.store.state.entities['hero'] = player;
engine.store.state.entities['wolf-1'] = enemy;
for (const z of zones) engine.store.state.zones[z.id] = { ...z };

const events = engine.submitAction('attack', { targetIds: ['wolf-1'] });
const aiEvents = engine.submitActionAs('wolf-1', 'attack', { targetIds: ['hero'] });

const failures: string[] = [];
if (engine.tick !== 2) failures.push('tick !== 2');
if (events.length === 0) failures.push('no player events');
if (aiEvents.length === 0) failures.push('no AI events');
if (!engine.getAvailableActions().includes('attack')) failures.push('missing attack verb');
if (!engine.getAvailableActions().includes('move')) failures.push('missing move verb');

const serialized = JSON.parse(engine.serialize());
if (!serialized.world) failures.push('missing world in serialized');
if (!serialized.actionLog || serialized.actionLog.length !== 2) failures.push('bad action log');

// --- Per-entity rule profiles at the artifact boundary (CR-1) ---
// A might fighter and a will mystic in ONE fight, each resolving through its
// OWN statMapping via world.ruleProfiles + entity.ruleProfileId. Both carry
// the world attack stat (edge = 2), so if the installed artifact resolved a
// single shared mapping, both would deal 2 — the assertions below prove the
// flagship feature survives packaging, not just its types.

const might: RuleProfile = { statMapping: { attack: 'brawn', precision: 'reflex', resolve: 'grit' } };
const will: RuleProfile = { statMapping: { attack: 'psyche', precision: 'reflex', resolve: 'calm' } };

const profileCombat = buildCombatStack({
  statMapping: { attack: 'edge', precision: 'reflex', resolve: 'lore' },
  playerId: 'fighter',
});

const profileEngine = new Engine({
  manifest: { ...manifest, id: 'isolated-profile-proof' },
  modules: [statusCore, ...profileCombat.modules],
});

const fighter: EntityState = {
  id: 'fighter', blueprintId: 'fighter', type: 'player', name: 'Fighter',
  tags: ['human'], faction: 'party', ruleProfileId: 'might',
  stats: { brawn: 9, edge: 2, reflex: 50, lore: 0 },
  resources: { hp: 30, stamina: 5 }, statuses: [], zoneId: 'yard',
};
const mystic: EntityState = {
  id: 'mystic', blueprintId: 'mystic', type: 'ally', name: 'Mystic',
  tags: ['human'], faction: 'party', ruleProfileId: 'will',
  stats: { psyche: 7, edge: 2, reflex: 50, lore: 0 },
  resources: { hp: 20, stamina: 5 }, statuses: [], zoneId: 'yard',
};
const foe: EntityState = {
  id: 'foe', blueprintId: 'foe', type: 'enemy', name: 'Foe',
  tags: ['beast'], stats: { edge: 0, reflex: 0, lore: 0 },
  resources: { hp: 40, stamina: 5 }, statuses: [], zoneId: 'yard',
};

profileEngine.store.state.playerId = 'fighter';
profileEngine.store.state.locationId = 'yard';
profileEngine.store.state.entities['fighter'] = fighter;
profileEngine.store.state.entities['mystic'] = mystic;
profileEngine.store.state.entities['foe'] = foe;
profileEngine.store.state.zones['yard'] = { id: 'yard', roomId: 'yard', name: 'Yard', tags: [], neighbors: [] };
profileEngine.store.state.ruleProfiles = { might, will };

const damageOf = (events: { type: string; payload: Record<string, unknown> }[]): number | undefined =>
  events.find((e) => e.type === 'combat.damage.applied')?.payload.damage as number | undefined;

const fighterDmg = damageOf(profileEngine.submitActionAs('fighter', 'attack', { targetIds: ['foe'] }));
const mysticDmg = damageOf(profileEngine.submitActionAs('mystic', 'attack', { targetIds: ['foe'] }));

if (fighterDmg !== 9) failures.push('fighter damage ' + fighterDmg + ' !== 9 (attack should resolve via its own profile: might -> brawn)');
if (mysticDmg !== 7) failures.push('mystic damage ' + mysticDmg + ' !== 7 (attack should resolve via its own profile: will -> psyche)');
if (fighterDmg === 2 || mysticDmg === 2) failures.push('an attack resolved via the shared world mapping (edge) — per-entity resolution is inert in the artifact');

// Profiles are data — they must ride the save.
const profileSave = JSON.parse(profileEngine.serialize());
if (!profileSave.world?.state?.ruleProfiles?.will) failures.push('ruleProfiles missing from serialized state');
if (profileSave.world?.state?.entities?.mystic?.ruleProfileId !== 'will') failures.push('ruleProfileId missing from serialized entity');

// The profile authoring surface packs too: buildProfile + validateProfileSet.
const sentinel = buildProfile({
  id: 'sentinel', name: 'Sentinel',
  statMapping: { attack: 'brawn', precision: 'reflex', resolve: 'grit' },
  abilities: [{
    id: 'bulwark-slam', name: 'Bulwark Slam', verb: 'use-ability',
    tags: ['combat', 'damage'], target: { type: 'single' },
    costs: [{ resourceId: 'stamina', amount: 2 }], cooldown: 1,
    effects: [{ type: 'damage', params: { amount: 5 } }],
  }],
});
const lorekeeper = buildProfile({
  id: 'lorekeeper', name: 'Lorekeeper',
  statMapping: { attack: 'psyche', precision: 'reflex', resolve: 'calm' },
  abilities: [{
    id: 'mind-spike', name: 'Mind Spike', verb: 'use-ability',
    tags: ['combat', 'damage'], target: { type: 'single' },
    costs: [{ resourceId: 'stamina', amount: 2 }], cooldown: 1,
    effects: [{ type: 'damage', params: { amount: 4 } }],
  }],
});
if (sentinel.warnings.length > 0) failures.push('buildProfile(sentinel) warned: ' + sentinel.warnings.join('; '));
if (lorekeeper.warnings.length > 0) failures.push('buildProfile(lorekeeper) warned: ' + lorekeeper.warnings.join('; '));

const packagedProfiles: Profile[] = [sentinel.profile, lorekeeper.profile];
const profileSet = validateProfileSet(packagedProfiles);
if (!profileSet.ok) failures.push('validateProfileSet rejected a coherent set: ' + profileSet.errors.map((e) => e.message).join('; '));

if (!Array.isArray(ALL_METHODS) || ALL_METHODS.length === 0) {
  failures.push('sidecar ALL_METHODS missing from packed artifact');
}

const starters: Array<{ name: string; createGame: (seed?: number) => Engine; pack: unknown; toContentPack: () => unknown }> = [
${starterChecks}
];
for (const s of starters) {
  if (typeof s.createGame !== 'function') {
    failures.push(s.name + ' createGame missing from packed artifact');
    continue;
  }
  const game = s.createGame(1);
  if (!game?.store?.state?.playerId) {
    failures.push(s.name + ' createGame(1) did not initialize playerId');
  }
  if (!s.pack || typeof s.pack !== 'object') {
    failures.push(s.name + ' pack export missing or non-object in packed artifact');
  }
  if (typeof s.toContentPack !== 'function') {
    failures.push(s.name + ' toContentPack export missing in packed artifact');
  } else {
    const builtPack = s.toContentPack();
    if (!builtPack || typeof builtPack !== 'object') {
      failures.push(s.name + ' toContentPack() did not return a pack object');
    }
  }
}

const jsSubpaths: string[] = [
${jsSubpathChecks}
];
for (const spec of jsSubpaths) {
  const mod = await import(spec);
  if (!mod || Object.keys(mod).length === 0) {
    failures.push('subpath export ' + spec + ' resolved empty module');
  }
}

const jsonSubpaths: Array<{ name: string; subpath: string; target: string }> = [
${jsonSubpathChecks}
];
for (const s of jsonSubpaths) {
  const p = join(process.cwd(), 'node_modules', ...s.name.split('/'), s.target);
  if (!existsSync(p)) {
    failures.push('json subpath ' + s.name + '/' + s.subpath + ' (target ' + s.target + ') missing from packed artifact');
  } else {
    JSON.parse(readFileSync(p, 'utf8'));
  }
}

const typesSubpaths: Array<{ name: string; subpath: string; target: string }> = [
${typesSubpathCheckLines}
];
for (const s of typesSubpaths) {
  const p = join(process.cwd(), 'node_modules', ...s.name.split('/'), s.target);
  if (!existsSync(p)) {
    failures.push('types-only subpath ' + s.name + '/' + s.subpath + ' target ' + s.target + ' missing from packed artifact');
  }
}

if (failures.length > 0) {
  console.error('FAILED:', failures.join(', '));
  process.exit(1);
}
console.log('PASSED (' + starters.length + ' starters, ' + (jsSubpaths.length + jsonSubpaths.length + typesSubpaths.length) + ' subpaths)');
`);

  // 6. Compile (type-check)
  console.log('[5/6] Compiling and running Engine proof...');
  const tscBin = join(appDir, 'node_modules', 'typescript', 'bin', 'tsc');
  run(`node "${tscBin}" --noEmit`, { cwd: appDir });
  console.log('      Type-check passed');

  // Build and run
  run(`node "${tscBin}"`, { cwd: appDir });
  const output = run('node dist/proof.js', { cwd: appDir });
  if (!output.includes('PASSED')) {
    throw new Error('Proof did not output PASSED');
  }
  console.log('      Runtime proof passed');

  // Verify browser-condition runtime loading from packed tarballs
  if (browserSpecifiers.length > 0) {
    const browserProbe = [
      `const specs = ${JSON.stringify(browserSpecifiers, null, 2)};`,
      'const failed = [];',
      'for (const spec of specs) {',
      '  const mod = await import(spec);',
      '  if (!mod || Object.keys(mod).length === 0) {',
      "    failed.push(spec + ' resolved empty module');",
      '  }',
      '}',
      'if (failed.length > 0) {',
      "  throw new Error('Browser condition import failed: ' + failed.join(', '));",
      '}',
      "console.log('BROWSER_PASSED (' + specs.length + ' browser entries)');",
      '',
    ].join('\n');
    writeFileSync(join(appDir, 'browser-proof.mjs'), browserProbe);
    const browserOut = run('node --conditions=browser browser-proof.mjs', { cwd: appDir, timeout: 60_000 });
    if (!browserOut.includes('BROWSER_PASSED')) {
      throw new Error(`Browser condition proof did not output BROWSER_PASSED\n${browserOut}`);
    }
    console.log(`      Browser condition proof passed (${browserSpecifiers.length} entries)`);
  }

  // Packed CLI binary must start. `--help` is the non-interactive smoke:
  // a tarball whose files[] dropped dist/bin.js (or whose exports map is
  // broken) fails here instead of at `docker run ... --help`.
  console.log('[6/6] Starting packed CLI binary...');
  const cliBin = join(appDir, 'node_modules', '@ai-rpg-engine', 'cli', 'dist', 'bin.js');
  if (!existsSync(cliBin)) {
    throw new Error(`Packed CLI binary missing: ${cliBin}`);
  }
  const helpOut = run(`node "${cliBin}" --help`, { cwd: appDir, timeout: 30_000 });
  if (!/ai-rpg-engine/.test(helpOut) || !/Usage:/.test(helpOut)) {
    throw new Error(`Packed CLI --help did not print usage\n${helpOut}`);
  }
  console.log('      CLI --help started from packed bin');

  console.log('\n✅ ISOLATED CONSUMER PROOF VERIFIED');
  console.log('   Artifact packages are consumer-ready.');
  console.log('   Per-entity rule profiles (CR-1) resolve correctly from the packed tarballs.');
  console.log('   Packed CLI binary starts (`--help`).\n');
  } finally {
    // Cleanup — always runs on both success and failure (no process.exit inside try).
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
