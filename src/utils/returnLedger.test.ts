import { describe, it, expect } from 'vitest';
import { returnCreditValue, invoiceBalance, type LedgerReturn } from './returnLedger';
import { canSeeCostProfit, listPriceFor, profitFromSellingPrice } from './profit';

const ret = (over: Partial<LedgerReturn> & { total?: number }): LedgerReturn => ({
  id: 'r1', return_number: 'RET-1', return_type: 'Return', status: 'Completed', resolution_type: null,
  created_at: '2026-12-05T12:58:00Z',
  sales_return_items: [{ total: over.total ?? 174600 }],
  ...over,
});

describe('returnCreditValue', () => {
  it('counts a finished plain return at the value of its lines', () => {
    expect(returnCreditValue(ret({}))).toBe(174600);
  });
  it('ignores cancelled, pending, repaired/replaced and exchange returns', () => {
    expect(returnCreditValue(ret({ status: 'Cancelled' }))).toBe(0);
    expect(returnCreditValue(ret({ status: 'Pending' }))).toBe(0);
    expect(returnCreditValue(ret({ resolution_type: 'Replaced' }))).toBe(0);
    expect(returnCreditValue(ret({ return_type: 'Exchange' }))).toBe(0);
  });
});

describe('invoiceBalance (INV-604193: 268,700 unpaid, 174,600 returned)', () => {
  it('takes the return off an unpaid credit bill', () => {
    expect(invoiceBalance(268700, [], [ret({})])).toBe(94100);
  });
  it('does not count the two cancelled returns', () => {
    const cancelled = [ret({ id: 'c1', status: 'Cancelled', total: 1000 }), ret({ id: 'c2', status: 'Cancelled', total: 2000 })];
    expect(invoiceBalance(268700, [], [ret({}), ...cancelled])).toBe(94100);
  });
  it('nets a cash refund against the payment on a paid bill', () => {
    // paid 100, refunded 100 in cash, returned 100 -> nothing owed
    expect(invoiceBalance(100, [{ amount: 100 }, { amount: -100 }], [ret({ total: 100 })])).toBe(0);
  });
  it('ignores uncleared cheques and never goes below zero', () => {
    expect(invoiceBalance(1000, [{ amount: 400, cheque_status: 'pending' }], [])).toBe(1000);
    expect(invoiceBalance(100, [], [ret({ total: 500 })])).toBe(0);
  });
});

describe('profit by role', () => {
  it('cashier never gets cost-based profit; admin and accountant do', () => {
    expect(canSeeCostProfit('pos_operator')).toBe(false);
    expect(canSeeCostProfit('warehouse')).toBe(false);
    expect(canSeeCostProfit('admin')).toBe(true);
    expect(canSeeCostProfit('accountant')).toBe(true);
  });
  it('measures against the wholesale or retail price by bill mode', () => {
    const p = { wholesale_price: 100, retail_price: 120 };
    expect(listPriceFor('wholesale', p)).toBe(100);
    expect(listPriceFor('retail', p)).toBe(120);
    expect(listPriceFor('wholesale', null)).toBe(0);
  });
  it('is negative when sold under the set price', () => {
    expect(profitFromSellingPrice(900, 100, 10)).toBe(-100);
    expect(profitFromSellingPrice(1100, 100, 10)).toBe(100);
  });
});
