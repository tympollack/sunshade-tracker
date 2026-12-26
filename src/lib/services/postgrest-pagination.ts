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

export interface DeltaKeysetCursor {
  updatedAt: string;
  id: string;
}

export interface FetchDeltaRowsOptions {
  updatedSince: string;
  /** Optional fixed upper bound from the initial touch query so concurrent writes wait for the next poll. */
  upperWatermark?: string | null;
  chunkSize?: number;
}

/**
 * Escapes a value for safe embedding inside a quoted PostgREST filter literal.
 */
function quoteFilterLiteral(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Pages through a delta query using a strict `(updated_at ASC, id ASC)` keyset
 * continuation cursor and optional fixed `upperWatermark` (`updated_at <= watermark`).
 *
 * Unlike offset pagination, keyset continuation never skips unread rows when an
 * earlier row is edited mid-scan and moves to a later `updated_at` position.
 */
export async function fetchDeltaRows<T extends { id?: string; updated_at?: string } = any>(
  makeBaseQuery: () => any,
  options: FetchDeltaRowsOptions
): Promise<{ data: T[]; error: any; completedCursor: string | null }> {
  const chunkSize = options.chunkSize ?? 1000;
  const upperWatermark = options.upperWatermark || null;
  const probe = makeBaseQuery();

  if (!probe) {
    return { data: [], error: null, completedCursor: upperWatermark };
  }

  // Compatibility fallback for minimal unit test mocks that lack `.or()` or `.limit()`.
  if (typeof probe.or !== 'function' || typeof probe.limit !== 'function') {
    let fallbackQuery = probe;
    if (typeof fallbackQuery.gt === 'function') {
      fallbackQuery = fallbackQuery.gt('updated_at', options.updatedSince);
    }
    if (upperWatermark && typeof fallbackQuery.lte === 'function') {
      fallbackQuery = fallbackQuery.lte('updated_at', upperWatermark);
    }
    if (typeof fallbackQuery.order === 'function') {
      const ordered = fallbackQuery.order('updated_at', { ascending: true });
      fallbackQuery =
        ordered && typeof ordered.order === 'function'
          ? ordered.order('id', { ascending: true })
          : ordered;
    }
    const res = await fetchAllRows<T>(fallbackQuery);
    return {
      data: res.data,
      error: res.error,
      completedCursor: upperWatermark,
    };
  }

  const allData: T[] = [];
  const seenIds = new Set<string>();
  let cursor: DeltaKeysetCursor | null = null;
  let lastSeenUpdatedAt: string | null = null;

  while (true) {
    let q = makeBaseQuery();
    if (!cursor) {
      if (typeof q.gt === 'function') {
        q = q.gt('updated_at', options.updatedSince);
      }
    } else {
      const tsLit = quoteFilterLiteral(cursor.updatedAt);
      const idLit = quoteFilterLiteral(cursor.id);
      q = q.or(`updated_at.gt.${tsLit},and(updated_at.eq.${tsLit},id.gt.${idLit})`);
    }

    if (upperWatermark && typeof q.lte === 'function') {
      q = q.lte('updated_at', upperWatermark);
    }

    if (typeof q.order === 'function') {
      const ordered = q.order('updated_at', { ascending: true });
      q = ordered && typeof ordered.order === 'function' ? ordered.order('id', { ascending: true }) : ordered;
    }

    const { data, error } = await q.limit(chunkSize);
    if (error) {
      return { data: allData, error, completedCursor: lastSeenUpdatedAt };
    }
    if (!data || data.length === 0) {
      break;
    }

    for (const row of data as T[]) {
      if (row && typeof row === 'object' && row.id != null) {
        const idKey = String(row.id);
        if (seenIds.has(idKey)) continue;
        seenIds.add(idKey);
      }
      allData.push(row);
    }

    const lastRow = data[data.length - 1] as T;
    if (lastRow?.updated_at && lastRow?.id != null) {
      const nextCursor = { updatedAt: String(lastRow.updated_at), id: String(lastRow.id) };
      // Guard against non-advancing cursor from misbehaving mocks/backends
      if (
        cursor &&
        cursor.updatedAt === nextCursor.updatedAt &&
        cursor.id === nextCursor.id
      ) {
        break;
      }
      cursor = nextCursor;
      lastSeenUpdatedAt = nextCursor.updatedAt;
    } else {
      break;
    }

    if (data.length < chunkSize) {
      break;
    }
  }

  return {
    data: allData,
    error: null,
    completedCursor: upperWatermark || lastSeenUpdatedAt,
  };
}
