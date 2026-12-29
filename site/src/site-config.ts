import type { DefaultSiteConfig } from '@mcptoolshop/site-theme';

export interface CapabilityCard {
  category: 'Core' | 'Combat' | 'Tooling';
  title: string;
  desc: string;
}

export interface ModuleEntry {
  name: string;
  pkg: string;
  description: string;
  handbookPath: string;
}

export interface ModuleGroup {
  id: string;
  title: string;
  summary: string;
  modules: ModuleEntry[];
}

export interface SecondaryCallout {
  eyebrow: string;
  title: string;
  desc: string;
  href: string;
  ctaLabel: string;
}

export const primaryCapabilities: CapabilityCard[] = [
  {
    category: 'Core',
    title: 'Deterministic Simulation',
    desc: 'Tick-based engine with world state, events, perception, cognition, faction beliefs, rumor propagation, and seeded RNG. Every run can be replayed exactly.',
  },
  {
    category: 'Core',
    title: '30+ Built-In Modules',
    desc: 'Combat, tactics, engagement, abilities, status, dialogue, cognition, perception, factions, rumors, districts, progression, environment, and more. All composable, all deterministic.',
  },
  {
    category: 'Core',
    title: 'Genre-Agnostic',
    desc: 'Same core runs dark fantasy, cyberpunk, detective noir, or any setting. 12 starter worlds show composition patterns to learn from and remix. Genre belongs to content packs, not the engine.',
  },
  {
    category: 'Combat',
    title: 'Six-Pillar Combat',
    desc: 'Guard, brace, engagement, interception, precision-vs-force dimensions, and AI tactics. Party ally-targeting, status effects, and DoT/HoT. Stats shape every formula. buildCombatStack wires it in ~7 lines.',
  },
  {
    category: 'Combat',
    title: 'Plug-in Profiles',
    desc: 'Per-entity rule resolution: a might fighter and a will mystic resolve combat in one fight, each reading stats through its own mapping. 10 starter-derived templates and a profile CLI command.',
  },
  {
    category: 'Combat',
    title: 'Replay Analysis',
    desc: 'Structured findings explain why events happened, where mechanics break down, and which systems create instability. Analysis feeds directly into tuning.',
  },
  {
    category: 'Tooling',
    title: 'Experiment-Driven Balancing',
    desc: 'Run batches of simulations across seeds. Detect variance, sweep parameters, compare tuned vs baseline. Turn world design into a testable process.',
  },
  {
    category: 'Tooling',
    title: 'AI-Assisted Worldbuilding',
    desc: 'An optional design studio (install @ai-rpg-engine/ollama, run `ai chat`) scaffolds content, critiques designs, and analyzes balance against a local Ollama model — or use it as a library. AI suggests — you decide.',
  },
  {
    category: 'Tooling',
    title: 'Visual Clients & Sidecar',
    desc: 'Drive Godot 4, Web, or neural room stages over @ai-rpg-engine/sidecar JSON-RPC 2.0 (stdio or localhost TCP) with canonical state digests, incremental patches, and felt narration plans.',
  },
];

export const optionalLedgerCallout: SecondaryCallout = {
  eyebrow: 'Optional Add-On · @ai-rpg-engine/ledger-adapter',
  title: 'Optional On-Ledger Play',
  desc: 'An opt-in adapter backs coin and tradeable items with real XRPL testnet tokens, settled at checkpoints via XLS-85 token escrow — entirely outside the deterministic core, which never imports it. A run is byte-identical with or without it, and on-chain reconciliation is a genuine external verifier of the economy.',
  href: 'handbook/60-xrpl-ledger-adapter/',
  ctaLabel: 'Read Chapter 60 — XRPL Ledger Adapter',
};

export const terminalSessionPreview = {
  command: 'ai-rpg-engine run',
  lines: [
    'AI RPG Engine v4.3.0 — 12 Starter Worlds Ready (seed: 42)',
    '▶ Selected: The Chapel Threshold (Dark Fantasy)',
    '',
    '── Chapel Entrance · Dusk ───────────────────────────────',
    'Cracked stone steps lead to weathered oak doors.',
    'A hooded pilgrim watches the lantern gutter in the wind.',
    '',
    '  [1] speak pilgrim   [2] inspect altar   [3] move nave',
    '> ',
  ],
};

