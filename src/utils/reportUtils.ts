// ============================================================
// Diastar ERP — Report Utilities
// ============================================================

export type ReportPeriod = 'today' | 'week' | 'month' | 'quarter' | 'year' | 'last6months' | 'custom';

export const PERIOD_LABELS: Record<ReportPeriod, string> = {
  today: 'Today',
  week: 'This Week',
  month: 'This Month',
  quarter: 'This Quarter',
  year: 'This Year',
  last6months: 'Last 6 Months',
  custom: 'Custom Range',
};

export function getReportDateRange(
  period: ReportPeriod,
  customFrom?: string,
  customTo?: string
): { from: string | null; to: string | null } {
  const now = new Date();
  switch (period) {
    case 'today': {
      const s = new Date(now);
      s.setHours(0, 0, 0, 0);
      return { from: s.toISOString(), to: now.toISOString() };
    }
    case 'week': {
      const s = new Date(now);
      s.setDate(now.getDate() - 7);
      return { from: s.toISOString(), to: now.toISOString() };
    }
    case 'month':
      return {
        from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
        to: now.toISOString(),
      };
    case 'quarter':
      return {
        from: new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1).toISOString(),
        to: now.toISOString(),
      };
    case 'year':
      return {
        from: new Date(now.getFullYear(), 0, 1).toISOString(),
        to: now.toISOString(),
      };
    case 'custom': {
      const from = customFrom ? new Date(customFrom + 'T00:00:00').toISOString() : null;
      const to = customTo ? new Date(customTo + 'T23:59:59').toISOString() : null;
      return { from, to };
    }
    case 'last6months': {
      // Full 6 calendar months back from today, from the start of that day.
      const s = new Date(now);
      s.setMonth(s.getMonth() - 6);
      s.setHours(0, 0, 0, 0);
      return { from: s.toISOString(), to: now.toISOString() };
    }
    default:
      return { from: null, to: null };
  }
}

export function fmtCurrency(value: number): string {
  return `LKR ${value.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtDate(isoString: string): string {
  if (!isoString) return '—';
  return new Date(isoString).toLocaleDateString('en-LK', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function fmtDateShort(isoString: string): string {
  if (!isoString) return '—';
  return new Date(isoString).toLocaleDateString('en-LK', {
    day: '2-digit',
    month: 'short',
  });
}

export function daysBetween(from: string, to?: string): number {
  const d1 = new Date(from);
  const d2 = to ? new Date(to) : new Date();
  return Math.floor((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24));
}

export function getAgingBucket(days: number): '0-30' | '31-60' | '61-90' | '90+' {
  if (days <= 30) return '0-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

// CSV Export
/** Today's calendar date (YYYY-MM-DD) in Asia/Colombo (UTC+5:30, no DST). */
export function colomboTodayKey(): string {
  return new Date(Date.now() + (5 * 60 + 30) * 60 * 1000).toISOString().slice(0, 10);
}

/** End of the given Colombo calendar day (23:59:59.999) as a UTC ISO timestamp. */
export function colomboEndOfDayIso(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) - (5 * 60 + 30) * 60 * 1000).toISOString();
}

/** '2026-10-02' -> '02 Oct 2026' */
export function fmtDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function exportToCSV(filename: string, headers: string[], rows: (string | number)[][], metaLines: string[] = []): void {
  const escape = (v: string | number) => {
    const s = String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n')
      ? `"${s.replace(/"/g, '""')}"`
      : s;
  };
  const csvContent = [
    ...(metaLines.length > 0 ? [...metaLines.map(escape), ''] : []),
    headers.map(escape).join(','),
    ...rows.map((row) => row.map(escape).join(',')),
  ].join('\n');

  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filename}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function pct(numerator: number, denominator: number): number {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 1000) / 10;
}

// A cheque only counts toward any total once it has actually cleared —
// it may bounce or sit in float for weeks otherwise. Non-cheque payments
// have no cheque_status and always count.
export function isClearedForReporting(p: { cheque_status?: string | null }): boolean {
  return p.cheque_status == null || p.cheque_status === 'completed';
}

