#!/usr/bin/env node
/**
 * Packaging gate (PG-5) — asserts that every publishable workspace's tarball
 * actually contains LICENSE, README.md, and every advertised entry point
 * (`main` / `types` / `bin` / `exports` import|default|browser|types|node|require),
 * plus verifies `browser` export targets do not statically import `node:*` builtins, via
 * `npm pack --dry-run --json` (the same file list `npm publish` would ship).
 *
 * Why this exists: npm silently DROPS `files` entries that do not exist on
 * disk, so a package.json that lists "LICENSE" or "dist" is not proof the
 * tarball carries them. That is exactly how G3 shipped — templates/starter
 * declared `"files": [..., "LICENSE"]` and `"license": "MIT"` but had no
 * LICENSE file, so the published artifact had none. The same drop applies to
 * `dist/index.js` when `files` lists `dist` but the build output is missing:
 * LICENSE+README still pack, the advertised `main` does not. This script is
 * the gate for both classes.
 *
 * Usage:
 *   node scripts/check-packaging.mjs             # gate the whole workspace
 *   node scripts/check-packaging.mjs --dir=<p>   # gate one package dir
 *                                                # (testability seam used by
 *                                                # scripts/gates.test.ts)
 *
 * Exit codes: 0 = every publishable package carries the required files;
 *             1 = at least one package is missing a required file (or cannot
 *                 be packed). Output names each offending package and file.
 */
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const root = rootArg ? rootArg.slice('--root='.length) : join(dirname(fileURLToPath(import.meta.url)), '..');

/** Files every published tarball must contain. */
const REQUIRED_FILES = ['LICENSE', 'README.md'];

/** Per-package `npm pack` hang limit — fail closed instead of sitting on the runner. */
const PACK_TIMEOUT_MS = 60_000;

/** Resolve the package dirs to gate: --dir=<path> override, else workspaces. */
function packageDirs() {
  const dirArg = process.argv.find((a) => a.startsWith('--dir='));
  if (dirArg) return [dirArg.slice('--dir='.length)];

  const { workspaces = [] } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dirs = [];
  for (const pattern of workspaces) {
    if (pattern.endsWith('/*')) {
      // The repo's workspace globs are all "<parent>/*".
      const parent = join(root, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(parent, entry.name, 'package.json'))) {
          dirs.push(join(parent, entry.name));
        }
      }
    } else if (existsSync(join(root, pattern, 'package.json'))) {
      dirs.push(join(root, pattern));
    }
  }
  return dirs;
}

/** Strip `./` so package.json paths match `npm pack` file lists. */
function normalizePackPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const path = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!path || path === '.') return null;
  return path;
}

function addAdvertised(out, raw, via) {
  const path = normalizePackPath(raw);
  if (!path) return;
  if (!out.some((e) => e.path === path && e.via === via)) {
    out.push({ path, via });
  }
}

/**
 * Walk `exports` for string targets and all supported conditions
 * (`import`, `default`, `browser`, `types`, `node`, `require`, and nested
 * subpath keys like `"."` / `"./foo"`).
 */
function walkExports(exp, via, out) {
  if (typeof exp === 'string') {
    addAdvertised(out, exp, via);
    return;
  }
  if (Array.isArray(exp)) {
    for (let i = 0; i < exp.length; i++) walkExports(exp[i], `${via}[${i}]`, out);
    return;
  }
  if (exp && typeof exp === 'object') {
    for (const [key, val] of Object.entries(exp)) {
      if (
        key === 'import' ||
        key === 'default' ||
        key === 'browser' ||
        key === 'types' ||
        key === 'node' ||
        key === 'require' ||
        key.startsWith('.')
      ) {
        const next = key.startsWith('.') ? `${via}["${key}"]` : `${via}.${key}`;
        walkExports(val, next, out);
      }
    }
  }
}

/**
 * Validate that every runtime subpath object export declares a matching
 * `"types"` condition and orders `"types"` before `"import"` / `"default"` /
 * `"require"` (TypeScript NodeNext resolution ignores `"types"` placed after
 * runtime conditions). Recurses into nested condition objects such as
 * `"browser"` and `"node"`.
 */
function isJsRuntimeString(val) {
  return typeof val === 'string' && !val.endsWith('.json') && /\.(?:[cm]?js)$/.test(val);
}

