import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { cn } from '../lib/utils';
import { fmtQtyCP } from './BillReturnHistory';

const money = (n: number) =>
  'LKR ' + Math.abs(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface ReturnDetailSource {
  id: string;
  return_type: 'Return' | 'Exchange';
  status: string;
  resolution_type: string | null;
  refund_amount: number;
  credit_adjustment: number;
  exchange_difference: number | null;
  exchange_invoice_no: string | null;
  settlement_type: string | null;
}

interface Line {
  product: string;
  code: string;
  cartons: number;
  pieces: number;
  rate: number;
  amount: number;
}

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);

/** Plain-words description of how the money for this return was settled. */
export function describeSettlement(ret: ReturnDetailSource, snapshotMethod: string | null): string {
  const credit = Math.max(0, -Number(ret.credit_adjustment || 0));
  const cash = Number(ret.refund_amount || 0);
  const method = snapshotMethod === 'bank_transfer' ? 'bank transfer' : snapshotMethod === 'credit' ? 'customer account' : (snapshotMethod ?? 'cash');

  if (ret.return_type === 'Exchange') {
    const diff = Number(ret.exchange_difference ?? 0);
    if (ret.settlement_type === 'EvenExchange' || Math.abs(diff) < 0.01) return 'Even exchange - nothing to pay or refund';
    if (diff > 0) {
      return method === 'customer account'
        ? `Customer owes ${money(diff)} extra - added to the customer account`
        : `Customer paid ${money(diff)} extra by ${method}`;
    }
    return method === 'customer account'
      ? `${money(diff)} credited to the customer account`
      : `${money(diff)} refunded by ${method}`;
  }

  if (ret.status === 'Pending') return 'Pending - waiting for the damaged item to be marked Repaired or Replaced';
  if (ret.resolution_type === 'Repaired') return 'Repaired and given back - no money moved';
  if (ret.resolution_type === 'Replaced') return 'Replaced from stock - no money moved';
  if (credit > 0 && cash > 0) return `${money(credit)} credited to the customer account, ${money(cash)} refunded in cash`;
  if (credit > 0) return `${money(credit)} credited to the customer account (taken off the unpaid bill)`;
  if (cash > 0) return `${money(cash)} refunded in cash`;
  return 'No credit or refund was recorded';
}

/**
 * What a return actually contained: the items that came back, the items given in an
 * exchange (product, code, qty, rate, amount), the totals and how it was settled.
 */
