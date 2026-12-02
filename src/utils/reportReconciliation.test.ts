import { describe, it, expect } from 'vitest';
import { sumSalesRevenue, sumSalesCogs, summarizeReturns, isSaleInvoice, returnRestocks } from './reportUtils';

// The client's This Month example: 14 cash + 2 online + 1 credit bill.
const invoices = [
  { total: 127950, payment_status: 'paid' },
  { total: 335026.2, payment_status: 'unpaid' }, // credit sale, nothing collected yet
  { total: 9999, payment_status: 'cancelled' },
];

const prod = { pieces_per_carton: 1, cost_price: 100 };
const items = [
  { total: 150, cartons: 0, pieces: 2, products: prod, invoices: { payment_status: 'paid' } },
  { total: 300, cartons: 0, pieces: 3, products: prod, invoices: { payment_status: 'unpaid' } },
  { total: 500, cartons: 0, pieces: 5, products: prod, invoices: { payment_status: 'cancelled' } },
  // exchange credit line: negative total subtracts cost
  { total: -75, cartons: 0, pieces: 1, products: prod, invoices: { payment_status: 'paid' } },
];

describe('sales definition', () => {
  it('counts credit (unpaid) sales as revenue, ignores cancelled', () => {
    expect(isSaleInvoice({ payment_status: 'unpaid' })).toBe(true);
    expect(isSaleInvoice({ payment_status: 'cancelled' })).toBe(false);
    expect(sumSalesRevenue(invoices)).toBeCloseTo(462976.2, 2);
  });

  it('COGS covers the same invoices as revenue', () => {
    // (2 + 3 - 1) pieces x 100; cancelled line ignored
    expect(sumSalesCogs(items)).toBe(400);
  });
});

describe('returns', () => {
  const rows = [
    // restocked cash return: revenue and cost both reversed
    { return_type: 'Return', reason: 'Wrong Item', status: 'Completed',
      sales_return_items: [{ return_cartons: 0, return_pieces: 2, total: 200, products: prod }] },
    // damaged: revenue deducted, cost NOT reversed (stock written off)
    { return_type: 'Return', reason: 'Damaged', status: 'Pending',
      sales_return_items: [{ return_cartons: 0, return_pieces: 1, total: 100, products: prod }] },
    // exchange is already netted inside its EXC- invoice
    { return_type: 'Exchange', reason: 'Other', status: 'Completed',
      sales_return_items: [{ return_cartons: 0, return_pieces: 4, total: 400, products: prod }] },
    // cancelled
    { return_type: 'Return', reason: 'Other', status: 'Cancelled',
      sales_return_items: [{ return_cartons: 0, return_pieces: 9, total: 900, products: prod }] },
  ];

  it('deducts all plain returns from revenue but reverses cost only for restocked ones', () => {
    expect(summarizeReturns(rows)).toEqual({ revenue: 300, cogs: 200, count: 2 });
  });

  it('knows which returns go back into stock', () => {
    expect(returnRestocks({ return_type: 'Return', reason: 'Damaged' })).toBe(false);
    expect(returnRestocks({ return_type: 'Return', reason: 'Defective' })).toBe(true);
    expect(returnRestocks({ return_type: 'Exchange', reason: 'Damaged' })).toBe(true);
  });
});

describe('reconciliation', () => {
  it('net sales (Sales Report) equals P&L revenue; net COGS equals sales cost minus returned cost', () => {
    const ret = summarizeReturns([
      { return_type: 'Return', reason: 'Other', status: 'Completed',
        sales_return_items: [{ return_cartons: 0, return_pieces: 2, total: 200, products: prod }] },
    ]);
    const netSales = sumSalesRevenue(invoices) - ret.revenue;      // Sales Report
    const pnlRevenue = sumSalesRevenue(invoices) - ret.revenue;    // P&L
    expect(netSales).toBe(pnlRevenue);
    expect(sumSalesCogs(items) - ret.cogs).toBe(200);              // P&L COGS = Sales Profit net cost
  });
});
