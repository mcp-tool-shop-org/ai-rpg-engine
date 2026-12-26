import type { SiteConfig } from '@mcptoolshop/site-theme';

export const config: SiteConfig = {
  title: 'AI RPG Engine',
  description: 'Simulation-native toolkit for building, analyzing, and balancing RPG worlds',
  logoBadge: 'AR',
  brandName: 'AI RPG Engine',
  repoUrl: 'https://github.com/mcp-tool-shop-org/ai-rpg-engine',
  npmUrl: 'https://www.npmjs.com/package/@ai-rpg-engine/cli',
  footerText: 'MIT Licensed — built by <a href="https://github.com/mcp-tool-shop-org" style="color:var(--color-muted);text-decoration:underline">mcp-tool-shop-org</a>',

  hero: {
    badge: 'v4.2.0',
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
      features: [
        {
          title: 'Deterministic Simulation',
          desc: 'Tick-based engine with world state, events, perception, cognition, faction beliefs, rumor propagation, and seeded RNG. Every run can be replayed exactly.',
        },
        {
          title: 'AI-Assisted Worldbuilding',
          desc: 'An optional design studio (install @ai-rpg-engine/ollama, run `ai chat`) scaffolds content, critiques designs, and analyzes balance against a local Ollama model — or use it as a library. AI suggests — you decide.',
        },
        {
          title: 'Replay Analysis',
          desc: 'Structured findings explain why events happened, where mechanics break down, and which systems create instability. Analysis feeds directly into tuning.',
        },
        {
          title: 'Experiment-Driven Balancing',
          desc: 'Run batches of simulations across seeds. Detect variance, sweep parameters, compare tuned vs baseline. Turn world design into a testable process.',
        },
        {
          title: 'Plug-in Profiles',
          desc: 'Per-entity rule resolution: a might fighter and a will mystic resolve combat in one fight, each reading stats through its own mapping. 10 starter-derived templates and a profile CLI command.',
        },
        {
          title: 'Six-Pillar Combat',
          desc: 'Guard, brace, engagement, interception, precision-vs-force dimensions, and AI tactics. Party ally-targeting, status effects, and DoT/HoT. Stats shape every formula. buildCombatStack wires it in ~7 lines.',
        },
        {
          title: '30+ Built-In Modules',
          desc: 'Combat, tactics, engagement, abilities, status, dialogue, cognition, perception, factions, rumors, districts, progression, environment, and more. All composable, all deterministic.',
        },
        {
          title: 'Genre-Agnostic',
          desc: 'Same core runs dark fantasy, cyberpunk, detective noir, or any setting. 12 starter worlds show composition patterns to learn from and remix. Genre belongs to content packs, not the engine.',
        },
        {
          title: 'Visual Clients & Sidecar',
          desc: 'Drive Godot 4, Web, or neural room stages over @ai-rpg-engine/sidecar JSON-RPC 2.0 (stdio or localhost TCP) with canonical state digests, incremental patches, and felt narration plans.',
        },
        {
          title: 'Optional On-Ledger Play',
          desc: 'An opt-in adapter backs coin and tradeable items with real XRPL testnet tokens, settled at checkpoints via XLS-85 token escrow — entirely outside the deterministic core, which never imports it. A run is byte-identical with or without it, and on-chain reconciliation is a genuine external verifier of the economy.',
        },
      ],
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
      subtitle: '30+ composable simulation modules — a representative selection.',
      columns: ['Module', 'Description'],
      rows: [
        ['combat-core', 'Hit/damage formulas, guard, defeat, stat-mapped combat'],
        ['combat-tactics', 'Brace and reposition actions with AI scoring'],
        ['combat-states', 'Guarded, off-balance, exposed, fleeing — with narration'],
        ['combat-intent', 'AI action selection with 8 tactical intents and pack biases'],
        ['combat-resources', 'Stamina costs, resource gains/drains, AI resource awareness'],
        ['combat-roles', 'Boss phases, role templates, encounter builders'],
        ['engagement-core', 'Engaged/protected/backline/isolated zones, frontline collapse'],
        ['defeat-flow', 'Morale cascades, flee/surrender thresholds, defeat narration'],
        ['combat-recovery', 'Post-combat HP/morale/resource restoration'],
        ['combat-review', 'Traced formula explanations for balance analysis'],
        ['dialogue-core', 'Graph-based dialogue trees with conditions'],
        ['ability-core', 'Abilities with cooldowns, costs, targeting, and AI intent'],
        ['ability-effects', 'Status application, healing, damage, stat modification'],
        ['inventory-core', 'Items, equipment, use/equip/unequip'],
        ['traversal-core', 'Zone movement and exit validation'],
        ['status-core', 'Status effects with duration and stacking'],
        ['environment-core', 'Dynamic zone properties, hazards, decay'],
        ['cognition-core', 'AI beliefs, intent, morale, memory'],
        ['perception-filter', 'Sensory channels, clarity, cross-zone hearing'],
        ['narrative-authority', 'Truth vs presentation, concealment, distortion'],
        ['progression-core', 'Currency-based advancement, skill trees'],
        ['faction-cognition', 'Faction beliefs, trust, inter-faction knowledge'],
        ['rumor-propagation', 'Information spread with confidence decay'],
        ['district-core', 'Spatial memory, zone metrics, alert thresholds'],
        ['belief-provenance', 'Trace reconstruction across perception/cognition/rumor'],
        ['observer-presentation', 'Per-observer event filtering, divergence tracking'],
        ['simulation-inspector', 'Runtime inspection, health checks, diagnostics'],
      ],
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