export const ReturnDetailPanel: React.FC<{ ret: ReturnDetailSource }> = ({ ret }) => {
  const [returned, setReturned] = useState<Line[] | null>(null);
  const [given, setGiven] = useState<Line[]>([]);
  const [snapshotMethod, setSnapshotMethod] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReturned(null); setGiven([]); setError(null);
    (async () => {
      const { data: rows, error: itemsErr } = await supabase
        .from('sales_return_items')
        .select('product_name, return_cartons, return_pieces, unit_price, total, products(item_code, pieces_per_carton)')
        .eq('return_id', ret.id);
      if (cancelled) return;
      if (itemsErr) { setError(itemsErr.message); setReturned([]); return; }

      setReturned(((rows ?? []) as any[]).map(r => {
        const prod = one<{ item_code?: string }>(r.products);
        return {
          product: r.product_name ?? 'Unknown',
          code: prod?.item_code ?? '-',
          cartons: Number(r.return_cartons ?? 0),
          pieces: Number(r.return_pieces ?? 0),
          rate: Number(r.unit_price ?? 0),
          amount: Number(r.total ?? 0),
        };
      }));

      if (ret.return_type !== 'Exchange') return;

      const { data: ret2 } = await supabase
        .from('sales_returns')
        .select('workflow_snapshot, exchange_invoice_id')
        .eq('id', ret.id)
        .single();
      if (cancelled) return;
      const snap = ((ret2 as any)?.workflow_snapshot ?? {}) as { settlement_method?: string; replacement_items?: any[] };
      setSnapshotMethod(snap.settlement_method ?? null);

      // Prefer the real exchange bill (it has the rate and amount that were charged).
      let excId: string | null = (ret2 as any)?.exchange_invoice_id ?? null;
      if (!excId && ret.exchange_invoice_no) {
        const { data: inv } = await supabase.from('invoices').select('id').eq('invoice_no', ret.exchange_invoice_no).maybeSingle();
        excId = (inv as any)?.id ?? null;
      }
      let lines: Line[] = [];
      if (excId) {
        const { data: excItems } = await supabase
          .from('invoice_items')
          .select('cartons, pieces, unit_price, total, products(name, item_code)')
          .eq('invoice_id', excId)
          .gte('unit_price', 0);
        lines = ((excItems ?? []) as any[]).map(i => {
          const prod = one<{ name?: string; item_code?: string }>(i.products);
          return {
            product: prod?.name ?? 'Unknown',
            code: prod?.item_code ?? '-',
            cartons: Number(i.cartons ?? 0),
            pieces: Number(i.pieces ?? 0),
            rate: Number(i.unit_price ?? 0),
            amount: Number(i.total ?? 0),
          };
        });
      }
      if (lines.length === 0) {
        // Exchange bill gone (e.g. the exchange was undone): fall back to what was saved with the return.
        lines = (snap.replacement_items ?? []).map(i => {
          const ppc = Number(i.pieces_per_carton ?? 1) || 1;
          const qty = Number(i.cartons ?? 0) * ppc + Number(i.pieces ?? 0);
          return {
            product: i.product_name ?? 'Unknown',
            code: '-',
            cartons: Number(i.cartons ?? 0),
            pieces: Number(i.pieces ?? 0),
            rate: Number(i.unit_price ?? 0),
            amount: Number(i.unit_price ?? 0) * qty,
          };
        });
      }
      if (!cancelled) setGiven(lines);
    })().catch(err => { if (!cancelled) { setError(err instanceof Error ? err.message : 'Failed to load'); setReturned([]); } });
    return () => { cancelled = true; };
  }, [ret.id, ret.return_type, ret.exchange_invoice_no]);

  if (returned === null) {
    return <div className="flex items-center justify-center py-4"><Loader2 size={14} className="animate-spin text-primary" /></div>;
  }

  const returnedValue = returned.reduce((s, l) => s + l.amount, 0);
  const givenValue = given.reduce((s, l) => s + l.amount, 0);

  const table = (title: string, lines: Line[], tone: string) => (
    <div>
      <p className={cn('text-[13px] font-bold uppercase tracking-widest mb-1.5', tone)}>{title}</p>
      <div className="rounded-xl border border-[#2b313a] overflow-hidden">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="bg-[#12161d] text-gray-500 uppercase text-[11px] tracking-widest">
              <th className="px-3 py-2 font-bold">Product</th>
              <th className="px-3 py-2 font-bold">Code</th>
              <th className="px-3 py-2 font-bold text-right">Qty</th>
              <th className="px-3 py-2 font-bold text-right">Rate</th>
              <th className="px-3 py-2 font-bold text-right">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#2b313a]/60">
            {lines.length === 0 ? (
              <tr><td colSpan={5} className="px-3 py-3 text-center text-gray-600">No items</td></tr>
            ) : lines.map((l, i) => (
              <tr key={i} className="text-gray-300">
                <td className="px-3 py-2 min-w-0 break-words">{l.product}</td>
                <td className="px-3 py-2 font-mono text-gray-500">{l.code}</td>
                <td className="px-3 py-2 text-right font-mono">{fmtQtyCP(l.cartons, l.pieces)}</td>
                <td className="px-3 py-2 text-right font-mono">{l.rate.toLocaleString('en-LK', { minimumFractionDigits: 2 })}</td>
                <td className="px-3 py-2 text-right font-mono font-bold text-white">{l.amount.toLocaleString('en-LK', { minimumFractionDigits: 2 })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <div className="space-y-3">
      {error && <p className="text-[13px] text-red-400">Could not load all items: {error}</p>}
      {table('Returned items', returned, 'text-amber-400')}
      {ret.return_type === 'Exchange' && table('Given in exchange', given, 'text-blue-400')}

      <div className="rounded-xl border border-[#2b313a] bg-[#12161d] px-4 py-3 space-y-1.5 text-[14px]">
        <div className="flex justify-between"><span className="text-gray-400">Returned value</span><span className="font-mono font-bold text-white">{money(returnedValue)}</span></div>
        {ret.return_type === 'Exchange' && (
          <>
            <div className="flex justify-between"><span className="text-gray-400">New items value</span><span className="font-mono font-bold text-white">{money(givenValue)}</span></div>
            <div className="flex justify-between border-t border-[#2b313a] pt-1.5">
              <span className="text-gray-400">
                {Number(ret.exchange_difference ?? 0) > 0.009 ? 'Balance paid by customer' : Number(ret.exchange_difference ?? 0) < -0.009 ? 'Balance refunded' : 'Balance'}
              </span>
              <span className="font-mono font-bold text-white">{money(Number(ret.exchange_difference ?? 0))}</span>
            </div>
          </>
        )}
        <div className="flex justify-between gap-4 border-t border-[#2b313a] pt-1.5">
          <span className="text-gray-400 shrink-0">Settlement</span>
          <span className="text-right text-blue-300">{describeSettlement(ret, snapshotMethod)}</span>
        </div>
      </div>
    </div>
  );
};
