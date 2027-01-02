// SPDX-License-Identifier: MIT

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = join(ROOT, 'site');
const DIST_DIR = join(SITE_DIR, 'dist');

function readSiteFile(relPath: string): string {
  return readFileSync(join(SITE_DIR, relPath), 'utf8');
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const intVal = Number.parseInt(clean, 16);
  const channels = [(intVal >> 16) & 255, (intVal >> 8) & 255, intVal & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  const r = channels[0] ?? 0;
  const g = channels[1] ?? 0;
  const b = channels[2] ?? 0;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCustomProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const key = match[1];
    const value = match[2];
    if (key && value) {
      props[key] = value.trim();
    }
  }
  return props;
}

function resolveColor(token: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 8) throw new Error(`Circular CSS var reference for "${token}"`);
  const val = vars[token];
  if (!val) throw new Error(`Missing CSS custom property "${token}"`);
  if (/^#[0-9a-fA-F]{6}$/.test(val)) return val;
  const varMatch = /^var\((--[a-z0-9-]+)\)$/i.exec(val);
  if (varMatch && varMatch[1]) return resolveColor(varMatch[1], vars, depth + 1);
  throw new Error(`Unsupported color value "${val}" for "${token}"`);
}

function extractRuleBlock(css: string, selectorStart: string): string {
  const idx = css.indexOf(selectorStart);
  if (idx === -1) throw new Error(`Selector "${selectorStart}" not found`);
  const openBrace = css.indexOf('{', idx);
  if (openBrace === -1) throw new Error(`Opening brace missing for "${selectorStart}"`);
  const closeBrace = css.indexOf('}', openBrace + 1);
  if (closeBrace === -1) throw new Error(`Closing brace missing for "${selectorStart}"`);
  return css.slice(openBrace + 1, closeBrace);
}

function collectHtmlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...collectHtmlFiles(full));
    } else if (entry.endsWith('.html')) {
      files.push(full);
    }
  }
  return files;
}

function findOpeningTags(html: string, tagName: string): string[] {
  const tags: string[] = [];
  const lower = html.toLowerCase();
  const needle = `<${tagName.toLowerCase()}`;
  let cursor = 0;

  while (cursor < html.length) {
    const start = lower.indexOf(needle, cursor);
    if (start === -1) break;
    const after = lower[start + needle.length];
    if (
      after !== '>' &&
      after !== ' ' &&
      after !== '\n' &&
      after !== '\t' &&
      after !== '\r' &&
      after !== '/'
    ) {
      cursor = start + needle.length;
      continue;
    }
    const end = html.indexOf('>', start);
    if (end === -1) break;
    tags.push(html.slice(start, end + 1));
    cursor = end + 1;
  }
  return tags;
}

