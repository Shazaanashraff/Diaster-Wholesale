import React, { useEffect, useState } from 'react';
import { ArrowLeftRight, RotateCcw } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { cn } from '../lib/utils';
import { ROLE_LABELS } from '../utils/permissions';

/** "admin" / "pos operator" / "Admin" -> "Admin" / "POS Operator". Unknown text is shown as-is. */
export function displayRole(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim();
  if (!text) return '—';
  const key = text.toLowerCase().replace(/\s+/g, '_');
  return (ROLE_LABELS as Record<string, string>)[key] ?? text;
}

export function fmtQtyCP(cartons: number, pieces: number): string {
  const c = Number(cartons || 0);
  const p = Number(pieces || 0);
  if (c > 0 && p > 0) return `${c}c + ${p}p`;
  if (c > 0) return `${c}c`;
  return `${p}p`;
}

export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-LK', { day: '2-digit', month: 'short', year: 'numeric' })}, ${d.toLocaleTimeString('en-LK', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
}

interface HistoryItem { name: string; cartons: number; pieces: number }
interface HistoryEntry {
  id: string;
  return_number: string;
  return_type: 'Return' | 'Exchange';
  status: string;
  reason: string;
  created_at: string;
  by: string;
  branch: string | null;
  fromInvoiceNo: string;
  exchangeInvoiceNo: string | null;
  returned: HistoryItem[];
  replacements: HistoryItem[];
}

interface Props {
  /** Bill whose return / exchange history to show. */
  invoiceId: string;
  className?: string;
}

/**
 * Every return and exchange done on a bill: date + time, items and quantities, who
 * did it (role) and the branch. For the original bill this includes returns taken
 * on its exchange bills (the chain is linked through sales_returns.root_invoice_id).
 * Renders nothing when the bill has no returns.
 */
export const BillReturnHistory: React.FC<Props> = ({ invoiceId, className }) => {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEntries(null);
    (async () => {
      const { data, error } = await supabase
        .from('sales_returns')
        .select(`
          id, return_number, return_type, status, reason, created_at, returned_by,
          exchange_invoice_no, workflow_snapshot,
          original:invoices!original_invoice_id(invoice_no),
          location:locations(name),
          sales_return_items(product_name, return_cartons, return_pieces)
        `)
        .or(`original_invoice_id.eq.${invoiceId},root_invoice_id.eq.${invoiceId}`)
        .order('created_at', { ascending: true });
      if (cancelled) return;
      if (error || !data) {
        // Never block the bill view because the history could not load.
        console.error('Return history failed to load:', error?.message);
        setEntries([]);
        return;
      }
      setEntries((data as any[]).map(r => {
        const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
        const snap = (r.workflow_snapshot ?? {}) as { replacement_items?: any[] };
        return {
          id: r.id,
          return_number: r.return_number,
          return_type: r.return_type,
          status: r.status,
          reason: r.reason ?? '',
          created_at: r.created_at,
          by: displayRole(r.returned_by),
          branch: one<{ name: string }>(r.location)?.name ?? null,
          fromInvoiceNo: one<{ invoice_no: string }>(r.original)?.invoice_no ?? '—',
          exchangeInvoiceNo: r.exchange_invoice_no ?? null,
          returned: ((r.sales_return_items ?? []) as any[]).map(i => ({
            name: i.product_name, cartons: Number(i.return_cartons ?? 0), pieces: Number(i.return_pieces ?? 0),
          })),
          replacements: (snap.replacement_items ?? []).map(i => ({
            name: i.product_name, cartons: Number(i.cartons ?? 0), pieces: Number(i.pieces ?? 0),
          })),
        } as HistoryEntry;
      }));
    })();
    return () => { cancelled = true; };
  }, [invoiceId]);

  if (!entries || entries.length === 0) return null;

  return (
    <div className={cn('rounded-xl border border-[#2b313a] bg-[#12161d] overflow-hidden', className)}>
      <div className="px-4 py-2.5 border-b border-[#2b313a] flex items-center gap-2">
        <RotateCcw size={12} className="text-amber-400" />
        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
          Returns & Exchanges on this bill ({entries.length})
        </p>
      </div>
      <div className="divide-y divide-[#2b313a]/60">
        {entries.map(e => (
          <div key={e.id} className={cn('px-4 py-3 space-y-1.5', e.status === 'Cancelled' && 'opacity-50')}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold text-white font-mono">{e.return_number}</span>
              <span className={cn('px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border',
                e.return_type === 'Exchange'
                  ? 'bg-blue-500/10 border-blue-500/20 text-blue-400'
                  : 'bg-amber-500/10 border-amber-500/20 text-amber-400')}>
                {e.return_type === 'Exchange' && <ArrowLeftRight size={8} className="inline mr-0.5 -mt-0.5" />}
                {e.return_type}
              </span>
              {e.status === 'Cancelled' && (
                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase border bg-gray-500/10 border-gray-500/20 text-gray-400">Cancelled</span>
              )}
              <span className="text-[11px] text-gray-500 ml-auto">{fmtDateTime(e.created_at)}</span>
            </div>
            <p className="text-[11px] text-gray-500">
              By <span className="text-gray-300 font-semibold">{e.by}</span>
              {e.branch && <> · {e.branch}</>}
              {e.fromInvoiceNo !== '—' && <> · on <span className="font-mono">{e.fromInvoiceNo}</span></>}
              {e.reason && <> · {e.reason}</>}
            </p>
            <ul className="text-xs text-gray-300 space-y-0.5">
              {e.returned.map((i, idx) => (
                <li key={`r${idx}`} className="flex justify-between gap-3">
                  <span className="truncate">↩ {i.name}</span>
                  <span className="font-mono text-amber-400 shrink-0">{fmtQtyCP(i.cartons, i.pieces)}</span>
                </li>
              ))}
              {e.replacements.map((i, idx) => (
                <li key={`x${idx}`} className="flex justify-between gap-3">
                  <span className="truncate">⇄ {i.name}{e.exchangeInvoiceNo ? ` (${e.exchangeInvoiceNo})` : ''}</span>
                  <span className="font-mono text-blue-400 shrink-0">{fmtQtyCP(i.cartons, i.pieces)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
};
