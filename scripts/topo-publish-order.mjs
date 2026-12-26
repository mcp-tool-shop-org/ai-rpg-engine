#!/usr/bin/env node
/**
 * Topological publish order for workspace packages under `packages/` and
 * `templates/`.
 *
 * Scans non-private packages in deterministic lexicographical order, resolves
 * internal workspace edges across `dependencies`, `peerDependencies`, and
 * `optionalDependencies`, and prints one POSIX relative directory path per
 * line (dependencies before dependents). Exits 1 on malformed manifests or
 * circular workspace dependencies.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const rootArg = process.argv.find((a) => a.startsWith('--root='));
const root = rootArg
  ? resolve(rootArg.slice('--root='.length))
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entries = [];
const seenNames = new Map();
let foundBaseDir = false;

for (const base of ['packages', 'templates']) {
  const basePath = join(root, base);
  if (!existsSync(basePath)) continue;
  foundBaseDir = true;
  const dirents = readdirSync(basePath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of dirents) {
    if (!ent.isDirectory()) continue;
    const dir = posix.join(base, ent.name);
    const pkgPath = join(root, dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch (err) {
      const detail = err && typeof err.message === 'string' ? err.message : String(err);
      fail(`Malformed package.json at ${dir}/package.json: ${detail}`);
    }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      fail(`Malformed package.json at ${dir}/package.json: expected JSON object`);
    }
    if (pkg.private === true) continue;
    if (typeof pkg.name !== 'string' || pkg.name.trim().length === 0) {
      fail(`Malformed package.json at ${dir}/package.json: missing non-empty "name"`);
    }
    if (seenNames.has(pkg.name)) {
      fail(`Duplicate workspace package name "${pkg.name}" in ${seenNames.get(pkg.name)} and ${dir}`);
    }
    seenNames.set(pkg.name, dir);
    const deps = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
    entries.push({ dir, name: pkg.name, deps });
  }
}

if (!foundBaseDir) {
  fail(`Neither packages/ nor templates/ exists under ${root}`);
}
if (entries.length === 0) {
  fail(`No publishable workspace packages found under ${root}`);
}

const byName = new Map(entries.map((e) => [e.name, e]));
const indeg = new Map(entries.map((e) => [e.name, 0]));
const rev = new Map(entries.map((e) => [e.name, []]));

for (const e of entries) {
  for (const d of e.deps) {
    if (byName.has(d) && d !== e.name) {
      indeg.set(e.name, indeg.get(e.name) + 1);
      rev.get(d).push(e.name);
    }
  }
}

const ready = entries
  .filter((e) => indeg.get(e.name) === 0)
  .map((e) => e.name)
  .sort();
const order = [];

while (ready.length > 0) {
  const name = ready.shift();
  order.push(byName.get(name).dir);
  for (const dependent of rev.get(name)) {
    const next = indeg.get(dependent) - 1;
    indeg.set(dependent, next);
    if (next === 0) {
      ready.push(dependent);
      ready.sort();
    }
  }
}

if (order.length !== entries.length) {
  const stuck = entries
    .filter((e) => !order.includes(e.dir))
    .map((e) => e.name)
    .sort();
  fail(`Circular workspace dependency detected: ${stuck.join(', ')}`);
}

for (const d of order) {
  console.log(d);
}
