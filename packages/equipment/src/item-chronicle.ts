// Item chronicle — runtime history management for item lifecycle events
// Pure functions for recording and querying item chronicle entries.

import type { ItemChronicleEntry, ItemChronicleEvent } from './types.js';

function readChronicleEntries(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
): ItemChronicleEntry[] | undefined {
  return Object.hasOwn(chronicle, itemId) ? chronicle[itemId] : undefined;
}

/** Record a new event in an item's chronicle. Returns new chronicle (immutable). */
export function recordItemEvent(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
  entry: Omit<ItemChronicleEntry, 'tick'>,
  tick: number,
): Record<string, ItemChronicleEntry[]> {
  const existing = readChronicleEntries(chronicle, itemId) ?? [];
  // F-f47911ff: a shallow `{ ...chronicle, [itemId]: [...existing, { ...entry, tick }] }`
  // stored existing entries and sibling arrays by identity. Mutating the
  // caller's entries after the call rewrote the "immutable" result (and
  // serializeProfile of CharacterProfile.itemChronicle). Snapshot the whole
  // chronicle the way getItemHistory snapshots a per-item array.
  return structuredClone({
    ...chronicle,
    [itemId]: [...existing, { ...entry, tick }],
  });
}

/** Get the full history for a specific item. Snapshot — callers cannot write through. */
export function getItemHistory(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
): ItemChronicleEntry[] {
  // F-fe938876: checkpoint reads are snapshots. Returning the live array
  // let getItemHistory(getItemChronicle(world), id)[0].detail = 'hacked'
  // rewrite the module namespace.
  const entries = readChronicleEntries(chronicle, itemId);
  return entries === undefined ? [] : structuredClone(entries);
}

/** Count how many kills an item has been used for. */
export function getItemKillCount(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
): number {
  return (readChronicleEntries(chronicle, itemId) ?? []).filter((e) => e.event === 'used-in-kill').length;
}

/** Get the age of an item in ticks (since first 'acquired' event). */
export function getItemAge(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
  currentTick: number,
): number {
  if (!Number.isFinite(currentTick)) return 0;
  const entries = readChronicleEntries(chronicle, itemId) ?? [];
  const acquired = entries.find((e) => e.event === 'acquired');
  if (!acquired || !Number.isFinite(acquired.tick)) return 0;
  return currentTick - acquired.tick;
}

/** Check if an item has a specific event type in its chronicle. */
export function hasItemEvent(
  chronicle: Record<string, ItemChronicleEntry[]>,
  itemId: string,
  event: ItemChronicleEvent,
): boolean {
  return (readChronicleEntries(chronicle, itemId) ?? []).some((e) => e.event === event);
}
