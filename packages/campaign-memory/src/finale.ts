// finale — build structured campaign conclusion from journal, arcs, and world state
// v2.0: deterministic, pure functions, no LLM calls

import type { CampaignRecord, RecordCategory } from './types.js';
import type { CampaignJournal } from './journal.js';

// --- Types ---

/** Imported resolution/arc types are passed as parameters to avoid cross-package dependency */

export type NpcFate = {
  npcId: string;
  name: string;
  finalBreakpoint: string; // LoyaltyBreakpoint from modules
  outcome: 'allied' | 'enemy' | 'departed' | 'dead' | 'neutral' | 'betrayed';
  lastSignificantEvent?: string;
};

export type FactionFate = {
  factionId: string;
  playerReputation: number;
  cohesion: number;
  outcome: 'dominant' | 'weakened' | 'destroyed' | 'allied' | 'hostile' | 'neutral';
};

export type DistrictFate = {
  districtId: string;
  name: string;
  stability: number;
  controllingFaction?: string;
  economyTone: string;
};

export type LegacyEntry = {
  label: string;
  significance: number;
  category: 'deed' | 'reputation' | 'relationship' | 'consequence';
};

export type FinaleNpcInput = {
  npcId: string;
  name: string;
  breakpoint: string;
  isCompanion: boolean;
};

export type FinaleFactionInput = {
  factionId: string;
  playerReputation: number;
  alertLevel: number;
  cohesion: number;
};

export type FinaleDistrictInput = {
  districtId: string;
  name: string;
  stability: number;
  controllingFaction?: string;
  economyTone: string;
};

export type FinaleOutline = {
  resolutionClass: string;
  dominantArc: string | null;
  campaignDuration: number;
  totalChronicleEvents: number;
  /** Top 10 most significant events */
  keyMoments: CampaignRecord[];
  npcFates: NpcFate[];
  factionFates: FactionFate[];
  districtFates: DistrictFate[];
  companionFates: NpcFate[];
  /** What the player will be remembered for */
  legacy: LegacyEntry[];
  /** Structured epilogue data points for LLM narration */
  epilogueSeeds: string[];
  /** Cross-discipline title, when the host supplied one (F-c453f8da). */
  playerTitle?: string;
  /** computeLevel result, when the host supplied one (F-c453f8da). */
  playerLevel?: number;
};

// --- Internal Helpers ---

function breakpointToOutcome(breakpoint: string): NpcFate['outcome'] {
  switch (breakpoint) {
    case 'allied': return 'allied';
    case 'favorable': return 'allied';
    case 'hostile': return 'enemy';
    case 'compromised': return 'betrayed';
    case 'wavering': return 'neutral';
    default: return 'neutral';
  }
}

function factionOutcome(rep: number, cohesion: number, alertLevel: number): FactionFate['outcome'] {
  if (cohesion < 20) return 'destroyed';
  if (rep > 40 && cohesion > 50) return 'allied';
  if (rep > 40) return 'dominant';
  if (rep < -40) return 'hostile';
  // F-3c079d7e: alertLevel was threaded all the way from
  // FinaleFactionInput.alertLevel through buildFinaleOutline into this
  // function but never read, so a faction the rest of the simulation already
  // treats as mobilized-against-the-player could still narrate as
  // 'neutral'/'weakened' purely because its raw reputation number hadn't yet
  // cratered past -40 above. packages/modules/faction-agency.ts already
  // defines this exact combination (`isEnemy = alertLevel >= 40 &&
  // playerReputation <= -20`) for live gameplay — mirror it here rather than
  // inventing a new threshold. This only affects the ambiguous middle
  // ground: it can never fire before the allied/dominant/hostile-by-rep
  // checks above, so a clearly-earned positive outcome is never overridden
  // by a possibly-transient alert spike.
  if (alertLevel >= 40 && rep <= -20) return 'hostile';
  if (cohesion < 40) return 'weakened';
  return 'neutral';
}

