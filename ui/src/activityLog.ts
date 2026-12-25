/** History of what the app did, so a removed file can still be traced after the results are gone. */

export type ActivityEntry = {
  id: string;
  time: number;
  title: string;
  /** Paths that were moved or deleted. */
  items: string[];
  /** Files that were skipped, or the reason an operation failed. */
  errors: string[];
  /** Entries left out when a very large list was saved to disk. */
  omitted?: number;
};

const MAX_ENTRIES = 30;
const MAX_SAVED_LINES = 1500;

function storageKey(prefix: string): string {
  return `${prefix}.activity.v1`;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

export function parseActivity(raw: string | null): ActivityEntry[] {
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (e): e is ActivityEntry =>
          Boolean(e) &&
          typeof e.id === "string" &&
          typeof e.time === "number" &&
          typeof e.title === "string" &&
          isStringArray(e.items) &&
          isStringArray(e.errors)
      )
      .slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

export function serializeActivity(entries: ActivityEntry[]): string {
  return JSON.stringify(
    entries.slice(0, MAX_ENTRIES).map((e) => {
      const items = e.items.slice(0, MAX_SAVED_LINES);
      const errors = e.errors.slice(0, MAX_SAVED_LINES);
      const omitted =
        (e.omitted ?? 0) + e.items.length - items.length + e.errors.length - errors.length;
      return { ...e, items, errors, ...(omitted > 0 ? { omitted } : {}) };
    })
  );
}

export function loadActivity(prefix: string): ActivityEntry[] {
  try {
    return parseActivity(window.localStorage.getItem(storageKey(prefix)));
  } catch {
    return [];
  }
}

export function saveActivity(prefix: string, entries: ActivityEntry[]): void {
  // Drop the oldest half until it fits the storage quota.
  for (let keep = entries; ; keep = keep.slice(0, Math.floor(keep.length / 2))) {
    try {
      window.localStorage.setItem(storageKey(prefix), serializeActivity(keep));
      return;
    } catch {
      if (keep.length === 0) return;
    }
  }
}

export function addActivity(
  entries: ActivityEntry[],
  entry: { title: string; items?: string[]; errors?: string[] }
): ActivityEntry[] {
  const time = Date.now();
  return [
    {
      id: `${time}-${Math.random().toString(36).slice(2, 8)}`,
      time,
      title: entry.title,
      items: entry.items ?? [],
      errors: entry.errors ?? [],
    },
    ...entries,
  ].slice(0, MAX_ENTRIES);
}

export function activityToText(entries: ActivityEntry[]): string {
  return entries
    .map((e) =>
      [
        `[${new Date(e.time).toISOString()}] ${e.title}`,
        ...e.items.map((line) => `  ${line}`),
        ...e.errors.map((line) => `  ! ${line}`),
        ...(e.omitted ? [`  … ${e.omitted} more not saved`] : []),
      ].join("\n")
    )
    .join("\n\n");
}
