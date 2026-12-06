/**
 * Pages through Supabase PostgREST queries in 1000-row chunks to avoid the default
 * server-side row cap on large projects. Falls back to a direct await when `.range()`
 * is not implemented on test doubles or terminal mock promises.
 */
export async function fetchAllRows<T = any>(queryBuilder: any): Promise<{ data: T[]; error: any }> {
  if (!queryBuilder) {
    return { data: [], error: null };
  }

  if (typeof queryBuilder.range !== 'function') {
    const res = await queryBuilder;
    if (res?.error) return { data: [], error: res.error };
    return { data: (res?.data || []) as T[], error: null };
  }

  const CHUNK_SIZE = 1000;
  const allData: T[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await queryBuilder.range(from, from + CHUNK_SIZE - 1);
    if (error) {
      return { data: allData, error };
    }
    if (!data || data.length === 0) {
      break;
    }
    allData.push(...data);
    if (data.length < CHUNK_SIZE) {
      break;
    }
    from += CHUNK_SIZE;
  }

  return { data: allData, error: null };
}
