/**
 * Supabase/PostgREST silently caps every response at `max_rows` (1000 — see
 * supabase/config.toml). A plain `.select()` therefore returns only the first
 * 1000 rows with no error, which makes long date ranges look "short".
 *
 * `fetchAllRows` runs the same query page by page until a short page comes back.
 *
 * Pass a factory that builds a FRESH query for each page and applies the
 * page's `.range(from, to)`. The query MUST have a stable, unique `.order()`
 * (add `id` as a tie-breaker) or pages can skip/duplicate rows.
 *
 *   const rows = await fetchAllRows<InvoiceRow>((from, to) =>
 *     supabase.from('invoices').select('...').order('created_at', { ascending: false })
 *       .order('id').range(from, to));
 */
export const PAGE_SIZE = 1000;

export async function fetchAllRows<T>(
  buildPage: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
  pageSize: number = PAGE_SIZE,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildPage(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as T[];
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}