function checkExportConditionObject(obj, via, violations) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      checkExportConditionObject(obj[i], `${via}[${i}]`, violations);
    }
    return;
  }

  const keys = Object.keys(obj);
  const directRuntimeKeys = ['import', 'default', 'require'].filter((k) => isJsRuntimeString(obj[k]));
  const stringBrowserOrNode = ['browser', 'node'].filter((k) => isJsRuntimeString(obj[k]));

  if (directRuntimeKeys.length > 0 || stringBrowserOrNode.length > 0) {
    if (typeof obj.types !== 'string' || obj.types.length === 0) {
      violations.push(`${via}: runtime export object is missing a "types" condition`);
    } else {
      const typesIdx = keys.indexOf('types');
      for (const rk of directRuntimeKeys) {
        const rkIdx = keys.indexOf(rk);
        if (rkIdx !== -1 && rkIdx < typesIdx) {
          violations.push(`${via}: "types" condition must precede "${rk}"`);
        }
      }
    }
  }

  for (const [key, val] of Object.entries(obj)) {
    if ((key === 'browser' || key === 'node' || key === 'import' || key === 'default' || key === 'require') && val && typeof val === 'object') {
      checkExportConditionObject(val, `${via}.${key}`, violations);
    }
  }
}

function findExportsTypesOrderViolations(pkg) {
  const exp = pkg.exports;
  if (!exp || typeof exp !== 'object' || Array.isArray(exp)) return [];
  const violations = [];
  const keys = Object.keys(exp);
  const isSubpathMap = keys.some((k) => k.startsWith('.'));
  if (!isSubpathMap) {
    checkExportConditionObject(exp, 'exports', violations);
    return violations;
  }
  for (const [subpath, target] of Object.entries(exp)) {
    if (subpath === './package.json' || subpath.endsWith('.json')) continue;
    if (target && typeof target === 'object') {
      checkExportConditionObject(target, `exports["${subpath}"]`, violations);
    }
  }
  return violations;
}

/** Collect all file paths exposed under a `browser` export condition. */
function collectBrowserTargets(exp, inBrowser, out) {
  if (typeof exp === 'string') {
    if (inBrowser) {
      const p = normalizePackPath(exp);
      if (p && !out.includes(p)) out.push(p);
    }
    return;
  }
  if (Array.isArray(exp)) {
    for (const item of exp) collectBrowserTargets(item, inBrowser, out);
    return;
  }
  if (exp && typeof exp === 'object') {
    for (const [key, val] of Object.entries(exp)) {
      collectBrowserTargets(val, inBrowser || key === 'browser', out);
    }
  }
}

function scriptKindForFile(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

/**
 * Parse a JS/TS module with TypeScript's parser so comments, string literals,
 * template literals, and regex literals can never cause false positives.
 */
function collectModuleSpecifiers(filePath, source) {
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath),
  );
  const refs = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      let isType = false;
      const clause = node.importClause;
      if (clause) {
        if (clause.isTypeOnly) {
          isType = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isType = true;
        }
      }
      refs.push({ specifier: node.moduleSpecifier.text, isType, kind: 'import' });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isType = false;
      if (node.isTypeOnly) {
        isType = true;
      } else if (
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isType = true;
      }
      refs.push({ specifier: node.moduleSpecifier.text, isType, kind: 'export' });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      refs.push({
        specifier: node.moduleReference.expression.text,
        isType: Boolean(node.isTypeOnly),
        kind: 'import=',
      });
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg0 = node.arguments[0];
      if (ts.isStringLiteralLike(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          refs.push({ specifier: arg0.text, isType: false, kind: 'dynamic-import' });
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          refs.push({ specifier: arg0.text, isType: false, kind: 'require' });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveRelativeJsModule(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    join(base, 'index.js'),
    join(base, 'index.mjs'),
    join(base, 'index.cjs'),
  ];
  for (const cand of candidates) {
    if (isFile(cand) && /\.(?:mjs|cjs|js)$/.test(cand)) return cand;
  }
  return null;
}

/** Map publishable/workspace package names to their dir and parsed package.json. */
function buildWorkspaceMap() {
  const map = new Map();
  const rootPkgPath = join(root, 'package.json');
  if (!existsSync(rootPkgPath)) return map;
  const { workspaces = [] } = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
  for (const pattern of workspaces) {
    if (pattern.endsWith('/*')) {
      const parent = join(root, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgDir = join(parent, entry.name);
        const pkgPath = join(pkgDir, 'package.json');
        if (!existsSync(pkgPath)) continue;
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (pkg.name) map.set(pkg.name, { dir: pkgDir, pkg });
      }
    } else {
      const pkgDir = join(root, pattern);
      const pkgPath = join(pkgDir, 'package.json');
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg.name) map.set(pkg.name, { dir: pkgDir, pkg });
    }
  }
  return map;
}

