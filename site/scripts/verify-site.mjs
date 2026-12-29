#!/usr/bin/env node
/**
 * Post-build verification gate for the AI RPG Engine Astro/Starlight site.
 *
 * Zero-dependency (Node stdlib only). Fails closed when:
 *   - site/dist is missing or empty
 *   - required entry/recovery artifacts (index.html, 404.html, handbook/index.html,
 *     favicon.svg, sitemap-index.xml, pagefind/pagefind.js) are missing or empty
 *   - any mirrored handbook chapter in site/src/content/docs/handbook/*.md failed
 *     to render an HTML route
 *   - any internal href, src, poster, or srcset reference across built HTML pages
 *     omits the /ai-rpg-engine base prefix or does not resolve to a file in dist/
 *
 * Usage:
 *   node site/scripts/verify-site.mjs
 *   node site/scripts/verify-site.mjs --dist=<dir> [--chapters-dir=<dir>|--no-chapters]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix as pathPosix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_DIST = join(SITE_DIR, 'dist');
const DEFAULT_CHAPTERS_DIR = join(SITE_DIR, 'src', 'content', 'docs', 'handbook');
const BASE_PREFIX = '/ai-rpg-engine';

const REQUIRED_FILES = [
  'index.html',
  '404.html',
  'handbook/index.html',
  'favicon.svg',
  'sitemap-index.xml',
  'pagefind/pagefind.js',
];

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|javascript:|blob:|\/\/)/i;

function parseArgs(argv) {
  let distDir = DEFAULT_DIST;
  let chaptersDir = DEFAULT_CHAPTERS_DIR;
  let checkChapters = true;

  for (const arg of argv) {
    if (arg.startsWith('--dist=')) {
      distDir = resolve(arg.slice('--dist='.length));
      // Custom fixture directories opt out of the repo handbook parity check
      // unless --chapters-dir is passed explicitly.
      if (chaptersDir === DEFAULT_CHAPTERS_DIR) checkChapters = false;
    } else if (arg.startsWith('--chapters-dir=')) {
      chaptersDir = resolve(arg.slice('--chapters-dir='.length));
      checkChapters = true;
    } else if (arg === '--no-chapters') {
      checkChapters = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { distDir, chaptersDir, checkChapters };
}

function isRegularNonEmptyFile(filePath) {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function* walkHtmlFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkHtmlFiles(full);
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      yield full;
    }
  }
}

function isTagBoundary(ch) {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function findClosingRawTag(lower, tagName, fromIndex) {
  const needle = `</${tagName}`;
  let idx = lower.indexOf(needle, fromIndex);
  while (idx !== -1) {
    let cursor = idx + needle.length;
    while (
      cursor < lower.length &&
      (lower[cursor] === ' ' || lower[cursor] === '\t' || lower[cursor] === '\n' || lower[cursor] === '\r' || lower[cursor] === '\f')
    ) {
      cursor++;
    }
    if (cursor < lower.length && lower[cursor] === '>') {
      return { start: idx, end: cursor + 1 };
    }
    idx = lower.indexOf(needle, idx + 1);
  }
  return null;
}

/**
 * Strip HTML comments and the bodies of <script>/<style> blocks using linear
 * index scanning (no HTML-filtering regexes) while keeping opening tags intact
 * so <script src="..."> is still verified.
 */
function stripNonMarkupBodies(html) {
  const lower = html.toLowerCase();
  const out = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) {
      out.push(html.slice(i, lt));
    }

    if (html.startsWith('<!--', lt)) {
      const closeComment = html.indexOf('-->', lt + 4);
      i = closeComment === -1 ? html.length : closeComment + 3;
      continue;
    }

    let rawTag = null;
    if (lower.startsWith('<script', lt) && lt + 7 < lower.length && isTagBoundary(lower[lt + 7])) {
      rawTag = 'script';
    } else if (lower.startsWith('<style', lt) && lt + 6 < lower.length && isTagBoundary(lower[lt + 6])) {
      rawTag = 'style';
    }

    if (rawTag !== null) {
      const openEnd = html.indexOf('>', lt + 1);
      if (openEnd === -1) {
        out.push(html.slice(lt));
        break;
      }
      out.push(html.slice(lt, openEnd + 1));
      const closing = findClosingRawTag(lower, rawTag, openEnd + 1);
      if (!closing) {
        break;
      }
      out.push(html.slice(closing.start, closing.end));
      i = closing.end;
      continue;
    }

    out.push('<');
    i = lt + 1;
  }

  return out.join('');
}

function extractReferences(html) {
  const cleaned = stripNonMarkupBodies(html);
  const refs = [];
  const tagRe = /<(a|link|img|script|source|iframe|video|audio)\b([^>]*)>/gi;
  const attrRe = /\b(href|src|poster|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

  for (const tagMatch of cleaned.matchAll(tagRe)) {
    const tag = tagMatch[1].toLowerCase();
    const attrs = tagMatch[2];
    for (const attrMatch of attrs.matchAll(attrRe)) {
      const attr = attrMatch[1].toLowerCase();
      const rawValue = (attrMatch[2] ?? attrMatch[3] ?? '').trim();
      if (!rawValue) {
        refs.push({ tag, attr, raw: rawValue, empty: true });
        continue;
      }
      if (attr === 'srcset') {
        for (const candidate of rawValue.split(',')) {
          const urlPart = candidate.trim().split(/\s+/)[0] ?? '';
          if (urlPart) refs.push({ tag, attr, raw: urlPart, empty: false });
        }
      } else {
        refs.push({ tag, attr, raw: rawValue, empty: false });
      }
    }
  }
  return refs;
}

function decodePathSafely(rawPath) {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return null;
  }
}

