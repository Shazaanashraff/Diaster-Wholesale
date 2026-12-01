import { describe, it, expect } from 'vitest';
import { fetchAllRows } from './fetchAllRows';

// Fake "table" that, like the API, never returns more than 1000 rows per request.
function fakeTable(total: number) {
  const rows = Array.from({ length: total }, (_, i) => ({ id: i }));
  const calls: Array<[number, number]> = [];
  const build = (from: number, to: number) => {
    calls.push([from, to]);
    return Promise.resolve({ data: rows.slice(from, Math.min(to, from + 999) + 1), error: null });
  };
  return { build, calls };
}

describe('fetchAllRows', () => {
  it('returns every row past the 1000-row API cap', async () => {
    const t = fakeTable(2500);
    const out = await fetchAllRows<{ id: number }>(t.build);
    expect(out).toHaveLength(2500);
    expect(out[0].id).toBe(0);
    expect(out[2499].id).toBe(2499);
    expect(t.calls).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it('stops after one request when under a page', async () => {
    const t = fakeTable(10);
    expect(await fetchAllRows(t.build)).toHaveLength(10);
    expect(t.calls).toHaveLength(1);
  });

  it('handles an exact multiple of the page size', async () => {
    const t = fakeTable(2000);
    expect(await fetchAllRows(t.build)).toHaveLength(2000);
    expect(t.calls).toHaveLength(3); // third page is empty and ends the loop
  });

  it('throws the API error message', async () => {
    await expect(
      fetchAllRows(() => Promise.resolve({ data: null, error: { message: 'boom' } })),
    ).rejects.toThrow('boom');
  });
});