// Exchange/return credit lines are written back as invoice_items on the EXC-
// invoice with a NEGATIVE unit_price (and negative total) but POSITIVE
// cartons/pieces. Any report that aggregates quantity or per-unit cost of
// goods from invoice_items must SUBTRACT these lines, not add them — otherwise
// a sold-then-exchanged unit is counted twice (double pieces, double COGS,
// wildly negative profit). Pass the raw unit count and the line's unit_price
// (or its total); a return line comes back negated so it nets the sale out.
export function signedSaleUnits(units: number, priceOrTotal: number): number {
  return Number(priceOrTotal) < 0 ? -units : units;
}

// ── One definition of "a sale" shared by P&L, Sales Report, Sales Profit and
// the Dashboard, so their numbers reconcile. A sale is every invoice that is not
// cancelled — cash, online AND credit, paid or not. Payment status only affects
// collections, never whether it counts as revenue.
export function isSaleInvoice(inv: { payment_status?: string | null }): boolean {
  return inv.payment_status !== 'cancelled';
}

export function sumSalesRevenue(invoices: { total: number | string; payment_status?: string | null }[]): number {
  return invoices.filter(isSaleInvoice).reduce((s, i) => s + Number(i.total), 0);
}

/** Cost of goods on invoice lines (cost_price × pieces). Exchange credit lines
 *  (negative total) subtract. Cancelled invoices are ignored. */
export function sumSalesCogs(items: {
  total: number | string;
  cartons: number;
  pieces: number;
  products?: { pieces_per_carton?: number | null; cost_price?: number | null } | null;
  invoices?: { payment_status?: string | null } | null;
}[]): number {
  let cogs = 0;
  for (const item of items) {
    if (item.invoices && !isSaleInvoice(item.invoices)) continue;
    const ppc = item.products?.pieces_per_carton || 1;
    const units = signedSaleUnits(item.cartons * ppc + item.pieces, Number(item.total));
    cogs += (item.products?.cost_price || 0) * units;
  }
  return cogs;
}

export interface ReturnRowForTotals {
  return_type?: string | null;
  reason?: string | null;
  status?: string | null;
  sales_return_items?: {
    return_cartons: number;
    return_pieces: number;
    total: number | string;
    products?: { pieces_per_carton?: number | null; cost_price?: number | null } | null;
  }[] | null;
}

/** A damaged return is written off — it never goes back into stock. */
export function returnRestocks(r: { return_type?: string | null; reason?: string | null }): boolean {
  return !(r.return_type === 'Return' && (r.reason ?? '').trim().toLowerCase() === 'damaged');
}

/**
 * Money and cost taken back by customer returns in a period.
 *  - revenue: value of everything returned.
 *  - cogs:    cost of what went back into stock (damaged returns excluded).
 * Only plain `Return` rows count: an `Exchange` is already netted inside its
 * EXC- invoice (negative credit lines), so counting it here would double it.
 * Cancelled returns are ignored.
 */
export function summarizeReturns(rows: ReturnRowForTotals[]): { revenue: number; cogs: number; count: number } {
  let revenue = 0, cogs = 0, count = 0;
  for (const r of rows) {
    if (r.return_type !== 'Return' || r.status === 'Cancelled') continue;
    count++;
    const restock = returnRestocks(r);
    for (const it of r.sales_return_items ?? []) {
      revenue += Math.abs(Number(it.total));
      if (restock) {
        const ppc = it.products?.pieces_per_carton || 1;
        cogs += (it.products?.cost_price || 0) * (it.return_cartons * ppc + it.return_pieces);
      }
    }
  }
  return { revenue, cogs, count };
}

// Excel export — one workbook, any number of sheets. xlsx is loaded on demand
// so it stays out of the main bundle until someone actually exports.
export interface XlsxSheet {
  name: string;
  rows: (string | number | null)[][];
  colWidths?: number[];
}

export async function exportToXLSX(filename: string, sheets: XlsxSheet[]): Promise<void> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(s.rows);
    if (s.colWidths) ws['!cols'] = s.colWidths.map(wch => ({ wch }));
    // Sheet names: max 31 chars, no []:*?/\
    XLSX.utils.book_append_sheet(wb, ws, s.name.replace(new RegExp('[\\[\\]:*?/\\\\]', 'g'), '').slice(0, 31) || 'Sheet');
  }
  XLSX.writeFile(wb, `${filename}_${new Date().toISOString().slice(0, 10)}.xlsx`);
}