function getAttr(tag: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = re.exec(tag);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function hasBooleanAttr(tag: string, attrName: string): boolean {
  const re = new RegExp(`(?:^|\\s)${attrName}(?=[\\s=/>])`, 'i');
  return re.test(tag);
}

describe('site WCAG 2.2 AA palette & contrast ratios', () => {
  const globalCss = readSiteFile('src/styles/global.css');
  const starlightCss = readSiteFile('src/styles/starlight-custom.css');

  it('scopes Starlight dark tokens strictly away from light mode (no bare :root block)', () => {
    expect(starlightCss).not.toMatch(/(^|\n)\s*:root\s*\{/);
    expect(starlightCss).toContain(":root:not([data-theme='light'])");
    expect(starlightCss).toContain(":root[data-theme='light']");
    expect(starlightCss).toContain("[data-theme='light'] ::backdrop");
  });

  it('meets WCAG 2.2 SC 1.4.11 contrast (>= 3.0:1) for global border tokens on dark and light surfaces', () => {
    const themeBlock = extractRuleBlock(globalCss, '@theme');
    const vars = parseCustomProps(themeBlock);
    const edge = resolveColor('--color-edge', vars);
    const edgeInteractive = resolveColor('--color-edge-interactive', vars);

    for (const bg of ['#09090b', '#18181b', '#ffffff', '#f4f4f5']) {
      expect(contrastRatio(edge, bg), `--color-edge (${edge}) on ${bg}`).toBeGreaterThanOrEqual(3.0);
      expect(
        contrastRatio(edgeInteractive, bg),
        `--color-edge-interactive (${edgeInteractive}) on ${bg}`,
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('meets WCAG 2.2 AA contrast for Starlight dark mode palette, borders, and focus tokens', () => {
    const darkBlock = extractRuleBlock(starlightCss, ":root:not([data-theme='light'])");
    const vars = parseCustomProps(darkBlock);
    const textTokens = [
      '--sl-color-white',
      '--sl-color-gray-1',
      '--sl-color-gray-2',
      '--sl-color-gray-3',
      '--sl-color-text',
      '--sl-color-text-accent',
      '--sl-color-accent',
      '--sl-color-accent-high',
    ];

    for (const token of textTokens) {
      const hex = resolveColor(token, vars);
      expect(contrastRatio(hex, '#09090b'), `${token} (${hex}) on #09090b`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hex, '#18181b'), `${token} (${hex}) on #18181b`).toBeGreaterThanOrEqual(4.5);
    }

    const invert = resolveColor('--sl-color-text-invert', vars);
    const bgAccent = resolveColor('--sl-color-bg-accent', vars);
    expect(contrastRatio(invert, bgAccent), 'dark text-invert on bg-accent').toBeGreaterThanOrEqual(4.5);

    for (const token of ['--sl-color-hairline', '--ec-brdCol', '--ec-focusBrd']) {
      const hex = resolveColor(token, vars);
      expect(contrastRatio(hex, '#09090b'), `${token} (${hex}) on #09090b`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(hex, '#18181b'), `${token} (${hex}) on #18181b`).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('meets WCAG 2.2 AA contrast for Starlight light mode palette, borders, and focus tokens', () => {
    const lightBlock = extractRuleBlock(starlightCss, ":root[data-theme='light']");
    const vars = parseCustomProps(lightBlock);
    const textTokens = [
      '--sl-color-white',
      '--sl-color-gray-1',
      '--sl-color-gray-2',
      '--sl-color-gray-3',
      '--sl-color-text',
      '--sl-color-text-accent',
      '--sl-color-accent',
      '--sl-color-accent-high',
    ];

    for (const token of textTokens) {
      const hex = resolveColor(token, vars);
      expect(contrastRatio(hex, '#ffffff'), `${token} (${hex}) on #ffffff`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hex, '#f4f4f5'), `${token} (${hex}) on #f4f4f5`).toBeGreaterThanOrEqual(4.5);
    }

    const invert = resolveColor('--sl-color-text-invert', vars);
    const bgAccent = resolveColor('--sl-color-bg-accent', vars);
    expect(contrastRatio(invert, bgAccent), 'light text-invert on bg-accent').toBeGreaterThanOrEqual(4.5);

    for (const token of ['--sl-color-hairline', '--ec-brdCol', '--ec-focusBrd']) {
      const hex = resolveColor(token, vars);
      expect(contrastRatio(hex, '#ffffff'), `${token} (${hex}) on #ffffff`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(hex, '#f4f4f5'), `${token} (${hex}) on #f4f4f5`).toBeGreaterThanOrEqual(3.0);
    }
  });
});

describe('site accessibility CSS, config & component wiring', () => {
  it('wires Search, MarkdownContent, MobileMenuToggle, and focusableCodeBlocksPlugin in astro.config.mjs', () => {
    const config = readSiteFile('astro.config.mjs');
    expect(config).toContain("Search: './src/components/Search.astro'");
    expect(config).toContain("MarkdownContent: './src/components/MarkdownContent.astro'");
    expect(config).toContain("MobileMenuToggle: './src/components/MobileMenuToggle.astro'");
    expect(config).toContain('focusableCodeBlocksPlugin');
  });

  it('adds SC 1.4.10 reflow, SC 2.5.8 24px targets, and focus-visible rules in global.css and starlight-custom.css', () => {
    const globalCss = readSiteFile('src/styles/global.css');
    expect(globalCss).toContain('overflow-x: clip');
    expect(globalCss).toContain('min-width: 0');
    expect(globalCss).toContain('flex-wrap: wrap');
    expect(globalCss).toContain('overflow-wrap: anywhere');
    expect(globalCss).toContain('min-height: 24px');
    expect(globalCss).toContain('min-width: 24px');
    expect(globalCss).toContain('pre:focus-visible');

    const starlightCss = readSiteFile('src/styles/starlight-custom.css');
    expect(starlightCss).toContain('overflow-x: clip');
    expect(starlightCss).toContain('.sl-table-scroll');
    expect(starlightCss).toContain('pre:focus-visible');
    expect(starlightCss).toContain('--ec-focusBrd');
    expect(starlightCss).toContain('min-height: 24px');
    expect(starlightCss).toContain('min-width: 24px');
  });

  it('wires polite live region, aria-hidden kbd, hairline borders, and placeholder contrast in Search.astro', () => {
    const search = readSiteFile('src/components/Search.astro');
    expect(search).toContain("import { Icon } from '@astrojs/starlight/components';");
    expect(search).toContain('<kbd class="sl-hidden md:sl-flex" style="display: none" aria-hidden="true">');
    expect(search).toContain('border: 1px solid var(--sl-color-hairline);');
    expect(search).toContain('--pagefind-ui-border: var(--sl-color-hairline);');
    expect(search).not.toContain('border: 1px solid var(--sl-color-gray-5);');
    expect(search).not.toContain('--pagefind-ui-border: var(--sl-color-gray-5);');

    expect(search).toContain('class="sl-search-status"');
    expect(search).toContain('role="status"');
    expect(search).toContain('aria-live="polite"');
    expect(search).toContain('aria-atomic="true"');
    expect(search).toContain('data-search-status');
    expect(search).toContain("this.querySelector<HTMLElement>('[data-search-status]')");
    expect(search).toContain("if (statusRegion) statusRegion.textContent = '';");
    expect(search).toContain('.pagefind-ui__message');
    expect(search).toContain('new MutationObserver(syncSearchStatus)');
    expect(search).toContain('.sl-search-status {');

    const placeholderBlock = extractRuleBlock(
      search,
      '#starlight__search .pagefind-ui__search-input::placeholder',
    );
    expect(placeholderBlock).toContain('color: var(--sl-color-gray-3);');
    expect(placeholderBlock).toContain('opacity: 1;');
  });

  it('updates aria-expanded on the button itself in MobileMenuToggle.astro', () => {
    const toggle = readSiteFile('src/components/MobileMenuToggle.astro');
    expect(toggle).toContain("this.btn.setAttribute('aria-expanded', String(expanded))");
    expect(toggle).not.toContain("this.setAttribute('aria-expanded'");
  });

  it('wraps Markdown tables and deduplicates pre region labels in MarkdownContent.astro', () => {
    const mdContent = readSiteFile('src/components/MarkdownContent.astro');
    expect(mdContent).toContain('class="sl-table-scroll" tabindex="0" role="region"');
    expect(mdContent).toContain('dedupePreRegionLabels');
  });

  it('adds copy status live region, table header scope, and focusable regions in index.astro', () => {
    const index = readSiteFile('src/pages/index.astro');
    expect(index).toContain('data-copy-status');
    expect(index).toContain('role="status"');
    expect(index).toContain('aria-live="polite"');
    expect(index).toContain('scope="col"');
    expect(index).toContain('aria-label="Sample terminal session"');
  });
});

const SKIP_BUILT_HTML = !existsSync(DIST_DIR) && process.env.AI_RPG_REQUIRE_SITE_DIST !== '1';

describe.skipIf(SKIP_BUILT_HTML)('built site HTML accessibility assertions', () => {
  const htmlFiles = existsSync(DIST_DIR) ? collectHtmlFiles(DIST_DIR) : [];

  it('builds landing page and handbook pages', () => {
    expect(htmlFiles.length).toBeGreaterThanOrEqual(2);
  });

  it('renders polite search status live region, aria-hidden shortcut, and wrapped tables on handbook pages', () => {
    const handbookPages = htmlFiles.filter((file) => file.includes(join('dist', 'handbook')));
    expect(handbookPages.length).toBeGreaterThanOrEqual(1);

    for (const page of handbookPages) {
      const html = readFileSync(page, 'utf8');

      const shortcutKbds = findOpeningTags(html, 'kbd').filter((tag) =>
        tag.includes('sl-hidden md:sl-flex'),
      );
      expect(shortcutKbds.length, `search kbd present in ${page}`).toBeGreaterThanOrEqual(1);
      for (const kbd of shortcutKbds) {
        expect(getAttr(kbd, 'aria-hidden'), `aria-hidden on ${kbd}`).toBe('true');
      }

      const statusRegions = findOpeningTags(html, 'div').filter((tag) =>
        hasBooleanAttr(tag, 'data-search-status'),
      );
      expect(statusRegions.length, `[data-search-status] present in ${page}`).toBe(1);
      const statusTag = statusRegions[0];
      expect(statusTag).toBeDefined();
      if (statusTag) {
        expect(getAttr(statusTag, 'role'), `role on ${statusTag} in ${page}`).toBe('status');
        expect(getAttr(statusTag, 'aria-live'), `aria-live on ${statusTag} in ${page}`).toBe('polite');
        expect(getAttr(statusTag, 'aria-atomic'), `aria-atomic on ${statusTag} in ${page}`).toBe('true');
      }

      const tableCount = findOpeningTags(html, 'table').length;
      const scrollWrappers = findOpeningTags(html, 'div').filter((tag) =>
        (getAttr(tag, 'class') ?? '').split(/\s+/).includes('sl-table-scroll'),
      );
      expect(scrollWrappers.length, `table scroll wrappers in ${page}`).toBe(tableCount);
      for (const wrapper of scrollWrappers) {
        expect(getAttr(wrapper, 'tabindex')).toBe('0');
        expect(getAttr(wrapper, 'role')).toBe('region');
        expect((getAttr(wrapper, 'aria-label') ?? '').trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('gives every <pre> a focusable region and unique region labels per page', () => {
    for (const page of htmlFiles) {
      const html = readFileSync(page, 'utf8');
      const pres = findOpeningTags(html, 'pre');
      for (const pre of pres) {
        expect(getAttr(pre, 'tabindex'), `tabindex on ${pre} in ${page}`).toBe('0');
        expect(getAttr(pre, 'role'), `role on ${pre} in ${page}`).toBe('region');
        expect((getAttr(pre, 'aria-label') ?? '').trim().length, `aria-label on ${pre} in ${page}`).toBeGreaterThan(0);
      }

      const regionLabels: string[] = [];
      for (const tagName of ['div', 'pre', 'section']) {
        for (const tag of findOpeningTags(html, tagName)) {
          if (getAttr(tag, 'role') === 'region') {
            const label = getAttr(tag, 'aria-label');
            if (label) regionLabels.push(label);
          }
        }
      }
      expect(
        new Set(regionLabels).size,
        `duplicate region labels in ${page}: ${regionLabels.join(', ')}`,
      ).toBe(regionLabels.length);
    }
  });

  it('renders copy status live region on the landing page', () => {
    const landingPath = join(DIST_DIR, 'index.html');
    expect(existsSync(landingPath)).toBe(true);
    const html = readFileSync(landingPath, 'utf8');
    const copyStatuses = findOpeningTags(html, 'div').filter((tag) =>
      hasBooleanAttr(tag, 'data-copy-status'),
    );
    expect(copyStatuses.length).toBe(1);
    const tag = copyStatuses[0];
    expect(tag).toBeDefined();
    if (tag) {
      expect(getAttr(tag, 'role')).toBe('status');
      expect(getAttr(tag, 'aria-live')).toBe('polite');
      expect(getAttr(tag, 'aria-atomic')).toBe('true');
    }
  });
});