function deriveLegacy(journal: CampaignJournal): LegacyEntry[] {
  const entries: LegacyEntry[] = [];
  const records = journal.query({});

  // Count categories
  const categoryCounts: Partial<Record<RecordCategory, number>> = {};
  for (const record of records) {
    categoryCounts[record.category] = (categoryCounts[record.category] ?? 0) + 1;
  }

  // Derive legacy titles from category patterns
  const kills = categoryCounts['kill'] ?? 0;
  const alliances = categoryCounts['alliance'] ?? 0;
  const betrayals = categoryCounts['betrayal'] ?? 0;
  const rescues = categoryCounts['rescue'] ?? 0;
  const discoveries = categoryCounts['discovery'] ?? 0;
  const thefts = categoryCounts['theft'] ?? 0;
  const completedOpps = categoryCounts['opportunity-completed'] ?? 0;

  if (kills >= 5) {
    entries.push({ label: 'Warrior', significance: 0.8, category: 'deed' });
  }
  if (alliances >= 3) {
    entries.push({ label: 'Diplomat', significance: 0.7, category: 'relationship' });
  }
  if (betrayals >= 2) {
    entries.push({ label: 'Betrayer', significance: 0.9, category: 'consequence' });
  }
  if (rescues >= 2) {
    entries.push({ label: 'Protector', significance: 0.7, category: 'deed' });
  }
  if (discoveries >= 5) {
    entries.push({ label: 'Explorer', significance: 0.6, category: 'deed' });
  }
  if (thefts >= 3) {
    entries.push({ label: 'Thief', significance: 0.7, category: 'reputation' });
  }
  if (completedOpps >= 5) {
    entries.push({ label: 'Contractor', significance: 0.6, category: 'deed' });
  }

  // High-significance event legacy
  const highSig = records.filter((r) => r.significance >= 0.8);
  if (highSig.length >= 3) {
    entries.push({ label: 'Legend', significance: 1.0, category: 'reputation' });
  }

  // Sort by significance
  entries.sort((a, b) => b.significance - a.significance);
  return entries.slice(0, 5);
}

function buildEpilogueSeeds(
  resolutionClass: string,
  factionFates: FactionFate[],
  companionFates: NpcFate[],
  dominantArc: string | null,
  legacy: LegacyEntry[],
  playerTitle?: string,
  playerLevel?: number,
  options?: FormatFinaleOptions,
): string[] {
  const seeds: string[] = [];
  const dash = options?.ascii ? '-' : '—';

  // Resolution seed
  const label = resolutionClass.replace(/[-_]+/g, ' ');
  seeds.push(`The campaign concluded in ${label}.`);

  // F-c453f8da: player identity was threaded into buildFinaleOutline and then
  // dropped. Surface it in the epilogue so the climactic screen can name who
  // the campaign was about.
  if (playerTitle) {
    seeds.push(
      playerLevel !== undefined
        ? `This was the tale of ${playerTitle}, who stood at level ${playerLevel}.`
        : `This was the tale of ${playerTitle}.`,
    );
  } else if (playerLevel !== undefined) {
    seeds.push(`The protagonist stood at level ${playerLevel}.`);
  }

  // Faction seeds
  for (const f of factionFates) {
    const factionName = humanizeId(f.factionId);
    switch (f.outcome) {
      case 'allied':
        seeds.push(`${factionName} stands with the player, their bond forged through shared struggle.`);
        break;
      case 'hostile':
        seeds.push(`${factionName} remembers only enmity. Their grudge will outlast this tale.`);
        break;
      case 'destroyed':
        seeds.push(`${factionName} is no more ${dash} scattered, broken, dissolved.`);
        break;
      case 'weakened':
        seeds.push(`${factionName} endures, diminished, a shadow of what they were.`);
        break;
      case 'dominant':
        seeds.push(`${factionName} emerges as the dominant power.`);
        break;
      // F-ac4df69b: 'neutral' is one of FactionFate['outcome']'s six values
      // (factionOutcome's final fallthrough) and was previously silently
      // dropped from epilogueSeeds — not a dramatic ending, but still a real
      // one worth a line, and still shown verbatim in the FACTION OUTCOMES
      // terminal section, so leaving it out of the LLM-narration seeds was
      // an inconsistency between the two presentations of the same data.
      case 'neutral':
        seeds.push(`${factionName} neither aided nor opposed the player in any lasting way.`);
        break;
      default: {
        // Exhaustiveness guard: if FactionFate['outcome'] ever grows a new
        // member, this becomes a compile error instead of a silently-dropped
        // epilogue line — the exact failure mode this finding flagged.
        // Never throws at runtime: epilogue seeds are best-effort narrative
        // color for the campaign's climactic screen, the wrong place for a
        // hard failure over a missing line of flavor text.
        const _exhaustive: never = f.outcome;
        void _exhaustive;
      }
    }
  }

  // Companion seeds
  for (const c of companionFates) {
    switch (c.outcome) {
      case 'allied':
        seeds.push(`${c.name} stood loyal until the end.`);
        break;
      case 'departed':
        seeds.push(`${c.name} left before the end came.`);
        break;
      case 'dead':
        seeds.push(`${c.name} did not survive.`);
        break;
      case 'betrayed':
        seeds.push(`${c.name} turned against everything you built together.`);
        break;
      // F-ac4df69b: both reachable — breakpointToOutcome('hostile') returns
      // 'enemy', and 'neutral' is the wavering/default fallthrough — and
      // both are dramatically significant campaign endings that were
      // previously silently dropped from epilogueSeeds with no signal.
      case 'enemy':
        seeds.push(`${c.name} became an enemy, and there was no mending it before the end.`);
        break;
      case 'neutral':
        seeds.push(`${c.name}'s path simply diverged from yours before the end came.`);
        break;
      default: {
        const _exhaustive: never = c.outcome;
        void _exhaustive;
      }
    }
  }

  // Arc seed
  if (dominantArc) {
    const arcLabel = dominantArc.replace(/[-_]+/g, ' ');
    seeds.push(`The story's dominant thread was one of ${arcLabel}.`);
  }

  // Legacy seed
  if (legacy.length > 0) {
    const titles = legacy.map((l) => l.label).join(', ');
    seeds.push(`History will remember: ${titles}.`);
  }

  return seeds;
}

