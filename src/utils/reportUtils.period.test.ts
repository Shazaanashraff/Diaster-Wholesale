import { describe, it, expect } from 'vitest';
import { getReportDateRange, PERIOD_LABELS } from './reportUtils';

describe('report periods', () => {
  it("has 'Last 6 Months' and no 'All Time'", () => {
    expect(Object.values(PERIOD_LABELS)).toContain('Last 6 Months');
    expect(Object.values(PERIOD_LABELS)).not.toContain('All Time');
    // the other options are unchanged
    expect(Object.values(PERIOD_LABELS)).toEqual(
      ['Today', 'This Week', 'This Month', 'This Quarter', 'This Year', 'Last 6 Months', 'Custom Range'],
    );
  });

  it('Last 6 Months starts at the beginning of the day 6 months ago', () => {
    const { from, to } = getReportDateRange('last6months');
    const start = new Date(from as string);
    const expected = new Date();
    expected.setMonth(expected.getMonth() - 6);
    expected.setHours(0, 0, 0, 0);
    expect(start.getTime()).toBe(expected.getTime());
    expect(new Date(to as string).getTime()).toBeGreaterThan(start.getTime());
  });
});
