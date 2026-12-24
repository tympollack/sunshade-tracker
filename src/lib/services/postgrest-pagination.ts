/**
 * Deduplicates rows by their `id` field while preserving first-seen order.
 * Rows without an `id` property (e.g. aggregate/synthetic records) are kept as-is.
 */
export function dedupeRowsById<T = any>(rows: T[]): T[] {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? rows : [];
  const seenIds = new Set<string>();
  const result: T[] = [];
  for (const row of rows) {
    if (row && typeof row === 'object' && 'id' in row && (row as any).id != null) {
      const idKey = String((row as any).id);
      if (seenIds.has(idKey)) continue;
      seenIds.add(idKey);
    }
    result.push(row);
  }
  return result;
}

/**
 * Pages through Supabase PostgREST queries in 1000-row chunks to avoid the default
 * server-side row cap on large projects. Deduplicates rows by `id` across chunk
 * boundaries so ties or concurrent writes cannot emit duplicate records.
 * Falls back to a direct await when `.range()` is not implemented on test doubles
 * or terminal mock promises.
 */
export async function fetchAllRows<T = any>(queryBuilder: any): Promise<{ data: T[]; error: any }> {
  if (!queryBuilder) {
    return { data: [], error: null };
  }

  if (typeof queryBuilder.range !== 'function') {
    const res = await queryBuilder;
    if (res?.error) return { data: [], error: res.error };
    return { data: dedupeRowsById((res?.data || []) as T[]), error: null };
  }

  const CHUNK_SIZE = 1000;
  const allData: T[] = [];
  const seenIds = new Set<string>();
  let from = 0;

  while (true) {
    const { data, error } = await queryBuilder.range(from, from + CHUNK_SIZE - 1);
    if (error) {
      return { data: allData, error };
    }
    if (!data || data.length === 0) {
      break;
    }
    for (const row of data) {
      if (row && typeof row === 'object' && 'id' in row && (row as any).id != null) {
        const idKey = String((row as any).id);
        if (seenIds.has(idKey)) continue;
        seenIds.add(idKey);
      }
      allData.push(row);
    }
    if (data.length < CHUNK_SIZE) {
      break;
    }
    from += data.length;
  }

  return { data: allData, error: null };
}
