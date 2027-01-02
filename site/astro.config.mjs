// @ts-check
import { existsSync, readdirSync } from 'node:fs';
import { posix as pathPosix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { satteri } from '@astrojs/markdown-satteri';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

const SITE_BASE = '/ai-rpg-engine';
const REPO_BLOB_BASE = 'https://github.com/mcp-tool-shop-org/ai-rpg-engine/blob/main';
const HANDBOOK_DIR = fileURLToPath(new URL('./src/content/docs/handbook', import.meta.url));
const REPO_ROOT_URL = new URL('../', import.meta.url);
const HANDBOOK_FILES = new Set(
  readdirSync(HANDBOOK_DIR).filter((name) => name.endsWith('.md')),
);

/**
 * Rewrite canonical GitHub-relative markdown links in mirrored handbook chapters
 * so they resolve cleanly on GitHub Pages without modifying the mirrored bodies
 * checked by `docs/check-docs-integrity.mjs`. Only rewrites links whose target
 * exists on disk so broken references remain detectable by `verify-site.mjs`.
 *
 * @param {string | undefined} url
 * @returns {string | undefined}
 */
function rewriteHandbookLink(url) {
  if (
    !url ||
    url.startsWith('#') ||
    url.startsWith('/') ||
    /^(?:[a-z][a-z0-9+.-]*:)/i.test(url)
  ) {
    return undefined;
  }
  const hashIdx = url.indexOf('#');
  const rawPath = hashIdx === -1 ? url : url.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx);
  const siblingMatch = rawPath.match(/^(?:\.\/)?([^/]+)\.md$/);
  if (siblingMatch) {
    const slug = siblingMatch[1];
    if (HANDBOOK_FILES.has(`${slug}.md`)) {
      return slug === 'index'
        ? `${SITE_BASE}/handbook/${hash}`
        : `${SITE_BASE}/handbook/${slug}/${hash}`;
    }
    return undefined;
  }
  if (rawPath.startsWith('../')) {
    const repoRel = pathPosix.normalize(pathPosix.join('docs/handbook', rawPath));
    if (!repoRel.startsWith('..') && existsSync(new URL(repoRel, REPO_ROOT_URL))) {
      return `${REPO_BLOB_BASE}/${repoRel}${hash}`;
    }
  }
  return undefined;
}

/**
 * Recursively mark Expressive Code <pre> elements as keyboard-focusable scroll regions.
 *
 * @param {unknown} node
 * @param {string} label
 */
function markPreFocusable(node, label) {
  if (!node || typeof node !== 'object') return;
  const el = /** @type {{ type?: string; tagName?: string; properties?: Record<string, unknown>; children?: unknown[] }} */ (
    node
  );
  if (el.type === 'element' && el.tagName === 'pre') {
    el.properties = el.properties ?? {};
    if (el.properties.tabIndex === undefined && el.properties.tabindex === undefined) {
      el.properties.tabindex = '0';
    }
    if (!el.properties.role) {
      el.properties.role = 'region';
    }
    if (!el.properties['aria-label'] && !el.properties.ariaLabel) {
      el.properties['aria-label'] = label;
    }
  }
  if (Array.isArray(el.children)) {
    for (const child of el.children) {
      markPreFocusable(child, label);
    }
  }
}