// --- Public Functions ---

/**
 * Build a structured finale outline from campaign state.
 * Pure function — no side effects, no LLM calls.
 */
export function buildFinaleOutline(
  resolutionClass: string,
  dominantArc: string | null,
  journal: CampaignJournal,
  npcs: FinaleNpcInput[],
  factions: FinaleFactionInput[],
  districts: FinaleDistrictInput[],
  campaignDuration: number,
  playerTitle?: string,
  playerLevel?: number,
  options?: FormatFinaleOptions,
): FinaleOutline {
  // Top 10 most significant events
  const allRecords = journal.query({});
  const keyMoments = [...allRecords]
    .sort((a, b) => b.significance - a.significance)
    .slice(0, 10);

  // NPC fates
  const npcFates: NpcFate[] = [];
  const companionFates: NpcFate[] = [];

  for (const npc of npcs) {
    // Find last significant event involving this NPC
    const npcRecords = journal.getInvolving(npc.npcId);
    const lastEvent = npcRecords.length > 0
      ? npcRecords[npcRecords.length - 1].description
      : undefined;

    // Check if NPC died in chronicle, and resolve companion-joined vs
    // companion-departed history so departed companions reach companionFates
    // and buildEpilogueSeeds' 'departed' branch (F-b5775251).
    const diedRecord = npcRecords.find(
      (r) =>
        (r.category === 'death' && r.targetId === npc.npcId) ||
        (r.category === 'companion-died' &&
          (r.targetId !== undefined ? r.targetId === npc.npcId : r.actorId === npc.npcId)),
    );
    let lastJoinedIdx = -1;
    let lastDepartedIdx = -1;
    for (let i = 0; i < npcRecords.length; i++) {
      const r = npcRecords[i];
      if (r.category === 'companion-joined') lastJoinedIdx = i;
      else if (r.category === 'companion-departed') lastDepartedIdx = i;
    }
    const departedLast = lastDepartedIdx !== -1 && lastDepartedIdx > lastJoinedIdx;

    let outcome = breakpointToOutcome(npc.breakpoint);
    if (diedRecord) outcome = 'dead';
    else if (departedLast) outcome = 'departed';

    const fate: NpcFate = {
      npcId: npc.npcId,
      name: npc.name,
      finalBreakpoint: npc.breakpoint,
      outcome,
      lastSignificantEvent: lastEvent,
    };

    npcFates.push(fate);
    if (npc.isCompanion || departedLast) {
      companionFates.push(fate);
    }
  }

  // Faction fates
  const factionFates: FactionFate[] = factions.map((f) => ({
    factionId: f.factionId,
    playerReputation: f.playerReputation,
    cohesion: f.cohesion,
    outcome: factionOutcome(f.playerReputation, f.cohesion, f.alertLevel),
  }));

  // District fates
  const districtFates: DistrictFate[] = districts.map((d) => ({
    districtId: d.districtId,
    name: d.name,
    stability: d.stability,
    controllingFaction: d.controllingFaction,
    economyTone: d.economyTone,
  }));

  // Legacy
  const legacy = deriveLegacy(journal);

  // Epilogue seeds
  const epilogueSeeds = buildEpilogueSeeds(
    resolutionClass, factionFates, companionFates, dominantArc, legacy,
    playerTitle, playerLevel, options,
  );

  return {
    resolutionClass,
    dominantArc,
    campaignDuration,
    totalChronicleEvents: allRecords.length,
    keyMoments,
    npcFates,
    factionFates,
    districtFates,
    companionFates,
    legacy,
    epilogueSeeds,
    ...(playerTitle !== undefined ? { playerTitle } : {}),
    ...(playerLevel !== undefined ? { playerLevel } : {}),
  };
}

