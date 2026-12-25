/** Pure layout maths for a windowed list whose rows have different, partly unknown heights. */

export type VirtualRow = { key: string; kind: string };

export type RowLayout = {
  /** offsets[i] is the top of row i; the last entry is the total height. */
  offsets: Float64Array;
};

export function layoutRows(
  rows: readonly VirtualRow[],
  measured: ReadonlyMap<string, number>,
  estimates: Readonly<Record<string, number>>
): RowLayout {
  // Unseen rows use the average of what was measured for their kind, so the scrollbar settles fast.
  const sums = new Map<string, { total: number; count: number }>();
  for (const row of rows) {
    const height = measured.get(row.key);
    if (height === undefined) continue;
    const sum = sums.get(row.kind) ?? { total: 0, count: 0 };
    sum.total += height;
    sum.count += 1;
    sums.set(row.kind, sum);
  }
  const offsets = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    const { key, kind } = rows[i];
    const sum = sums.get(kind);
    const fallback = sum ? sum.total / sum.count : (estimates[kind] ?? 60);
    offsets[i + 1] = offsets[i] + (measured.get(key) ?? fallback);
  }
  return { offsets };
}

/** Half-open range [start, end) of rows touching the viewport, extended by `overscan` pixels. */
export function visibleRange(
  { offsets }: RowLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan: number
): { start: number; end: number } {
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: 0 };
  const firstAtOrAfter = (y: number) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (offsets[mid + 1] > y) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const start = Math.min(firstAtOrAfter(Math.max(0, scrollTop - overscan)), count - 1);
  const end = Math.min(count, firstAtOrAfter(scrollTop + viewportHeight + overscan) + 1);
  return { start, end: Math.max(end, start + 1) };
}
