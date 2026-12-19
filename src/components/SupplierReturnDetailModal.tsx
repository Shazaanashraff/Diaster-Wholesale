import React, { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { getSupplierReturnById } from '../services/purchaseReturnService';
import type { SupplierReturn, SupplierReturnItem } from '../types';
import { cn } from '../lib/utils';

const money = (n: number) =>
  'LKR ' + Math.abs(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = (n: number) => n.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const STATUS_CLS: Record<string, string> = {
  pending: 'text-amber-400 bg-amber-500/10 border border-amber-500/20',
  completed: 'text-green-400 bg-green-500/10 border border-green-500/20',
  cancelled: 'text-red-400 bg-red-500/10 border border-red-500/20',
};

/** Plain-words description of how this return affected the supplier balance. */
export function describeSupplierSettlement(ret: SupplierReturn): string {
  if (ret.status === 'pending') return 'Pending - stock and the supplier balance change when the return is completed';
  if (ret.status === 'cancelled') return 'Cancelled - no stock or balance change';
  const credit = Number(ret.credit_lkr ?? 0);
  const diff = Number(ret.difference_lkr ?? 0);

  if (ret.return_type === 'exchange') {
    if (Math.abs(diff) < 0.01 || ret.settlement_type === 'even') return 'Even exchange - nothing to pay or credit';
    if (ret.settlement_type === 'payable') return `We owe the supplier ${money(diff)} extra - added to the supplier outstanding`;
    if (ret.settlement_type === 'credit_note') return `${money(diff)} credit note - taken off the supplier outstanding`;
    if (ret.settlement_type === 'refund') return `${money(diff)} refunded by the supplier in cash - outstanding unchanged`;
    return 'No settlement recorded';
  }
  if (credit > 0) return `${money(credit)} taken off the supplier outstanding (debit note)`;
  if (Number(ret.return_value_lkr) > 0) return 'Not yet posted to the supplier balance';
  return 'No credit recorded';
}

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="bg-[#1d222a] rounded-xl px-3 py-2.5 min-w-0">
    <p className="text-[10px] font-bold uppercase tracking-widest text-gray-500">{label}</p>
    <p className="text-[13px] text-white mt-0.5 break-words">{children}</p>
  </div>
);

const ItemTable: React.FC<{ title: string; tone: string; items: SupplierReturnItem[] }> = ({ title, tone, items }) => (
  <div>
    <p className={cn('text-[12px] font-bold uppercase tracking-widest mb-1.5', tone)}>{title}</p>
    <div className="rounded-xl border border-[#2b313a] overflow-hidden">
      <table className="w-full text-left text-[13px]">
        <thead>
          <tr className="bg-[#12161d] text-gray-500 uppercase text-[11px] tracking-widest">
            <th className="px-3 py-2 font-bold">Product</th>
            <th className="px-3 py-2 font-bold">Code</th>
            <th className="px-3 py-2 font-bold text-right">Qty</th>
            <th className="px-3 py-2 font-bold text-right">Cost</th>
            <th className="px-3 py-2 font-bold text-right">Amount</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#2b313a]/60">
          {items.length === 0 ? (
            <tr><td colSpan={5} className="px-3 py-3 text-center text-gray-600">No items</td></tr>
          ) : items.map(i => (
            <tr key={i.id} className="text-gray-300">
              <td className="px-3 py-2 min-w-0 break-words">{i.products?.name ?? 'Unknown'}</td>
              <td className="px-3 py-2 font-mono text-gray-500">{i.products?.item_code ?? '-'}</td>
              <td className="px-3 py-2 text-right font-mono">{i.quantity}</td>
              <td className="px-3 py-2 text-right font-mono">{num(Number(i.unit_value_lkr))}</td>
              <td className="px-3 py-2 text-right font-mono font-bold text-white">{num(i.quantity * Number(i.unit_value_lkr))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);

/**
 * Full details of one supplier return, like the customer-return history: supplier, PO,
 * date, who did it, the items (product, code, qty, cost, amount), totals and settlement.
 */
export const SupplierReturnDetailModal: React.FC<{ returnId: string | null; onClose: () => void }> = ({ returnId, onClose }) => {
  const [data, setData] = useState<{ ret: SupplierReturn; items: SupplierReturnItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!returnId) return;
    let cancelled = false;
    setData(null); setError(null);
    getSupplierReturnById(returnId)
      .then(d => { if (!cancelled) setData(d); })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'Failed to load'); });
    return () => { cancelled = true; };
  }, [returnId]);

  if (!returnId) return null;

  const ret = data?.ret;
  const returned = (data?.items ?? []).filter(i => i.item_type === 'return');
  const replaced = (data?.items ?? []).filter(i => i.item_type === 'replacement');
  const returnedTotal = returned.reduce((s, i) => s + i.quantity * Number(i.unit_value_lkr), 0);
  const replacedTotal = replaced.reduce((s, i) => s + i.quantity * Number(i.unit_value_lkr), 0);
  const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

  return (
    <>
      <div className="fixed inset-0 z-[180] bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-0 z-[190] flex items-center justify-center p-4 pointer-events-none">
        <div className="pointer-events-auto bg-[#171c23] border border-[#2b313a] rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl" style={{ animation: 'posFadeIn 180ms ease' }}>
          <div className="flex items-center justify-between p-5 border-b border-[#2b313a]">
            <div className="flex items-center gap-3">
              <h3 className="font-bold text-white text-lg font-mono">{ret?.reference ?? 'Supplier return'}</h3>
              {ret && (
                <>
                  <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wide', STATUS_CLS[ret.status])}>{ret.status}</span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wide text-blue-400 bg-blue-500/10 border border-blue-500/20">{ret.return_type}</span>
                </>
              )}
            </div>
            <button onClick={onClose} className="p-1.5 rounded-lg text-gray-500 hover:text-white hover:bg-[#2b313a] transition-colors"><X size={16} /></button>
          </div>

          <div className="p-5 overflow-y-auto custom-scrollbar space-y-4">
            {error && <p className="text-sm text-red-400">Could not load this return: {error}</p>}
            {!data && !error && <div className="flex justify-center py-10"><Loader2 size={18} className="animate-spin text-primary" /></div>}

            {ret && (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <Field label="Supplier">{ret.suppliers?.name ?? '—'}</Field>
                  <Field label="PO number">{ret.purchases?.reference ?? <span className="text-amber-400">Not linked</span>}</Field>
                  <Field label="Date">{when(ret.created_at)}</Field>
                  <Field label="Raised by">{ret.created_by || '—'}</Field>
                  <Field label="Completed by">{ret.status === 'completed' ? (ret.completed_by || '—') : '—'}</Field>
                  <Field label="Completed on">{ret.status === 'completed' ? when(ret.completed_at) : '—'}</Field>
                </div>

                <ItemTable title="Returned items" tone="text-amber-400" items={returned} />
                {ret.return_type === 'exchange' && <ItemTable title="Replacement items" tone="text-blue-400" items={replaced} />}

                <div className="rounded-xl border border-[#2b313a] bg-[#12161d] px-4 py-3 space-y-1.5 text-[14px]">
                  <div className="flex justify-between"><span className="text-gray-400">Returned value</span><span className="font-mono font-bold text-white">{money(returnedTotal)}</span></div>
                  {ret.return_type === 'exchange' && (
                    <>
                      <div className="flex justify-between"><span className="text-gray-400">Replacement value</span><span className="font-mono font-bold text-white">{money(replacedTotal)}</span></div>
                      <div className="flex justify-between border-t border-[#2b313a] pt-1.5">
                        <span className="text-gray-400">{returnedTotal - replacedTotal > 0.009 ? 'Supplier owes us' : returnedTotal - replacedTotal < -0.009 ? 'We owe supplier' : 'Difference'}</span>
                        <span className="font-mono font-bold text-white">{money(returnedTotal - replacedTotal)}</span>
                      </div>
                    </>
                  )}
                  <div className="flex justify-between gap-4 border-t border-[#2b313a] pt-1.5">
                    <span className="text-gray-400 shrink-0">Settlement</span>
                    <span className="text-right text-blue-300">{describeSupplierSettlement(ret)}</span>
                  </div>
                  {ret.settlement_notes && <div className="flex justify-between gap-4"><span className="text-gray-400 shrink-0">Settlement notes</span><span className="text-right text-gray-300">{ret.settlement_notes}</span></div>}
                  {ret.notes && <div className="flex justify-between gap-4"><span className="text-gray-400 shrink-0">Notes</span><span className="text-right text-gray-300">{ret.notes}</span></div>}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
};
