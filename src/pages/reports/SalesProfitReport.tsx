import React, { useState, useEffect } from 'react';
import { getSalesProfitReport, getReturnsAdjustment } from '../../services/reportService';
import { type ReportPeriod, getReportDateRange, fmtCurrency } from '../../utils/reportUtils';
import { ReportTable } from './shared/ReportTable';
import { DateRangePicker } from './shared/DateRangePicker';
import { ExportBar } from './shared/ExportBar';
import { canSeeCostProfit } from '../../utils/profit';

export const SalesProfitReport: React.FC = () => {
  const [period, setPeriod] = useState<ReportPeriod>('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [data, setData] = useState<any[]>([]);
  const [returnedCost, setReturnedCost] = useState(0);
  const showCost = canSeeCostProfit();

  useEffect(() => {
    async function load() {
      const { from, to } = getReportDateRange(period, customFrom, customTo);
      const [res, ret] = await Promise.all([
        getSalesProfitReport(from || undefined, to || undefined),
        getReturnsAdjustment(from || undefined, to || undefined),
      ]);
      setData(res);
      setReturnedCost(ret.cogs);
    }
    load();
  }, [period, customFrom, customTo]);

  // Totals line up with the P&L: net COGS = cost of the lines below minus the
  // cost of returned stock that went back to the shelf.
  const totalCost = data.reduce((s, r) => s + Number(r.total_cost), 0);
  const netCogs = totalCost - returnedCost;

  const headers = [
    'Invoice', 'Product', 'Sold By', 'Qty', 'Selling Price',
    ...(showCost ? ['Cost Price'] : []),
    'Discount', 'Total Revenue',
    ...(showCost ? ['Total Cost', 'Profit (Cost)'] : []),
    'Profit (Selling Price)',
  ];
  const rows = data.map(r => [
    r.invoice_no, r.product, r.salesperson_name ?? '—', r.quantity,
    fmtCurrency(r.selling_price),
    ...(showCost ? [fmtCurrency(r.cost_price)] : []),
    fmtCurrency(r.discount), fmtCurrency(r.total_revenue),
    ...(showCost ? [fmtCurrency(r.total_cost), fmtCurrency(r.profit)] : []),
    fmtCurrency(r.selling_profit),
  ]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-bold text-white">Sales Profit Report</h2>
        <div className="flex items-center gap-3">
          <DateRangePicker value={period} onChange={setPeriod} customFrom={customFrom} customTo={customTo} onCustomChange={(f, t) => { setCustomFrom(f); setCustomTo(t); }} />
          <ExportBar filename="Sales_Profit_Report" headers={headers} rows={rows} />
        </div>
      </div>

      <ReportTable
        columns={[
          { header: 'Invoice', accessor: 'invoice_no' },
          { header: 'Product', accessor: 'product' },
          { header: 'Sold By', accessor: (r) => r.salesperson_name ?? '—', className: 'text-gray-400' },
          { header: 'Qty', accessor: 'quantity', className: 'text-center' },
          { header: 'Selling Price', accessor: (r) => fmtCurrency(r.selling_price), className: 'text-right' },
          ...(showCost ? [{ header: 'Cost Price', accessor: (r: any) => fmtCurrency(r.cost_price), className: 'text-right' }] : []),
          { header: 'Discount', accessor: (r) => (
            <span className={r.discount > 0 ? 'text-amber-400' : 'text-gray-500'}>
              {fmtCurrency(r.discount)}
            </span>
          ), className: 'text-right' },
          { header: 'Total Revenue', accessor: (r) => fmtCurrency(r.total_revenue), className: 'text-right text-white' },
          ...(showCost ? [
            { header: 'Total Cost', accessor: (r: any) => fmtCurrency(r.total_cost), className: 'text-right' },
            { header: 'Profit (Cost)', accessor: (r: any) => (
              <span className={r.profit >= 0 ? "text-green-400 font-bold" : "text-red-400 font-bold"}>
                {fmtCurrency(r.profit)}
              </span>
            ), className: 'text-right' },
          ] : []),
          { header: 'Profit (Selling Price)', accessor: (r) => (
            <span className={r.selling_profit >= 0 ? "text-green-400 font-bold" : "text-red-400 font-bold"}>
              {fmtCurrency(r.selling_profit)}
            </span>
          ), className: 'text-right' }
        ]}
        data={data}
        emptyMessage="No sales profit data found for this period."
      />

      {showCost && <div className="bg-[#171c23] rounded-2xl border border-[#2b313a] p-4 max-w-md ml-auto space-y-2 text-xs">
        <div className="flex justify-between"><span className="text-gray-400">Total cost of sales</span><span className="font-mono text-gray-200">{fmtCurrency(totalCost)}</span></div>
        <div className="flex justify-between"><span className="text-gray-400">Less: cost of returned stock</span><span className="font-mono text-gray-200">({fmtCurrency(returnedCost)})</span></div>
        <div className="flex justify-between border-t border-[#2b313a] pt-2 font-bold"><span className="text-white">Net COGS (same as Profit &amp; Loss)</span><span className="font-mono text-white">{fmtCurrency(netCogs)}</span></div>
      </div>}
    </div>
  );
};
