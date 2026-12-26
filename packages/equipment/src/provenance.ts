// Item provenance — structured origin, faction association, behavioral flags
// Pure functions for normalization, notoriety computation, and formatting.

import type {
  ItemDefinition,
  ItemProvenance,
  ItemProvenanceFlag,
  ItemChronicleEntry,
  ItemRarity,
} from './types.js';

// --- Normalization ---

/** Normalize raw provenance (string or structured) to ItemProvenance. */
export function normalizeProvenance(
  raw: string | ItemProvenance | undefined,
): ItemProvenance | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') return { lore: raw };
  return raw;
}

/** Get normalized provenance from an item definition. */
export function getItemProvenance(item: ItemDefinition): ItemProvenance | undefined {
  return normalizeProvenance(item.provenance);
}

// --- Flag Queries ---

/** Check if an item has a specific provenance flag. */
export function hasProvenanceFlag(item: ItemDefinition, flag: ItemProvenanceFlag): boolean {
  const prov = getItemProvenance(item);
  return prov?.flags?.includes(flag) ?? false;
}

/** Check if an item is associated with a faction. */
export function isFactionalItem(item: ItemDefinition): boolean {
  return getItemFaction(item) !== undefined;
}

/** Get the faction ID associated with an item, if any. */
export function getItemFaction(item: ItemDefinition): string | undefined {
  return getItemProvenance(item)?.factionId;
}

// --- Notoriety ---

// F-3ab4affd: exhaustively keyed so adding a rarity/flag without a score is a
// compile error (same pattern as ITEM_CHRONICLE_EVENT_FLAGS). No `?? 0`.
const RARITY_NOTORIETY: Record<ItemRarity, number> = {
  common: 0.0,
  uncommon: 0.1,
  rare: 0.3,
  legendary: 0.6,
};

const FLAG_NOTORIETY: Record<ItemProvenanceFlag, number> = {
  stolen: 0.1,
  cursed: 0.2,
  blessed: 0.1,
  heirloom: 0.1,
  contraband: 0.15,
  trophy: 0.15,
};

function warnDroppedNotoriety(kind: 'rarity' | 'flag', key: string): void {
  console.warn(
    `computeItemNotoriety: unknown ${kind} "${key}" — notoriety contribution dropped (not silently scored as 0)`,
  );
}

/**
 * Compute item notoriety (0-1) based on rarity, provenance flags, and chronicle length.
 * Higher notoriety = more likely to be recognized by NPCs.
 */
export function computeItemNotoriety(
  item: ItemDefinition,
  chronicle: ItemChronicleEntry[],
): number {
  const rarityScore = RARITY_NOTORIETY[item.rarity];
  let score = 0;
  if (typeof rarityScore === 'number') {
    score += rarityScore;
  } else {
    warnDroppedNotoriety('rarity', String(item.rarity));
  }

  const prov = getItemProvenance(item);
  if (prov?.flags) {
    for (const flag of prov.flags) {
      const flagScore = FLAG_NOTORIETY[flag];
      if (typeof flagScore === 'number') {
        score += flagScore;
      } else {
        warnDroppedNotoriety('flag', String(flag));
      }
    }
  }

  if (prov?.factionId) score += 0.1;

  // Chronicle events contribute to notoriety
  const killCount = chronicle.filter((e) => e.event === 'used-in-kill').length;
  score += Math.min(killCount * 0.05, 0.25);

  const recognitionCount = chronicle.filter((e) => e.event === 'recognized').length;
  score += Math.min(recognitionCount * 0.05, 0.15);

  return Math.min(1, score);
}

// --- Formatting ---

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function humanizeId(id: string): string {
  const base = id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
  return base
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Format provenance for narrator context (compact). */
export function formatProvenanceForNarrator(
  item: ItemDefinition,
  chronicle?: ItemChronicleEntry[],
): string {
  const prov = getItemProvenance(item);
  const parts: string[] = [item.name];

  if (prov?.flags && prov.flags.length > 0) {
    parts.push(`(${prov.flags.join(', ')})`);
  }

  if (chronicle && chronicle.length > 0) {
    const killCount = chronicle.filter((e) => e.event === 'used-in-kill').length;
    if (killCount > 0) parts.push(pluralize(killCount, 'kill', 'kills'));
  }

  return parts.join(' ');
}

/** Format provenance for director view (detailed). */
export function formatProvenanceForDirector(
  item: ItemDefinition,
  chronicle?: ItemChronicleEntry[],
): string {
  const prov = getItemProvenance(item);
  const lines: string[] = [];

  lines.push(`${item.name} (${item.slot}, ${item.rarity})`);

  if (prov) {
    if (prov.origin) lines.push(`  Origin: ${prov.origin}`);
    if (prov.factionId) lines.push(`  Faction: ${humanizeId(prov.factionId)}`);
    if (prov.flags && prov.flags.length > 0) lines.push(`  Flags: ${prov.flags.join(', ')}`);
    if (prov.lore) lines.push(`  Lore: ${prov.lore.replace(/\r?\n/g, '\n    ')}`);
  }

  if (chronicle && chronicle.length > 0) {
    const killCount = chronicle.filter((e) => e.event === 'used-in-kill').length;
    const recognitions = chronicle.filter((e) => e.event === 'recognized').length;
    lines.push(
      `  Chronicle: ${pluralize(chronicle.length, 'event', 'events')}, ${pluralize(killCount, 'kill', 'kills')}, ${pluralize(recognitions, 'recognition', 'recognitions')}`,
    );
  }

  return lines.join('\n');
}