// F-498ec3b1: one width shared by both formatters. Must match terminal-ui
// SCREEN_WIDTH and CLI END_RULE (60) so the stacked campaign-end screen
// is not ragged by two columns.
const SCREEN_WIDTH = 60;
const HEAVY_DIVIDER = '═'.repeat(SCREEN_WIDTH);
const DIVIDER = '─'.repeat(SCREEN_WIDTH);
const ASCII_HEAVY_DIVIDER = '='.repeat(SCREEN_WIDTH);
const ASCII_DIVIDER = '-'.repeat(SCREEN_WIDTH);

export type FormatFinaleOptions = {
  /** Use plain ASCII dividers ('=' / '-') and punctuation for screen readers and restricted terminals. */
  ascii?: boolean;
};

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Title-case a kebab/snake id the same way terminal-ui humanizeStateId does. */
function humanizeId(id: string): string {
  const base = id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
  return base
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Match the terminal formatter's resolution label so stacked sections agree. */
function humanizeResolution(id: string): string {
  return id.replace(/[-_]+/g, ' ').toUpperCase();
}

/** Match the terminal formatter's dominant-arc label (kebab to spaced words). */
function humanizeArc(id: string): string {
  return id.replace(/[-_]+/g, ' ');
}

/**
 * Format finale for director mode.
 */
export function formatFinaleForDirector(
  outline: FinaleOutline,
  options?: FormatFinaleOptions,
): string {
  const dash = options?.ascii ? '-' : '—';
  const lines: string[] = [];
  lines.push(`  Resolution: ${humanizeResolution(outline.resolutionClass)}`);
  if (outline.playerTitle) lines.push(`  Player: ${outline.playerTitle}`);
  if (outline.playerLevel !== undefined) lines.push(`  Level: ${outline.playerLevel}`);
  if (outline.dominantArc) lines.push(`  Dominant Arc: ${humanizeArc(outline.dominantArc)}`);
  lines.push(
    `  Duration: ${pluralize(outline.campaignDuration, 'turn', 'turns')}, ${pluralize(outline.totalChronicleEvents, 'event', 'events')}`,
  );
  // Always emit the four structured trailer labels (F-2bf933bd). Empty
  // sections still get the header so the end-screen director summary is
  // a stable shape; 60-col + kebab humanize stay (F-498ec3b1).
  lines.push('');
  lines.push('  Key Moments:');
  for (const m of outline.keyMoments.slice(0, 5)) {
    lines.push(`    [${m.tick}] ${m.description} (${m.category}, sig: ${m.significance.toFixed(1)})`);
  }
  lines.push('');
  lines.push('  NPC Fates:');
  for (const f of outline.npcFates) {
    lines.push(`    ${f.name}: ${f.outcome} (${f.finalBreakpoint})`);
  }
  lines.push('');
  lines.push('  Faction Fates:');
  for (const f of outline.factionFates) {
    lines.push(`    ${humanizeId(f.factionId)}: ${f.outcome} (rep: ${f.playerReputation}, cohesion: ${f.cohesion})`);
  }
  lines.push('');
  lines.push('  Legacy:');
  for (const l of outline.legacy) {
    lines.push(`    ${l.label} ${dash} ${l.category}`);
  }
  return lines.join('\n');
}

/**
 * Format finale for terminal display — full-width epilogue.
 */
export function formatFinaleForTerminal(
  outline: FinaleOutline,
  options?: FormatFinaleOptions,
): string {
  const heavyDivider = options?.ascii ? ASCII_HEAVY_DIVIDER : HEAVY_DIVIDER;
  const divider = options?.ascii ? ASCII_DIVIDER : DIVIDER;
  const lines: string[] = [];

  lines.push('');
  lines.push(`  ${heavyDivider}`);
  lines.push('  CAMPAIGN CONCLUSION');
  lines.push(`  ${heavyDivider}`);
  lines.push('');

  lines.push(`  Resolution: ${humanizeResolution(outline.resolutionClass)}`);
  if (outline.playerTitle) {
    lines.push(
      outline.playerLevel !== undefined
        ? `  ${outline.playerTitle}, level ${outline.playerLevel}`
        : `  ${outline.playerTitle}`,
    );
  } else if (outline.playerLevel !== undefined) {
    lines.push(`  Level ${outline.playerLevel}`);
  }
  if (outline.dominantArc) {
    lines.push(`  Dominant Arc: ${humanizeArc(outline.dominantArc)}`);
  }
  lines.push(`  Campaign Duration: ${pluralize(outline.campaignDuration, 'turn', 'turns')}`);
  lines.push(`  Chronicle Events: ${outline.totalChronicleEvents}`);

  // Conditional like every other section below (F1b polish): a short campaign
  // with an empty chronicle used to render the KEY MOMENTS header over
  // nothing — an empty shrine to events that never happened.
  if (outline.keyMoments.length > 0) {
    lines.push('');
    lines.push(`  ${divider}`);
    lines.push('  KEY MOMENTS');
    lines.push(`  ${divider}`);
    lines.push('');
    for (const m of outline.keyMoments) {
      lines.push(`  Turn ${m.tick}: ${m.description}`);
    }
  }

  if (outline.factionFates.length > 0) {
    lines.push('');
    lines.push(`  ${divider}`);
    lines.push('  FACTION OUTCOMES');
    lines.push(`  ${divider}`);
    lines.push('');
    for (const f of outline.factionFates) {
      lines.push(`  ${humanizeId(f.factionId)}: ${f.outcome}`);
    }
  }

  if (outline.companionFates.length > 0) {
    lines.push('');
    lines.push(`  ${divider}`);
    lines.push('  COMPANIONS');
    lines.push(`  ${divider}`);
    lines.push('');
    for (const c of outline.companionFates) {
      lines.push(`  ${c.name}: ${c.outcome}`);
    }
  }

  if (outline.districtFates.length > 0) {
    lines.push('');
    lines.push(`  ${divider}`);
    lines.push('  DISTRICTS');
    lines.push(`  ${divider}`);
    lines.push('');
    for (const d of outline.districtFates) {
      lines.push(`  ${d.name}: stability ${d.stability}, ${d.economyTone}`);
    }
  }

  if (outline.legacy.length > 0) {
    lines.push('');
    lines.push(`  ${divider}`);
    lines.push('  LEGACY');
    lines.push(`  ${divider}`);
    lines.push('');
    for (const l of outline.legacy) {
      lines.push(`  ${l.label}`);
    }
  }

  lines.push('');
  lines.push(`  ${heavyDivider}`);
  lines.push('');

  return lines.join('\n');
}
