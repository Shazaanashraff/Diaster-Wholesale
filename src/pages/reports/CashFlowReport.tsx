import React, { useState, useEffect } from 'react';
import { supabase } from '../../lib/supabase';
import { fetchAllRows } from '../../lib/fetchAllRows';
import { type ReportPeriod, getReportDateRange, fmtCurrency, fmtDate } from '../../utils/reportUtils';
import { ReportTable } from './shared/ReportTable';
import { DateRangePicker } from './shared/DateRangePicker';
import { ExportBar } from './shared/ExportBar';
import { ArrowDownLeft, ArrowUpRight, Wallet } from 'lucide-react';
import { ReportKPICard } from './shared/ReportKPICard';

interface CashFlowTransaction {
  amount: number;
  created_at: string;
  type: 'IN' | 'OUT';
  label: string;
  method?: string;
}

export const CashFlowReport: React.FC = () => {
  const [period, setPeriod] = useState<ReportPeriod>('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [data, setData] = useState<{
    cashIn: number;
    cashOut: number;
    transactions: CashFlowTransaction[];
  }>({ cashIn: 0, cashOut: 0, transactions: [] });

  useEffect(() => {
    async function load() {
      const { from, to } = getReportDateRange(period, customFrom, customTo);
      
      // Paged: one API response is capped at 1000 rows.
      const [paymentRows, expenseRows] = await Promise.all([
        fetchAllRows<any>((lo, hi) =>
          supabase.from('payments').select('amount, created_at, method, payment_type').gte('created_at', from || '').lte('created_at', to || '').order('created_at', { ascending: false }).order('id').range(lo, hi)
        ).catch(() => [] as any[]),
        fetchAllRows<any>((lo, hi) =>
          supabase.from('expenses').select('amount, created_at').gte('created_at', from || '').lte('created_at', to || '').order('created_at', { ascending: false }).order('id').range(lo, hi)
        ).catch(() => [] as any[]),
      ]);

      // Manual balance adjustments are a ledger correction, not real cash movement.
      const realPayments = paymentRows.filter(p => p.payment_type !== 'manual_adjustment');
      const inData: CashFlowTransaction[] = realPayments.map(p => ({ ...p, type: 'IN', label: 'Sales Receipt' } as CashFlowTransaction));
      const outData: CashFlowTransaction[] = expenseRows.map((e: any) => ({ ...e, type: 'OUT', label: 'Expense' } as CashFlowTransaction));

      const all = [...inData, ...outData].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      
      const cashIn = inData.reduce((sum, p) => sum + Number(p.amount), 0);
      const cashOut = outData.reduce((sum, e) => sum + Number(e.amount), 0);

      setData({ cashIn, cashOut, transactions: all });
    }
    load();
  }, [period, customFrom, customTo]);

  const headers = ['Date', 'Type', 'Description', 'Amount'];
  const rows = data.transactions.map((r) => [
    fmtDate(r.created_at), r.type, r.label, fmtCurrency(r.amount)
  ]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-bold text-white">Cash Flow Report</h2>
        <div className="flex items-center gap-3">
          <DateRangePicker value={period} onChange={setPeriod} customFrom={customFrom} customTo={customTo} onCustomChange={(f, t) => { setCustomFrom(f); setCustomTo(t); }} />
          <ExportBar filename="Cash_Flow_Report" headers={headers} rows={rows} />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <ReportKPICard label="Cash In" value={data.cashIn} prefix="LKR " icon={ArrowDownLeft} color="bg-green-600" />
        <ReportKPICard label="Cash Out" value={data.cashOut} prefix="LKR " icon={ArrowUpRight} color="bg-red-600" />
        <ReportKPICard label="Net Flow" value={data.cashIn - data.cashOut} prefix="LKR " icon={Wallet} color="bg-blue-600" />
      </div>

      <ReportTable<CashFlowTransaction>
        columns={[
          { header: 'Date', accessor: (r) => fmtDate(r.created_at) },
          { header: 'Type', accessor: (r) => (
            <span className={r.type === 'IN' ? "text-green-400 font-bold" : "text-red-400 font-bold"}>
              {r.type}
            </span>
          )},
          { header: 'Description', accessor: 'label' },
          { header: 'Amount', accessor: (r) => fmtCurrency(r.amount), className: 'text-right font-mono' }
        ]}
        data={data.transactions}
        emptyMessage="No cash flow transactions found for this period."
      />
    </div>
  );
};