export const moduleGroups: ModuleGroup[] = [
  {
    id: 'combat-stack',
    title: 'Combat Stack',
    summary: 'Tactical formulas, positioning, morale cascades, and traced balance reviews.',
    modules: [
      { name: 'combat-core', pkg: '@ai-rpg-engine/modules/combat', description: 'Hit/damage formulas, guard, defeat, stat-mapped combat', handbookPath: 'handbook/47-combat-system/' },
      { name: 'combat-tactics', pkg: '@ai-rpg-engine/modules/combat', description: 'Brace and reposition actions with AI scoring', handbookPath: 'handbook/49-combat-tactics/' },
      { name: 'combat-states', pkg: '@ai-rpg-engine/modules/combat', description: 'Guarded, off-balance, exposed, fleeing — with narration', handbookPath: 'handbook/50-combat-states/' },
      { name: 'combat-intent', pkg: '@ai-rpg-engine/modules/combat', description: 'AI action selection with 8 tactical intents and pack biases', handbookPath: 'handbook/47-combat-system/' },
      { name: 'combat-resources', pkg: '@ai-rpg-engine/modules/combat', description: 'Stamina costs, resource gains/drains, AI resource awareness', handbookPath: 'handbook/55-combat-pack-guide/' },
      { name: 'combat-roles', pkg: '@ai-rpg-engine/modules/combat', description: 'Boss phases, role templates, encounter builders', handbookPath: 'handbook/47-combat-system/' },
      { name: 'engagement-core', pkg: '@ai-rpg-engine/modules/combat', description: 'Engaged/protected/backline/isolated zones, frontline collapse', handbookPath: 'handbook/51-zone-positioning/' },
      { name: 'defeat-flow', pkg: '@ai-rpg-engine/modules/combat', description: 'Morale cascades, flee/surrender thresholds, defeat narration', handbookPath: 'handbook/52-defeat-flow/' },
      { name: 'combat-recovery', pkg: '@ai-rpg-engine/modules/combat', description: 'Post-combat HP/morale/resource restoration', handbookPath: 'handbook/47-combat-system/' },
      { name: 'combat-review', pkg: '@ai-rpg-engine/modules/combat', description: 'Traced formula explanations for balance analysis', handbookPath: 'handbook/56-tuning-philosophy/' },
    ],
  },
  {
    id: 'world-narrative',
    title: 'World & Narrative',
    summary: 'Dialogue graphs, abilities, inventory, zone traversal, hazards, and progression.',
    modules: [
      { name: 'dialogue-core', pkg: '@ai-rpg-engine/modules/dialogue', description: 'Graph-based dialogue trees with conditions', handbookPath: 'handbook/16-dialogue-trees/' },
      { name: 'ability-core', pkg: '@ai-rpg-engine/modules/abilities', description: 'Abilities with cooldowns, costs, targeting, and AI intent', handbookPath: 'handbook/48-abilities-system/' },
      { name: 'ability-effects', pkg: '@ai-rpg-engine/modules/abilities', description: 'Status application, healing, damage, stat modification', handbookPath: 'handbook/48-abilities-system/' },
      { name: 'inventory-core', pkg: '@ai-rpg-engine/modules/inventory', description: 'Items, equipment, use/equip/unequip', handbookPath: 'handbook/17-items-and-status-effects/' },
      { name: 'traversal-core', pkg: '@ai-rpg-engine/modules/traversal', description: 'Zone movement and exit validation', handbookPath: 'handbook/14-rooms-and-zones/' },
      { name: 'status-core', pkg: '@ai-rpg-engine/modules/status', description: 'Status effects with duration and stacking', handbookPath: 'handbook/17-items-and-status-effects/' },
      { name: 'environment-core', pkg: '@ai-rpg-engine/modules/districts', description: 'Dynamic zone properties, hazards, decay', handbookPath: 'handbook/10-environment-simulation/' },
      { name: 'progression-core', pkg: '@ai-rpg-engine/modules/progression', description: 'Currency-based advancement, skill trees', handbookPath: 'handbook/11-progression-system/' },
    ],
  },
  {
    id: 'cognition-living',
    title: 'Cognition & Living Systems',
    summary: 'Sensory perception, beliefs, unreliable narration, factions, rumors, and districts.',
    modules: [
      { name: 'cognition-core', pkg: '@ai-rpg-engine/modules/cognition', description: 'AI beliefs, intent, morale, memory', handbookPath: 'handbook/08-ai-cognition/' },
      { name: 'perception-filter', pkg: '@ai-rpg-engine/modules/cognition', description: 'Sensory channels, clarity, cross-zone hearing', handbookPath: 'handbook/09-perception-layers/' },
      { name: 'narrative-authority', pkg: '@ai-rpg-engine/modules/dialogue', description: 'Truth vs presentation, concealment, distortion', handbookPath: 'handbook/12-narrative-authority/' },
      { name: 'faction-cognition', pkg: '@ai-rpg-engine/modules/cognition', description: 'Faction beliefs, trust, inter-faction knowledge', handbookPath: 'handbook/37-npc-agency/' },
      { name: 'rumor-propagation', pkg: '@ai-rpg-engine/modules/cognition', description: 'Information spread with confidence decay', handbookPath: 'handbook/37-npc-agency/' },
      { name: 'district-core', pkg: '@ai-rpg-engine/modules/districts', description: 'Spatial memory, zone metrics, alert thresholds', handbookPath: 'handbook/38-district-life/' },
    ],
  },
  {
    id: 'diagnostics',
    title: 'Diagnostics & Provenance',
    summary: 'Belief provenance traces, observer divergence tracking, and runtime inspection.',
    modules: [
      { name: 'belief-provenance', pkg: '@ai-rpg-engine/modules/cognition', description: 'Trace reconstruction across perception/cognition/rumor', handbookPath: 'handbook/34-observability/' },
      { name: 'observer-presentation', pkg: '@ai-rpg-engine/modules/cognition', description: 'Per-observer event filtering, divergence tracking', handbookPath: 'handbook/12-narrative-authority/' },
      { name: 'simulation-inspector', pkg: '@ai-rpg-engine/modules/inspector', description: 'Runtime inspection, health checks, diagnostics', handbookPath: 'handbook/34-observability/' },
    ],
  },
];