/** Expressive Code plugin ensuring every rendered code block is a focusable region. */
const focusableCodeBlocksPlugin = {
  name: 'focusable-code-blocks',
  hooks: {
    postprocessRenderedBlock(
      /** @type {{ codeBlock?: { meta?: string; language?: string }; renderData?: { blockAst?: unknown } }} */ context,
    ) {
      const codeBlock = context?.codeBlock;
      const metaTitle =
        typeof codeBlock?.meta === 'string'
          ? /title="([^"]+)"/.exec(codeBlock.meta)?.[1]
          : undefined;
      const language =
        typeof codeBlock?.language === 'string' && codeBlock.language.trim()
          ? codeBlock.language.trim()
          : '';
      const label = metaTitle
        ? `${metaTitle} code block`
        : language
          ? `${language} code block`
          : 'Code block';
      markPreFocusable(context?.renderData?.blockAst, label);
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/ai-rpg-engine',
  integrations: [
    starlight({
      title: 'AI RPG Engine',
      description: 'A simulation-first RPG composition engine for worlds shaped by perception, cognition, and consequence',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/ai-rpg-engine' },
      ],
      sidebar: [
        {
          label: 'Part I — Orientation',
          items: [
            'handbook',
            'handbook/01-what-ai-rpg-engine-is',
            'handbook/02-engine-philosophy',
            'handbook/03-quick-start',
            'handbook/beginners',
          ],
        },
        {
          label: 'Part II — Engine Architecture',
          collapsed: true,
          items: [
            'handbook/04-simulation-core',
            'handbook/05-event-system',
            'handbook/06-modules',
            'handbook/07-rulesets',
          ],
        },
        {
          label: 'Part III — Simulation Systems',
          collapsed: true,
          items: [
            'handbook/08-ai-cognition',
            'handbook/09-perception-layers',
            'handbook/10-environment-simulation',
            'handbook/11-progression-system',
            'handbook/12-narrative-authority',
          ],
        },
        {
          label: 'Part IV — Authoring Games',
          collapsed: true,
          items: [
            'handbook/13-content-files',
            'handbook/14-rooms-and-zones',
            'handbook/15-entities',
            'handbook/16-dialogue-trees',
            'handbook/17-items-and-status-effects',
          ],
        },
        {
          label: 'Part V — Building Modules',
          collapsed: true,
          items: [
            'handbook/18-writing-a-module',
            'handbook/19-testing-modules',
          ],
        },
        {
          label: 'Part VI — Starter Examples',
          collapsed: true,
          items: [
            'handbook/20-chapel-threshold',
            'handbook/21-neon-lockbox',
            'handbook/22-gaslight-detective',
            'handbook/23-black-flag-requiem',
            'handbook/24-ashfall-dead',
            'handbook/25-dust-devils-bargain',
            'handbook/26-signal-loss',
            'handbook/44-crimson-court',
            'handbook/45-iron-colosseum',
            'handbook/46-jade-veil',
            'handbook/62-salt-road-ledger',
            'handbook/67-hue-and-cry',
          ],
        },
        {
          label: 'Part VII — Character Systems',
          collapsed: true,
          items: [
            'handbook/27-character-creation',
            'handbook/28-asset-registry',
            'handbook/29-image-generation',
            'handbook/30-equipment',
            'handbook/31-character-profiles',
          ],
        },
        {
          label: 'Part VIII — Debugging & Tools',
          collapsed: true,
          items: [
            'handbook/32-save-files',
            'handbook/33-deterministic-replay',
            'handbook/34-observability',
          ],
        },
        {
          label: 'Part IX — Live Systems',
          collapsed: true,
          items: [
            'handbook/35-planned-systems',
            'handbook/36-ai-worldbuilding',
            'handbook/37-npc-agency',
            'handbook/38-district-life',
            'handbook/39-companions',
            'handbook/40-economy-trade',
            'handbook/41-crafting-salvage',
            'handbook/42-quest-webs',
            'handbook/42a-social-leverage-opportunities',
            'handbook/43-endgames',
          ],
        },
        {
          label: 'Part X — Combat Reference',
          collapsed: true,
          items: [
            'handbook/47-combat-system',
            'handbook/48-abilities-system',
            'handbook/49-combat-tactics',
            'handbook/49a-combat-overview',
            'handbook/50-combat-states',
            'handbook/51-zone-positioning',
            'handbook/52-defeat-flow',
            'handbook/53-precision-vs-force',
            'handbook/54-companion-interception',
            'handbook/55-combat-pack-guide',
            'handbook/56-tuning-philosophy',
          ],
        },
        {
          label: 'Part XI — Composition',
          collapsed: true,
          items: [
            'handbook/57-composition-guide',
            'handbook/58-create-your-own-starter',
            'handbook/59-plugin-profiles',
          ],
        },
        {
          label: 'Part XII — On-Ledger Play',
          collapsed: true,
          items: [
            'handbook/60-xrpl-ledger-adapter',
            'handbook/61-xrpl-nft-gear',
          ],
        },
        {
          label: 'Part XIII — Engine Practice & Hosts',
          collapsed: true,
          items: [
            'handbook/63-running-the-instrument',
            'handbook/64-lighting-a-dormant-layer',
            'handbook/65-consequences-that-leave-marks',
            'handbook/66-visual-clients',
          ],
        },
        {
          label: 'Appendices',
          collapsed: true,
          items: [
            'handbook/appendix-a-event-vocabulary',
            'handbook/appendix-b-schema-reference',
            'handbook/appendix-c-module-api',
            'handbook/appendix-d-cli-reference',
          ],
        },
      ],
      components: {
        Search: './src/components/Search.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
        MobileMenuToggle: './src/components/MobileMenuToggle.astro',
      },
      expressiveCode: {
        plugins: [focusableCodeBlocksPlugin],
      },
      customCss: ['./src/styles/starlight-custom.css'],
      // Keep Starlight's default 404 route enabled so GitHub Pages serves
      // site/dist/404.html instead of a bare host error page.
    }),
  ],
  markdown: {
    processor: satteri({
      mdastPlugins: [
        {
          name: 'handbook-links',
          link(node, ctx) {
            const rewritten = rewriteHandbookLink(node.url);
            if (rewritten) {
              ctx.setField(node, 'url', rewritten);
            }
          },
        },
      ],
    }),
  },
  vite: {
    plugins: [tailwindcss()],
  },
});
