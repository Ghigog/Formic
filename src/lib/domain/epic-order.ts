import { containsPath, overlappingPaths } from "./scope";

/**
 * Which Epics wait for which. Two Epics that change the same files must not
 * run at once: the later one is built on files the earlier is rewriting.
 *
 * An Epic can be planned again after older ones were ordered around it, so a
 * wait is only given when the other Epic does not already wait for this one,
 * directly or through a chain.
 */

export interface OrderTicket {
  fileScope: readonly string[];
  storyPoints?: number | null;
  moveOnly?: boolean;
  /** Merged tickets no longer change files; they leave the comparison. */
  merged?: boolean;
}

export interface OrderEpic {
  id: string;
  key: string;
  tickets: readonly OrderTicket[];
}

export interface EpicWait {
  /** The Epic that has to wait. */
  epicId: string;
  epicKey: string;
  /** The Epic it waits for. */
  waitsForId: string;
  waitsForKey: string;
  /** The files both change, most specific entry of each overlapping pair. */
  paths: string[];
}

/** An Epic is a restructure when file moves are at least half its points. */
export function isRestructure(tickets: readonly OrderTicket[]): boolean {
  const moves = tickets.filter((t) => t.moveOnly);
  if (moves.length === 0) return false;
  const points = (list: readonly OrderTicket[]) => list.reduce((n, t) => n + (t.storyPoints ?? 1), 0);
  return points(moves) * 2 >= points(tickets);
}

function sharedPaths(a: readonly OrderTicket[], b: readonly OrderTicket[]): string[] {
  const paths = new Set<string>();
  for (const x of a) {
    for (const y of b) {
      for (const [p, q] of overlappingPaths(x.fileScope, y.fileScope)) {
        paths.add(containsPath(p, q) ? q : p);
      }
    }
  }
  return [...paths].sort();
}

/** The number in an Epic key (EPIC-12), or null for a key without one. */
function keyNumber(key: string): number | null {
  const m = /(\d+)$/.exec(key);
  return m ? Number(m[1]) : null;
}

/** Whether `from` waits for `to`, directly or through a chain of waits. */
function waitsThrough(waits: readonly Pick<EpicWait, "epicId" | "waitsForId">[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const w of waits) if (w.epicId === id) stack.push(w.waitsForId);
  }
  return false;
}

/**
 * The waits the planned Epic brings. `others` are the board's other Epics
 * that are not merged or archived, with all their tickets; only the unmerged
 * ones count for files. `existing` are the waits already on the board.
 * A restructure goes first; otherwise the later Epic waits for the earlier.
 */
export function orderEpics(
  created: OrderEpic,
  others: readonly OrderEpic[],
  existing: readonly Pick<EpicWait, "epicId" | "waitsForId">[] = [],
): EpicWait[] {
  const restructure = isRestructure(created.tickets);
  const known = [...existing];
  const waits: EpicWait[] = [];
  for (const other of others) {
    const paths = sharedPaths(
      created.tickets.filter((t) => !t.merged),
      other.tickets.filter((t) => !t.merged),
    );
    if (paths.length === 0) continue;
    const otherRestructure = isRestructure(other.tickets);
    let otherFirst: boolean;
    if (restructure !== otherRestructure) {
      otherFirst = otherRestructure;
    } else {
      const a = keyNumber(created.key);
      const b = keyNumber(other.key);
      otherFirst = a === null || b === null || b < a;
    }
    const [waiter, first] = otherFirst ? [created, other] : [other, created];
    // Already ordered the other way (a loop) or this way (nothing to add).
    if (waitsThrough(known, first.id, waiter.id) || waitsThrough(known, waiter.id, first.id)) continue;
    const wait = { epicId: waiter.id, epicKey: waiter.key, waitsForId: first.id, waitsForKey: first.key, paths };
    waits.push(wait);
    known.push(wait);
  }
  return waits;
}

/** 'Waits for EPIC-95: both change a, b.' with at most five paths. */
export function waitLine(wait: Pick<EpicWait, "waitsForKey" | "paths">): string {
  const shown = wait.paths.slice(0, 5).join(", ");
  const more = wait.paths.length - 5;
  return `Waits for ${wait.waitsForKey}: both change ${shown}${more > 0 ? ` and ${more} more` : ""}.`;
}