function resolveInternalTarget(distDir, relHtmlFile, rawRef) {
  const clean = rawRef.split('#')[0].split('?')[0];
  if (!clean) return { ok: true };

  let targetRel;
  if (clean.startsWith('/')) {
    if (clean === BASE_PREFIX || clean === `${BASE_PREFIX}/`) {
      targetRel = 'index.html';
    } else if (clean.startsWith(`${BASE_PREFIX}/`)) {
      targetRel = clean.slice(BASE_PREFIX.length + 1);
    } else {
      return {
        ok: false,
        reason: `root-relative path missing base prefix "${BASE_PREFIX}/"`,
      };
    }
  } else {
    const htmlDir = pathPosix.dirname(`/${relHtmlFile}`);
    const joined = pathPosix.normalize(pathPosix.join(htmlDir, clean));
    if (joined.startsWith('/..') || joined === '..' || joined.startsWith('../')) {
      return { ok: false, reason: 'relative path escapes site/dist root' };
    }
    targetRel = joined.replace(/^\/+/, '');
  }

  const decoded = decodePathSafely(targetRel);
  if (decoded === null) {
    return { ok: false, reason: 'malformed percent-encoding in path' };
  }

  const distResolved = resolve(distDir);
  const candidates =
    decoded === '' || decoded.endsWith('/')
      ? [resolve(distResolved, decoded, 'index.html')]
      : [
          resolve(distResolved, decoded),
          resolve(distResolved, decoded, 'index.html'),
          resolve(distResolved, `${decoded}.html`),
        ];

  for (const candidate of candidates) {
    const withinDist =
      candidate === distResolved || candidate.startsWith(`${distResolved}${sep}`);
    if (!withinDist) {
      return { ok: false, reason: 'resolved path escapes site/dist root' };
    }
    if (isRegularFile(candidate)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: `target "${decoded || 'index.html'}" not found in dist/` };
}

function main() {
  const { distDir, chaptersDir, checkChapters } = parseArgs(process.argv.slice(2));
  const errors = [];

  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    console.error(`ERROR: dist directory does not exist: ${distDir}`);
    process.exitCode = 1;
    return;
  }

  for (const reqFile of REQUIRED_FILES) {
    const full = join(distDir, reqFile);
    if (!isRegularNonEmptyFile(full)) {
      errors.push(`missing or empty required artifact: ${reqFile}`);
    } else {
      console.log(`ok    dist/${reqFile}`);
    }
  }

  if (checkChapters && existsSync(chaptersDir)) {
    const chapters = readdirSync(chaptersDir)
      .filter((name) => name.endsWith('.md'))
      .sort();
    let missingChapters = 0;
    for (const file of chapters) {
      const slug = file.slice(0, -3);
      const expectedHtml =
        slug === 'index' ? 'handbook/index.html' : `handbook/${slug}/index.html`;
      if (!isRegularNonEmptyFile(join(distDir, expectedHtml))) {
        errors.push(`missing rendered handbook chapter: ${expectedHtml} (from ${file})`);
        missingChapters++;
      }
    }
    if (missingChapters === 0) {
      console.log(`ok    ${chapters.length}/${chapters.length} handbook chapter routes rendered`);
    }
  }

  const htmlFiles = [...walkHtmlFiles(distDir)].sort();
  if (htmlFiles.length === 0) {
    errors.push('no HTML files found under dist/');
  }

  let basePrefixHits = 0;
  let internalRefsChecked = 0;
  let imageRefsChecked = 0;

  for (const htmlPath of htmlFiles) {
    const relHtml = relative(distDir, htmlPath).replace(/\\/g, '/');
    const html = readFileSync(htmlPath, 'utf8');
    if (html.includes(`${BASE_PREFIX}/`)) {
      basePrefixHits++;
    }
    if (!/<html\b/i.test(html)) {
      errors.push(`${relHtml}: missing <html> root element`);
    }

    for (const ref of extractReferences(html)) {
      if (ref.empty) {
        if (ref.tag === 'img') {
          errors.push(`${relHtml}: <img ${ref.attr}=""> has empty source`);
        }
        continue;
      }
      if (ref.raw.startsWith('#') || EXTERNAL_SCHEME_RE.test(ref.raw)) {
        continue;
      }
      internalRefsChecked++;
      if (ref.tag === 'img') {
        imageRefsChecked++;
      }
      const res = resolveInternalTarget(distDir, relHtml, ref.raw);
      if (!res.ok) {
        const kind = ref.tag === 'img' ? 'broken image' : `broken <${ref.tag} ${ref.attr}>`;
        errors.push(`${relHtml}: ${kind} "${ref.raw}" (${res.reason})`);
      }
    }
  }

  if (htmlFiles.length > 0 && basePrefixHits === 0) {
    errors.push(
      `built HTML does not reference base prefix "${BASE_PREFIX}/" (${htmlFiles.length} HTML file(s) scanned)`,
    );
  }

  if (errors.length > 0) {
    console.error(`\nFAIL: site verification found ${errors.length} error(s):`);
    for (const err of errors.slice(0, 50)) {
      console.error(`  - ${err}`);
    }
    if (errors.length > 50) {
      console.error(`  ... and ${errors.length - 50} more`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `ok    ${htmlFiles.length} HTML page(s), ${internalRefsChecked} internal link/asset ref(s) (${imageRefsChecked} image ref(s)), ${basePrefixHits}/${htmlFiles.length} with ${BASE_PREFIX}/`,
  );
  console.log('site verification passed');
}

main();