export const config: DefaultSiteConfig = {
  title: 'AI RPG Engine',
  description: 'Simulation-native toolkit for building, analyzing, and balancing RPG worlds',
  logoBadge: 'AR',
  brandName: 'AI RPG Engine',
  repoUrl: 'https://github.com/mcp-tool-shop-org/ai-rpg-engine',
  npmUrl: 'https://www.npmjs.com/package/@ai-rpg-engine/cli',
  footerText:
    'MIT Licensed — built by <a href="https://github.com/mcp-tool-shop-org" class="rounded-sm text-muted underline hover:text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface">mcp-tool-shop-org</a> · <a href="handbook/" class="rounded-sm text-muted underline hover:text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface">Handbook</a>',

  hero: {
    badge: 'v4.3.0',
    headline: 'AI RPG Engine',
    headlineAccent: 'Build worlds. Simulate them. Improve them.',
    description: 'A TypeScript toolkit for deterministic RPG simulation: a composable module runtime, six-pillar tactical combat, and an optional AI-assisted design library. Every run replays exactly.',
    primaryCta: { href: '#usage', label: 'Get started' },
    secondaryCta: { href: 'handbook/', label: 'Read the Handbook' },
    previews: [
      { label: 'Install', code: 'npm install -g @ai-rpg-engine/cli' },
      { label: 'Play', code: 'ai-rpg-engine run' },
      { label: 'Scaffold', code: 'ai-rpg-engine create-starter my-world' },
    ],
  },

  sections: [
    {
      kind: 'features',
      id: 'features',
      title: 'Core Capabilities',
      subtitle: 'What makes AI RPG Engine different.',
      features: primaryCapabilities.map(({ title, desc }) => ({ title, desc })),
    },
    {
      kind: 'code-cards',
      id: 'usage',
      title: 'Quick Start',
      cards: [
        {
          title: 'Install',
          code: 'npm install -g @ai-rpg-engine/cli',
        },
        {
          title: 'Play a starter',
          code: `ai-rpg-engine run`,
        },
        {
          title: 'Scaffold your own world',
          code: `ai-rpg-engine create-starter my-world\nai-rpg-engine scaffold zone town-square`,
        },
        {
          title: 'Validate content',
          code: `ai-rpg-engine validate my-world/content.json`,
        },
      ],
    },
    {
      kind: 'data-table',
      id: 'modules',
      title: 'Built-In Modules',
      subtitle: '30+ composable simulation modules — grouped by subsystem with @ai-rpg-engine/* package paths.',
      columns: ['Module', 'Package', 'Description'],
      rows: moduleGroups.flatMap((g) => g.modules.map((m) => [m.name, m.pkg, m.description])),
    },
    {
      kind: 'code-cards',
      id: 'ai-authoring',
      title: 'Design Workflow',
      cards: [
        {
          title: 'Author with the CLI',
          code: `ai-rpg-engine create-starter my-world\nai-rpg-engine scaffold quest rescue-the-smith`,
        },
        {
          title: 'Generate with the AI library',
          code: `import { createClient, createLocationPack } from '@ai-rpg-engine/ollama';\n\nconst client = createClient();\nconst pack = await createLocationPack(client, {\n  theme: 'abandoned mine',\n  factions: ['miners_guild', 'deep_crawlers'],\n});`,
        },
        {
          title: 'Validate & explain',
          code: `ai-rpg-engine validate my-world/content.json\n# or programmatically: explainValidationError(client, err)`,
        },
        {
          title: 'Simulate & replay',
          code: `ai-rpg-engine run\nai-rpg-engine replay --replay   # deterministic re-simulation`,
        },
      ],
    },
  ],
};