const workspaceByName = buildWorkspaceMap();

function pickBrowserExportTarget(exp) {
  if (typeof exp === 'string') return exp;
  if (Array.isArray(exp)) {
    for (const item of exp) {
      const hit = pickBrowserExportTarget(item);
      if (hit) return hit;
    }
    return null;
  }
  if (exp && typeof exp === 'object') {
    for (const cond of ['browser', 'import', 'default']) {
      if (cond in exp) {
        const hit = pickBrowserExportTarget(exp[cond]);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function matchWildcardExportTarget(exportsObj, subpathKey) {
  let bestPrefixLen = -1;
  let bestTarget = null;
  for (const [pattern, val] of Object.entries(exportsObj)) {
    if (!pattern.startsWith('./') || !pattern.includes('*')) continue;
    const starIdx = pattern.indexOf('*');
    if (pattern.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (
      subpathKey.startsWith(prefix) &&
      subpathKey.endsWith(suffix) &&
      subpathKey.length >= prefix.length + suffix.length &&
      prefix.length > bestPrefixLen
    ) {
      const raw = pickBrowserExportTarget(val);
      if (raw) {
        const matched = subpathKey.slice(prefix.length, subpathKey.length - suffix.length);
        bestPrefixLen = prefix.length;
        bestTarget = raw.replaceAll('*', matched);
      }
    }
  }
  return bestTarget;
}

function resolveWorkspaceJsModule(specifier) {
  const parts = specifier.split('/');
  if (parts.length < 2) return null;
  const pkgName = `${parts[0]}/${parts[1]}`;
  const ws = workspaceByName.get(pkgName);
  if (!ws) return null;
  const subpathKey = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
  let relTarget = null;
  if (typeof ws.pkg.exports === 'string') {
    if (subpathKey === '.') {
      relTarget = ws.pkg.exports;
    }
  } else if (ws.pkg.exports && typeof ws.pkg.exports === 'object') {
    if (subpathKey in ws.pkg.exports) {
      relTarget = pickBrowserExportTarget(ws.pkg.exports[subpathKey]);
    } else if (subpathKey === '.' && !Object.keys(ws.pkg.exports).some((k) => k.startsWith('.'))) {
      relTarget = pickBrowserExportTarget(ws.pkg.exports);
    } else {
      relTarget = matchWildcardExportTarget(ws.pkg.exports, subpathKey);
    }
  } else if (subpathKey === '.' && typeof ws.pkg.main === 'string') {
    relTarget = ws.pkg.main;
  }
  const normalized = normalizePackPath(relTarget);
  if (!normalized || !/\.(?:mjs|cjs|js)$/.test(normalized)) return null;
  const full = resolve(ws.dir, normalized);
  return isFile(full) ? full : null;
}

function findBrowserNodeImports(dir, pkg) {
  const targets = [];
  collectBrowserTargets(pkg.exports, false, targets);
  const rootResolved = resolve(dir);
  const violations = [];
  const visited = new Set();

  for (const entryRel of targets) {
    if (!/\.(?:mjs|cjs|js)$/.test(entryRel)) continue;
    const entryFull = resolve(dir, entryRel);
    if (!isFile(entryFull)) continue;
    const queue = [entryFull];
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) continue;
      visited.add(current);
      const currentRel = relative(rootResolved, current).replace(/\\/g, '/');
      const refs = collectModuleSpecifiers(current, readFileSync(current, 'utf8'));
      const nodeHits = [];
      for (const ref of refs) {
        if (ref.isType) continue;
        if (ref.specifier.startsWith('node:')) {
          nodeHits.push(`${ref.kind}(${ref.specifier})`);
        } else if (ref.specifier.startsWith('./') || ref.specifier.startsWith('../')) {
          const next = resolveRelativeJsModule(current, ref.specifier);
          if (next && !visited.has(next)) {
            queue.push(next);
          }
        } else if (ref.specifier.startsWith('@ai-rpg-engine/')) {
          const next = resolveWorkspaceJsModule(ref.specifier);
          if (next && !visited.has(next)) {
            queue.push(next);
          }
        }
      }
      if (nodeHits.length > 0) {
        const via = currentRel === entryRel ? currentRel : `${entryRel} -> ${currentRel}`;
        violations.push(`${via} imports node:* (${nodeHits.join(', ')})`);
      }
    }
  }
  return [...new Set(violations)];
}

/** Recursively collect TypeScript source files under a directory. */
function collectTsFiles(rootDir, out = []) {
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.isFile() && /\.(?:[cm]?ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Dependency-manifest check for starter packages (F-0fae1b61): verify every
 * `@ai-rpg-engine/*` import/re-export/side-effect/dynamic import anywhere under
 * `src/` is declared in `package.json` (`dependencies` for non-test value
 * imports; `dependencies` or `devDependencies` for type-only and test imports)
 * so hoisted-only imports cannot slip through CI.
 */
function findUndeclaredStarterImports(dir, pkg) {
  if (!String(pkg.name ?? '').startsWith('@ai-rpg-engine/starter-')) return [];
  const srcDir = join(dir, 'src');
  if (!existsSync(srcDir)) return [];
  const deps = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const allDeps = new Set([...deps, ...Object.keys(pkg.devDependencies ?? {})]);
  const violations = [];
  const rootResolved = resolve(dir);
  for (const full of collectTsFiles(srcDir)) {
    const rel = relative(rootResolved, full).replace(/\\/g, '/');
    const isTest = /\.(?:test|spec)\.(?:[cm]?ts|tsx)$/.test(rel);
    const isDts = /\.d\.[cm]?ts$/.test(rel);
    const refs = collectModuleSpecifiers(full, readFileSync(full, 'utf8'));
    for (const ref of refs) {
      if (!ref.specifier.startsWith('@ai-rpg-engine/')) continue;
      const target = ref.specifier.split('/').slice(0, 2).join('/');
      if (target === pkg.name) continue;
      if (isTest || isDts || ref.isType) {
        if (!allDeps.has(target)) {
          violations.push(`${rel} imports ${target} (undeclared in dependencies/devDependencies)`);
        }
      } else if (!deps.has(target)) {
        violations.push(`${rel} runtime-imports ${target} (undeclared in dependencies)`);
      }
    }
  }
  return [...new Set(violations)];
}

/** Advertised entry points that must actually land in the tarball. */
function advertisedEntryPoints(pkg) {
  const out = [];
  addAdvertised(out, pkg.main, 'main');
  addAdvertised(out, pkg.types, 'types');
  if (typeof pkg.bin === 'string') {
    addAdvertised(out, pkg.bin, 'bin');
  } else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    for (const [name, p] of Object.entries(pkg.bin)) {
      addAdvertised(out, p, `bin.${name}`);
    }
  }
  walkExports(pkg.exports, 'exports', out);
  return out;
}

function inTarball(fileSet, path) {
  return fileSet.has(path) || fileSet.has(`package/${path}`);
}

let checked = 0;
let skipped = 0;
const failures = [];
const failedCategories = new Set();

for (const dir of packageDirs()) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.private === true) {
    skipped++;
    console.log(`skip  ${pkg.name} (private)`);
    continue;
  }

  let fileSet;
  try {
    const out = execSync('npm pack --dry-run --json', {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PACK_TIMEOUT_MS,
    });
    const report = JSON.parse(out);
    // `npm pack --dry-run --json` changed shape in npm 12: it was an array
    // `[{ name, files, ... }]` through npm 11, and is now a name-keyed object
    // `{ "<pkg>": { files, ... } }`. release.yml pins npm 11.x for OIDC, but
    // this gate still reads either shape so a local npm 12 CLI cannot throw
    // "Cannot read properties of undefined (reading 'files')".
    const entry = Array.isArray(report) ? report[0] : (report && typeof report === 'object' ? Object.values(report)[0] : undefined);
    if (!entry || !Array.isArray(entry.files)) {
      throw new Error('npm pack --dry-run --json returned an empty or malformed entry without files[]');
    }
    fileSet = new Set(entry.files.map((f) => String(f.path).replace(/\\/g, '/')));
  } catch (err) {
    const timedOut = err && (err.killed === true || err.code === 'ETIMEDOUT');
    const why = timedOut
      ? `npm pack --dry-run timed out after ${PACK_TIMEOUT_MS}ms`
      : `npm pack --dry-run failed: ${String(err.message ?? err).split('\n')[0]}`;
    failedCategories.add('pack-error');
    failures.push({
      name: pkg.name ?? dir,
      issues: [why],
    });
    console.log(`FAIL  ${pkg.name ?? dir} — ${why}`);
    continue;
  }

  checked++;
  const missingFiles = REQUIRED_FILES.filter((f) => !inTarball(fileSet, f));
  for (const { path, via } of advertisedEntryPoints(pkg)) {
    if (!inTarball(fileSet, path)) missingFiles.push(`${path} (${via})`);
  }
  const typesOrderViolations = findExportsTypesOrderViolations(pkg);
  const browserViolations = findBrowserNodeImports(dir, pkg);
  const depViolations = findUndeclaredStarterImports(dir, pkg);
  if (missingFiles.length > 0) failedCategories.add('missing-files');
  if (typesOrderViolations.length > 0) failedCategories.add('exports-types-order');
  if (browserViolations.length > 0) failedCategories.add('browser-node-imports');
  if (depViolations.length > 0) failedCategories.add('undeclared-deps');

  const issues = [...missingFiles, ...typesOrderViolations, ...browserViolations, ...depViolations];
  if (issues.length > 0) {
    failures.push({ name: pkg.name, issues });
    console.log(`FAIL  ${pkg.name} — ${issues.join(', ')}`);
  } else {
    console.log(`ok    ${pkg.name}`);
  }
}

if (failures.length > 0) {
  console.error(`\n${failures.length} package(s) failed the packaging gate:`);
  for (const f of failures) {
    console.error(`  - ${f.name}: ${f.issues.join(', ')}`);
  }
  const hints = [];
  if (failedCategories.has('missing-files')) {
    hints.push(
      'Hint (missing files / build output): npm silently drops `files` entries that do not exist on disk — a\n' +
      'package.json listing "LICENSE" or "dist" is not proof the tarball contains\n' +
      'them. Copy the root LICENSE (and add a README.md) into each affected package\n' +
      'directory above, and make sure advertised main/types/bin/exports paths\n' +
      'exist on disk (usually by running the package build) before packing.',
    );
  }
  if (failedCategories.has('exports-types-order')) {
    hints.push(
      'Hint (exports types condition ordering): every runtime ESM subpath object\n' +
      'in `exports` must declare a `"types"` condition pointing at its `.d.ts` file\n' +
      'and list `"types"` BEFORE `"import"`, `"default"`, and `"require"` so\n' +
      'TypeScript NodeNext resolution picks up declarations cleanly.',
    );
  }
  if (failedCategories.has('browser-node-imports')) {
    hints.push(
      'Hint (browser `node:*` imports): modules reachable from a `browser` export\n' +
      'condition must not import `node:*` builtins (statically, dynamically, or via\n' +
      'relative/workspace imports). Move Node-only code behind a `node`/`default`\n' +
      'export or replace it with a browser-safe implementation.',
    );
  }
  if (failedCategories.has('undeclared-deps')) {
    hints.push(
      'Hint (undeclared starter dependencies): every `@ai-rpg-engine/*` package\n' +
      'imported under `src/` must be declared in `package.json` (`dependencies`,\n' +
      '`peerDependencies`, or `optionalDependencies` for runtime imports; or\n' +
      '`devDependencies` for type-only and test imports) so published installs do\n' +
      'not rely on monorepo hoisting.',
    );
  }
  if (failedCategories.has('pack-error')) {
    hints.push(
      'Hint (`npm pack` failure/timeout): verify each affected package has valid\n' +
      'JSON in `package.json`, no hung lifecycle scripts, and that `npm pack\n' +
      '--dry-run --json` succeeds cleanly inside its directory.',
    );
  }
  for (const hint of hints) {
    console.error(`\n${hint}`);
  }
  process.exit(1);
}
console.log(`\nALL ${checked} publishable package(s) carry ${REQUIRED_FILES.join(' + ')} and advertised entry points (${skipped} private skipped).`);
