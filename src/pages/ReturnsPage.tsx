import React, { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { getProducts } from '../services/productService';
import { getSalespeople, type Salesperson } from '../services/salespersonService';
import { getCustomerById } from '../services/customerService';
import { isOverCreditLimit, getRemainingCredit } from '../utils/creditCheck';
import type { Customer } from '../types';
import { usePermissions } from '../utils/permissions';
import { displayRole, fmtDateTime } from '../components/BillReturnHistory';
import { ReturnDetailPanel } from '../components/ReturnDetailPanel';
import { cn } from '../lib/utils';
import {
  Search, RotateCcw, ChevronDown, ChevronUp, RefreshCw,
  AlertCircle, CheckCircle2, XCircle, ArrowLeftRight,
  Trash2, Loader2, Plus, X,
} from 'lucide-react';

// ─── Types ─────────────────────────────────────────────────────────────────────

interface InvoiceRow {
  id: string;
  invoice_no: string;
  customer_name: string;
  customer_id: string;
  total: number;
  created_at: string;
  payment_status: string;
  items: InvoiceItemRow[];
  /** Some earlier (non-cancelled) return/exchange already took items off this bill. */
  returned_before: boolean;
}

interface InvoiceItemRow {
  id: string;
  product_id: string;
  product_name: string;
  item_code: string;
  cartons: number;
  pieces: number;
  unit_price: number;
  total: number;
  pieces_per_carton: number;
  /** Total pieces sold on this line (cartons × pieces-per-carton + loose pieces). */
  sold_pieces: number;
  /** Pieces still returnable = sold minus what earlier non-cancelled returns already took. */
  remaining_pieces: number;
}

interface SelectedReturnItem {
  invoice_item_id: string;
  product_id: string;
  product_name: string;
  unit_price: number;
  /** Most pieces that can still be returned on this line (remaining quantity). */
  max_total_pieces: number;
  sold_pieces: number;
  pieces_per_carton: number;
  return_cartons: number;
  return_pieces: number;
}

interface ReplacementItem {
  id: string;
  product_id: string;
  product_name: string;
  cartons: number;
  pieces: number;
  unit_price: number;
  pieces_per_carton: number;
}

interface SalesReturn {
  id: string;
  return_number: string;
  original_invoice_id: string;
  original_invoice_no: string;
  customer_name: string;
  return_type: 'Return' | 'Exchange';
  reason: string;
  status: 'Pending' | 'Completed' | 'Cancelled';
  resolution_type: string | null;
  refund_amount: number;
  exchange_invoice_no: string | null;
  exchange_difference: number | null;
  settlement_type: string | null;
  credit_adjustment: number;
  /** Value of the items returned (sum of the saved line totals = returned qty x the bill's rate). */
  return_value: number;
  customer_id: string | null;
  returned_by: string;
  created_at: string;
  branch: string | null;
  old_bill_override: boolean;
}

/** Normal staff can return bills up to 10 days old; Admin/Accountant up to 6 months. */
const STANDARD_RETURN_WINDOW_DAYS = 10;
const EXTENDED_RETURN_WINDOW_MONTHS = 6;

function startOfDayDaysAgo(days: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(0, 0, 0, 0);
  return d;
}
function startOfDayMonthsAgo(months: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Pieces already returned per invoice line, across EVERY earlier non-cancelled return or
 * exchange on those bills. (sales_return_items.invoice_item_id links a returned line back
 * to the exact bill line, so several returns on one bill add up correctly.)
 */
async function loadReturnedPieces(
  invoiceIds: string[],
  ppcByItemId: Map<string, number>,
): Promise<Map<string, number>> {
  const returned = new Map<string, number>();
  if (invoiceIds.length === 0) return returned;
  const { data } = await supabase
    .from('sales_returns')
    .select('status, sales_return_items(invoice_item_id, return_cartons, return_pieces)')
    .in('original_invoice_id', invoiceIds)
    .neq('status', 'Cancelled');
  for (const ret of (data ?? []) as any[]) {
    for (const it of ret.sales_return_items ?? []) {
      if (!it.invoice_item_id) continue;
      const ppc = ppcByItemId.get(it.invoice_item_id) || 1;
      const pieces = Number(it.return_cartons ?? 0) * ppc + Number(it.return_pieces ?? 0);
      returned.set(it.invoice_item_id, (returned.get(it.invoice_item_id) ?? 0) + pieces);
    }
  }
  return returned;
}

/** The original bill an exchange chain started from (a bill that is not an exchange result is its own root). */
async function resolveRootInvoiceId(invoiceId: string): Promise<string> {
  const { data } = await supabase
    .from('sales_returns')
    .select('root_invoice_id, original_invoice_id')
    .eq('exchange_invoice_id', invoiceId)
    .order('created_at', { ascending: false })
    .limit(1);
  const row = (data ?? [])[0] as { root_invoice_id: string | null; original_invoice_id: string } | undefined;
  return row?.root_invoice_id ?? row?.original_invoice_id ?? invoiceId;
}

const RETURN_REASONS = ['Damaged', 'Defective', 'Wrong Item', 'Customer Changed Mind', 'Other'];

const STATUS_CONFIG = {
  Pending:   { color: 'text-amber-400',  badge: 'bg-amber-500/10 border border-amber-500/20 text-amber-400',   icon: AlertCircle },
  Completed: { color: 'text-green-400',  badge: 'bg-green-500/10 border border-green-500/20 text-green-400',   icon: CheckCircle2 },
  Cancelled: { color: 'text-gray-500',   badge: 'bg-gray-500/10 border border-gray-500/20 text-gray-500',      icon: XCircle },
};

const fmt = (n: number) =>
  'LKR ' + Math.abs(n).toLocaleString('en-LK', { minimumFractionDigits: 2 });

// ─── Helpers ───────────────────────────────────────────────────────────────────

async function restoreStock(productId: string, cartons: number, pieces: number, piecesPerCarton: number, _reason: string) {
  const totalPieces = cartons * (piecesPerCarton || 1) + pieces;
  if (totalPieces <= 0) return;
  // Use restore_stock_to_batch so stock_batches is updated (same as cancelInvoice).
  // This makes rollback via deduct_stock_fifo correct.
  const { error } = await supabase.rpc('restore_stock_to_batch', {
    p_batch_id: null,
    p_product_id: productId,
    p_units: totalPieces,
  });
  if (error) throw new Error(`Stock restore failed: ${error.message}`);
}

async function deductStock(productId: string, totalPieces: number) {
  if (totalPieces <= 0) return;
  const { error } = await supabase.rpc('deduct_stock_fifo', {
    p_product_id: productId,
    p_units: totalPieces,
  });
  if (error) throw new Error(`Stock deduction failed: ${error.message}`);
}

// ─── Main Component ────────────────────────────────────────────────────────────

export const ReturnsPage: React.FC = () => {
  const { role, roleLabel } = usePermissions();
  // Admin and Accountant share the extended (6 month) return window; everyone else gets 10 days.
  const isAdmin = role === 'admin' || role === 'accountant';
  const [shopLocation, setShopLocation] = useState<{ id: string; name: string } | null>(null);
  const [rootInvoiceId, setRootInvoiceId] = useState<string | null>(null);

  const [tab, setTab] = useState<'new' | 'history'>('new');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null);

  // Step 1
  const [searchTerm, setSearchTerm] = useState('');
  const [searchDate, setSearchDate] = useState('');
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState<InvoiceRow | null>(null);

  // Step 2
  const [returnItems, setReturnItems] = useState<SelectedReturnItem[]>([]);
  const [returnType, setReturnType] = useState<'Return' | 'Exchange'>('Return');
  const [reason, setReason] = useState(RETURN_REASONS[0]);
  const [replacements, setReplacements] = useState<ReplacementItem[]>([]);
  const [settlementMethod, setSettlementMethod] = useState('cash');
  const [settlementBank, setSettlementBank] = useState('');
  const [products, setProducts] = useState<Array<{ id: string; name: string; item_code?: string; pieces_per_carton: number; wholesale_price: number }>>([]);
  const [productSearch, setProductSearch] = useState('');
  const [salespeople, setSalespeople] = useState<Salesperson[]>([]);
  const [selectedSalespersonId, setSelectedSalespersonId] = useState<string>('');
  const [paidSoFar, setPaidSoFar] = useState(0);
  // Credit already released to the customer by EARLIER returns on this bill (so a second return
  // can't release the same unpaid balance again).
  const [creditReleasedBefore, setCreditReleasedBefore] = useState(0);
  const [returnCustomer, setReturnCustomer] = useState<Customer | null>(null);

  // Submit
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitResult, setSubmitResult] = useState<{ returnNumber: string; exchangeInvoiceNo?: string } | null>(null);

  // History
  const [returns, setReturns] = useState<SalesReturn[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [completing, setCompleting] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);

  const showToast = (msg: string, ok = true) => {
    setToast({ msg, ok });
    setTimeout(() => setToast(null), 3000);
  };

  // ─── Invoice search ──────────────────────────────────────────────────────

  const searchInvoices = useCallback(async () => {
    setSearchLoading(true);

    let q = supabase
      .from('invoices')
      .select(`
        id, invoice_no, total, payment_status, created_at, customer_id,
        customers(name),
        invoice_items(
          id, product_id, cartons, pieces, unit_price, total,
          products(name, item_code, pieces_per_carton)
        )
      `)
      .order('created_at', { ascending: false })
      .limit(60);

    // The return window ALWAYS applies — picking an older date must not get around it.
    const windowStart = isAdmin
      ? startOfDayMonthsAgo(EXTENDED_RETURN_WINDOW_MONTHS)
      : startOfDayDaysAgo(STANDARD_RETURN_WINDOW_DAYS);
    q = q.gte('created_at', windowStart.toISOString());
    if (searchDate) {
      q = q.gte('created_at', `${searchDate}T00:00:00`).lte('created_at', `${searchDate}T23:59:59`);
    }

    if (searchTerm.trim()) q = q.ilike('invoice_no', `%${searchTerm.trim()}%`);

    const { data, error } = await q;
    if (!error && data) {
      const rows: InvoiceRow[] = (data as any[]).map(inv => {
        const customer = Array.isArray(inv.customers) ? inv.customers[0] : inv.customers;
        const items: InvoiceItemRow[] = (inv.invoice_items ?? [])
          .filter((ii: any) => Number(ii.unit_price ?? 0) >= 0)
          .map((ii: any) => {
            const prod = Array.isArray(ii.products) ? ii.products[0] : ii.products;
            const ppc = Number(prod?.pieces_per_carton ?? 1) || 1;
            const sold = Number(ii.cartons ?? 0) * ppc + Number(ii.pieces ?? 0);
            return {
              id: ii.id, product_id: ii.product_id,
              product_name: prod?.name ?? 'Unknown',
              item_code: prod?.item_code ?? '—',
              cartons: Number(ii.cartons ?? 0),
              pieces: Number(ii.pieces ?? 0),
              unit_price: Number(ii.unit_price ?? 0),
              total: Number(ii.total ?? 0),
              pieces_per_carton: ppc,
              sold_pieces: sold,
              remaining_pieces: sold,
            };
          });
        return {
          id: inv.id, invoice_no: inv.invoice_no,
          customer_id: inv.customer_id,
          customer_name: customer?.name ?? 'Unknown',
          total: Number(inv.total ?? 0),
          created_at: inv.created_at,
          payment_status: inv.payment_status,
          items,
          returned_before: false,
        };
      });

      // Take earlier returns/exchanges off each line. A bill stays available for more
      // returns until every line has been returned in full.
      const ppcByItemId = new Map<string, number>();
      rows.forEach(r => r.items.forEach(i => ppcByItemId.set(i.id, i.pieces_per_carton)));
      const returnedPieces = await loadReturnedPieces(rows.map(r => r.id), ppcByItemId);
      for (const r of rows) {
        for (const i of r.items) {
          const already = returnedPieces.get(i.id) ?? 0;
          if (already > 0) r.returned_before = true;
          i.remaining_pieces = Math.max(0, i.sold_pieces - already);
        }
        r.items = r.items.filter(i => i.remaining_pieces > 0);
      }
      setInvoices(rows.filter(r => r.payment_status === 'cancelled' || r.items.length > 0));
    }
    setSearchLoading(false);
  }, [searchTerm, searchDate, isAdmin]);

  useEffect(() => {
    const t = setTimeout(searchInvoices, 400);
    return () => clearTimeout(t);
  }, [searchInvoices]);

  useEffect(() => {
    getSalespeople().then(setSalespeople).catch(() => {});
  }, []);

  // Branch for the return record: returned stock goes back into the shop.
  useEffect(() => {
    supabase
      .from('locations')
      .select('id, name')
      .eq('type', 'shop')
      .order('created_at', { ascending: true })
      .limit(1)
      .then(({ data }) => { if (data && data[0]) setShopLocation(data[0] as { id: string; name: string }); });
  }, []);

  useEffect(() => {
    if (returnType !== 'Exchange') return;
    getProducts().then(list => setProducts(list as any[]));
  }, [returnType]);

  // How much of the original invoice was actually paid (cash/bank/completed
  // cheque) — drives the credit-vs-cash split on a return, and the customer
  // record for the exchange credit-limit check.
  useEffect(() => {
    if (!selectedInvoice) { setPaidSoFar(0); setCreditReleasedBefore(0); setReturnCustomer(null); return; }
    let cancelled = false;

    supabase
      .from('payments')
      .select('amount, cheque_status')
      .eq('invoice_id', selectedInvoice.id)
      .then(({ data }) => {
        if (cancelled) return;
        // Money the customer actually paid in. Earlier cash refunds (negative rows) are not
        // "unpaid" — leave them out so each return is split against the same paid amount.
        const paid = ((data ?? []) as Array<{ amount: number; cheque_status: string | null }>)
          .filter(p => Number(p.amount || 0) > 0 && (p.cheque_status == null || p.cheque_status === 'completed'))
          .reduce((s, p) => s + Number(p.amount || 0), 0);
        setPaidSoFar(paid);
      });

    supabase
      .from('sales_returns')
      .select('credit_adjustment')
      .eq('original_invoice_id', selectedInvoice.id)
      .eq('return_type', 'Return')
      .neq('status', 'Cancelled')
      .then(({ data }) => {
        if (cancelled) return;
        const released = ((data ?? []) as Array<{ credit_adjustment: number | null }>)
          .reduce((sum, r) => sum + Math.max(0, -Number(r.credit_adjustment ?? 0)), 0);
        setCreditReleasedBefore(released);
      });

    if (selectedInvoice.customer_id) {
      getCustomerById(selectedInvoice.customer_id)
        .then(c => { if (!cancelled) setReturnCustomer(c); })
        .catch(() => { if (!cancelled) setReturnCustomer(null); });
    } else {
      setReturnCustomer(null);
    }

    return () => { cancelled = true; };
  }, [selectedInvoice]);

  // ─── History ──────────────────────────────────────────────────────────────

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    const { data, error } = await supabase
      .from('sales_returns')
      .select(`
        id, return_number, original_invoice_id, return_type, reason,
        status, resolution_type, refund_amount, exchange_invoice_no,
        exchange_difference, settlement_type, credit_adjustment, returned_by, created_at,
        old_bill_override,
        location:locations(name),
        sales_return_items(total),
        invoices!original_invoice_id(invoice_no, customer_id, customers(name))
      `)
      .order('created_at', { ascending: false })
      .limit(100);

    if (!error && data) {
      setReturns((data as any[]).map(r => {
        const inv = Array.isArray(r.invoices) ? r.invoices[0] : r.invoices;
        const cust = Array.isArray(inv?.customers) ? inv?.customers[0] : inv?.customers;
        return {
          ...r,
          original_invoice_no: inv?.invoice_no ?? '—',
          customer_name: cust?.name ?? 'Unknown',
          customer_id: inv?.customer_id ?? null,
          branch: (Array.isArray(r.location) ? r.location[0] : r.location)?.name ?? null,
          old_bill_override: !!r.old_bill_override,
          refund_amount: Number(r.refund_amount ?? 0),
          exchange_difference: r.exchange_difference != null ? Number(r.exchange_difference) : null,
          credit_adjustment: Number(r.credit_adjustment ?? 0),
          return_value: ((r.sales_return_items ?? []) as Array<{ total: number | string }>)
            .reduce((sum, it) => sum + Math.abs(Number(it.total ?? 0)), 0),
        };
      }));
    }
    setHistoryLoading(false);
  }, []);

  useEffect(() => { if (tab === 'history') loadHistory(); }, [tab, loadHistory]);

  // ─── Item helpers ─────────────────────────────────────────────────────────

  function selectInvoice(inv: InvoiceRow) {
    setSelectedInvoice(inv); setReturnItems([]); setReplacements([]); setStep(2);
    // Exchange bills link back to the bill the chain started from.
    setRootInvoiceId(null);
    resolveRootInvoiceId(inv.id).then(setRootInvoiceId).catch(() => setRootInvoiceId(inv.id));
  }

  function addReturnItem(ii: InvoiceItemRow) {
    if (returnItems.find(r => r.invoice_item_id === ii.id)) return;
    const ppc = ii.pieces_per_carton || 1;
    setReturnItems(prev => [...prev, {
      invoice_item_id: ii.id, product_id: ii.product_id,
      product_name: ii.product_name, unit_price: ii.unit_price,
      max_total_pieces: ii.remaining_pieces,
      sold_pieces: ii.sold_pieces,
      pieces_per_carton: ppc,
      // Start with everything that is still returnable on this line.
      return_cartons: Math.floor(ii.remaining_pieces / ppc),
      return_pieces: ii.remaining_pieces % ppc,
    }]);
  }

  function updateReturnItem(id: string, field: 'return_cartons' | 'return_pieces', val: number) {
    setReturnItems(prev => prev.map(r => {
      if (r.invoice_item_id !== id) return r;
      const ppc = r.pieces_per_carton || 1;
      const want = Math.max(0, Math.floor(val) || 0);
      // Cartons and loose pieces share one cap: the quantity still left on the bill.
      if (field === 'return_cartons') {
        const room = Math.max(0, Math.floor((r.max_total_pieces - r.return_pieces) / ppc));
        return { ...r, return_cartons: Math.min(want, room) };
      }
      const room = Math.max(0, r.max_total_pieces - r.return_cartons * ppc);
      return { ...r, return_pieces: Math.min(want, room) };
    }));
  }

  function addReplacement(prod: typeof products[0]) {
    setReplacements(prev => [...prev, {
      id: Math.random().toString(36).slice(2),
      product_id: prod.id, product_name: prod.name,
      cartons: 1, pieces: 0,
      unit_price: Number(prod.wholesale_price),
      pieces_per_carton: prod.pieces_per_carton || 1,
    }]);
    setProductSearch('');
  }

  function updateReplacement(id: string, field: string, val: number | string) {
    setReplacements(prev => prev.map(r => r.id === id ? { ...r, [field]: val } : r));
  }

  // ─── Computed ─────────────────────────────────────────────────────────────

  const returnedValue = returnItems.reduce((s, r) =>
    s + r.unit_price * (r.return_cartons * r.pieces_per_carton + r.return_pieces), 0);
  const replacementValue = replacements.reduce((s, r) =>
    s + r.unit_price * (r.cartons * r.pieces_per_carton + r.pieces), 0);
  const exchangeDiff = replacementValue - returnedValue;
  const settlementType = Math.abs(exchangeDiff) < 0.01 ? 'EvenExchange'
    : exchangeDiff > 0 ? 'UpgradePayment' : 'CashRefund';

  // Return settlement split: release credit against whatever part of the
  // original invoice is still unpaid, refund cash only for the rest.
  const unpaidPortion = Math.max(0, (selectedInvoice?.total ?? 0) - paidSoFar - creditReleasedBefore);
  const creditPortion = Math.min(returnedValue, unpaidPortion);
  const cashPortion   = Math.max(0, returnedValue - creditPortion);

  // Credit-to-credit exchange: net effect on outstanding if settled on credit.
  const exchangeCreditLimitBreach = returnType === 'Exchange' && settlementMethod === 'credit' && returnCustomer
    ? isOverCreditLimit(returnCustomer, exchangeDiff)
    : false;

  const filteredProducts = productSearch.length > 1
    ? products.filter(p => {
        const q = productSearch.toLowerCase();
        return p.name.toLowerCase().includes(q) || (p.item_code ?? '').toLowerCase().includes(q);
      })
    : [];

  // ─── Submit ───────────────────────────────────────────────────────────────

  async function submitReturn() {
    if (!selectedInvoice || returnItems.length === 0) return;
    setSubmitting(true);
    setSubmitError(null);

    const returnNumber = `RET-${Date.now().toString(36).toUpperCase()}`;
    const isDamageReturn = returnType === 'Return' && reason === 'Damaged';
    const isCashRefundReturn = returnType === 'Return' && !isDamageReturn;
    let exchangeInvoiceId: string | null = null;
    let exchangeInvoiceNo: string | null = null;
    // refundAmount = actual cash paid out; creditAdjustment = net delta applied
    // to customers.outstanding_balance (negative = credit released to customer,
    // positive = credit added against them).
    let refundAmount = 0;
    let creditAdjustment = 0;

    try {
      if (!selectedInvoice.customer_id) {
        throw new Error('This invoice has no customer assigned. Exchanges require a customer record.');
      }

      // Re-check what is still returnable right now (another return may have been saved since
      // this bill was opened). Done BEFORE any stock or payment is touched.
      const ppcByItemId = new Map(selectedInvoice.items.map(i => [i.id, i.pieces_per_carton] as [string, number]));
      const alreadyReturned = await loadReturnedPieces([selectedInvoice.id], ppcByItemId);
      for (const r of returnItems) {
        const line = selectedInvoice.items.find(i => i.id === r.invoice_item_id);
        const left = Math.max(0, (line?.sold_pieces ?? 0) - (alreadyReturned.get(r.invoice_item_id) ?? 0));
        const asking = r.return_cartons * r.pieces_per_carton + r.return_pieces;
        if (asking > left) {
          throw new Error(`"${r.product_name}": only ${left} unit(s) left to return on this bill (you entered ${asking}). Reopen the bill to refresh.`);
        }
      }

      if (returnType === 'Exchange') {
        // Track completed steps for rollback on failure
        const restoredProducts: Array<{ product_id: string; pieces: number }> = [];
        const deductedProducts: Array<{ product_id: string; pieces: number }> = [];
        let exchangeCreditApplied = false;

        try {
          for (const r of returnItems) {
            const pieces = r.return_cartons * r.pieces_per_carton + r.return_pieces;
            await restoreStock(r.product_id, r.return_cartons, r.return_pieces, r.pieces_per_carton,
              `Exchange return for ${selectedInvoice.invoice_no}`);
            restoredProducts.push({ product_id: r.product_id, pieces });
          }

          exchangeInvoiceNo = `EXC-${Date.now().toString(36).toUpperCase()}`;
          const absDiff = Math.abs(exchangeDiff);
          // Credit settlement never marks the exchange invoice "paid" — the
          // difference sits on the customer's outstanding balance instead.
          const isPaid = absDiff < 0.01 || settlementMethod !== 'credit';

          const { data: excInv, error: excInvErr } = await supabase
            .from('invoices')
            .insert({
              invoice_no: exchangeInvoiceNo,
              customer_id: selectedInvoice.customer_id,
              mode: 'wholesale',
              subtotal: absDiff,
              discount: 0,
              total: absDiff,
              payment_status: isPaid ? 'paid' : 'unpaid',
              notes: `Exchange for ${selectedInvoice.invoice_no}`,
              salesperson_id: selectedSalespersonId || null,
            })
            .select('id').single();

          if (excInvErr || !excInv) throw new Error(excInvErr?.message ?? 'Failed to create exchange invoice');
          exchangeInvoiceId = excInv.id;

          for (const r of replacements) {
            const ppc = r.pieces_per_carton || 1;
            const itemTotal = r.unit_price * (r.cartons * ppc + r.pieces);
            const { error: itemErr } = await supabase.from('invoice_items').insert({
              invoice_id: exchangeInvoiceId,
              product_id: r.product_id,
              cartons: r.cartons, pieces: r.pieces,
              unit_price: r.unit_price, total: itemTotal,
            });
            if (itemErr) throw new Error(itemErr.message);
            await deductStock(r.product_id, r.cartons * ppc + r.pieces);
            deductedProducts.push({ product_id: r.product_id, pieces: r.cartons * ppc + r.pieces });
          }

          // Insert returned items as credit lines (negative) for full audit trail
          for (const r of returnItems) {
            const ppc = r.pieces_per_carton || 1;
            const creditTotal = -(r.unit_price * (r.return_cartons * ppc + r.return_pieces));
            await supabase.from('invoice_items').insert({
              invoice_id: exchangeInvoiceId,
              product_id: r.product_id,
              cartons: r.return_cartons,
              pieces: r.return_pieces,
              unit_price: -r.unit_price,
              total: creditTotal,
            });
          }

          if (absDiff >= 0.01) {
            if (settlementMethod === 'credit') {
              // Credit-to-credit: release the returned value and add the
              // replacement value onto outstanding in one atomic call — no
              // cash/bank/card payment row, since no money changed hands.
              const { error: adjErr } = await supabase.rpc('adjust_customer_outstanding', {
                p_customer_id: selectedInvoice.customer_id,
                p_delta: exchangeDiff,
              });
              if (adjErr) throw new Error(adjErr.message);
              exchangeCreditApplied = true;
              creditAdjustment = exchangeDiff;
            } else {
              const { error: payErr } = await supabase.from('payments').insert({
                invoice_id: exchangeInvoiceId,
                customer_id: selectedInvoice.customer_id,
                amount: exchangeDiff,
                method: settlementMethod,
                bank_name: settlementMethod === 'bank_transfer' ? settlementBank || null : null,
                reference: exchangeInvoiceNo,
                paid_at: new Date().toISOString(),
              });
              if (payErr) throw new Error(payErr.message);
            }
          }
        } catch (exchangeErr: any) {
          // Rollback: delete exchange invoice (cascades to items), reverse stock
          let rollbackNote = '';
          if (exchangeInvoiceId) {
            const { error: delErr } = await supabase.from('invoices').delete().eq('id', exchangeInvoiceId);
            if (delErr) rollbackNote = ` (invoice cleanup failed: ${delErr.message})`;
          }
          for (const { product_id, pieces } of restoredProducts) {
            await deductStock(product_id, pieces);
          }
          for (const { product_id, pieces } of deductedProducts) {
            await restoreStock(product_id, 0, pieces, 1, 'Exchange rollback');
          }
          if (exchangeCreditApplied) {
            await supabase.rpc('adjust_customer_outstanding', {
              p_customer_id: selectedInvoice.customer_id,
              p_delta: -exchangeDiff,
            });
            creditAdjustment = 0;
          }
          throw new Error(`Exchange failed and was rolled back: ${exchangeErr.message}${rollbackNote}`);
        }
      } else if (isCashRefundReturn) {
        for (const r of returnItems) {
          await restoreStock(
            r.product_id,
            r.return_cartons,
            r.return_pieces,
            r.pieces_per_carton,
            `Cash return for ${selectedInvoice.invoice_no}`
          );
        }

        // Auto-split: release credit against whatever part of the original
        // invoice is still unpaid first, refund cash only for the rest — a
        // credit sale never paid a cent shouldn't trigger a cash payout.
        if (creditPortion > 0) {
          const { error: adjErr } = await supabase.rpc('adjust_customer_outstanding', {
            p_customer_id: selectedInvoice.customer_id,
            p_delta: -creditPortion,
          });
          if (adjErr) throw new Error(adjErr.message);
          creditAdjustment = -creditPortion;
        }

        if (cashPortion > 0) {
          await supabase.from('payments').insert({
            invoice_id: selectedInvoice.id,
            customer_id: selectedInvoice.customer_id,
            amount: -Math.abs(cashPortion),
            method: 'cash',
            reference: `RETURN-${selectedInvoice.invoice_no}`,
            paid_at: new Date().toISOString(),
          });
        }
        refundAmount = cashPortion;
      }

      const { data: retRow, error: retErr } = await supabase
        .from('sales_returns')
        .insert({
          return_number: returnNumber,
          original_invoice_id: selectedInvoice.id,
          exchange_invoice_id: exchangeInvoiceId,
          exchange_invoice_no: exchangeInvoiceNo,
          return_type: returnType,
          reason,
          status: returnType === 'Exchange' || isCashRefundReturn ? 'Completed' : 'Pending',
          settlement_type:
            returnType === 'Exchange'
              ? settlementType
              : isCashRefundReturn
                ? 'CashRefund'
                : null,
          exchange_difference: returnType === 'Exchange' ? exchangeDiff : null,
          refund_amount: refundAmount,
          credit_adjustment: creditAdjustment,
          // Who (role), where (branch) and when (created_at) — Admin / POS Operator etc.
          returned_by: roleLabel,
          location_id: shopLocation?.id ?? null,
          root_invoice_id: rootInvoiceId ?? selectedInvoice.id,
          // Bill older than the normal staff window → only Admin/Accountant could do this.
          old_bill_override: new Date(selectedInvoice.created_at) < startOfDayDaysAgo(STANDARD_RETURN_WINDOW_DAYS),
          salesperson_id: selectedSalespersonId || null,
          workflow_snapshot: {
            original_invoice_id: selectedInvoice.id,
            returned_items: returnItems,
            replacement_items: replacements,
            exchange_invoice_id: exchangeInvoiceId,
            return_mode: isDamageReturn ? 'damage' : 'cash_refund',
            settlement_method: returnType === 'Exchange' ? settlementMethod : (creditPortion > 0 ? 'credit_and_cash' : 'cash'),
            credit_portion: returnType === 'Return' ? creditPortion : undefined,
            cash_portion: returnType === 'Return' ? cashPortion : undefined,
          },
        })
        .select('id').single();

      if (retErr || !retRow) throw new Error(retErr?.message ?? 'Failed to create return record');

      const returnItemRows = returnItems.map(r => {
        const ppc = r.pieces_per_carton || 1;
        return {
          return_id: retRow.id,
          invoice_item_id: r.invoice_item_id,
          product_id: r.product_id,
          product_name: r.product_name,
          return_cartons: r.return_cartons,
          return_pieces: r.return_pieces,
          unit_price: r.unit_price,
          total: r.unit_price * (r.return_cartons * ppc + r.return_pieces),
        };
      });

      const { error: itemsErr } = await supabase.from('sales_return_items').insert(returnItemRows);
      if (itemsErr) throw new Error(itemsErr.message);

      setSubmitResult({ returnNumber, exchangeInvoiceNo: exchangeInvoiceNo ?? undefined });
      setStep(3);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Return failed');
    }
    setSubmitting(false);
  }

  function resetForm() {
    setStep(1); setSelectedInvoice(null); setReturnItems([]);
    setReplacements([]); setReturnType('Return'); setReason(RETURN_REASONS[0]);
    setSubmitResult(null); setSubmitError(null); setSearchTerm(''); setSearchDate('');
    setSelectedSalespersonId('');
  }

  // ─── Complete ─────────────────────────────────────────────────────────────

  async function completeReturn(ret: SalesReturn, resolution: 'Repaired' | 'Replaced') {
    setCompleting(ret.id);
    try {
      const { data: items } = await supabase
        .from('sales_return_items')
        .select('product_id, return_cartons, return_pieces, unit_price')
        .eq('return_id', ret.id);

      let replacementLoss = 0;
      const expenseQueue: Array<{ productName: string; amount: number; units: number }> = [];

      for (const item of (items ?? []) as any[]) {
        if (resolution === 'Replaced') {
          const { data: prod } = await supabase
            .from('products').select('pieces_per_carton, cost_price, name').eq('id', item.product_id).single();
          const ppc = Number((prod as any)?.pieces_per_carton ?? 1) || 1;
          const units = item.return_cartons * ppc + item.return_pieces;
          const costPrice = Number((prod as any)?.cost_price ?? 0);
          const productName = (prod as any)?.name ?? 'Unknown';
          if (units > 0) await deductStock(item.product_id, units);
          const lineLoss = units * costPrice;
          replacementLoss += lineLoss;
          if (lineLoss > 0) expenseQueue.push({ productName, amount: lineLoss, units });
        }
      }

      // Status update first — must not be blocked by expense insert
      const { error: updateErr } = await supabase.from('sales_returns').update({
        status: 'Completed',
        resolution_type: resolution,
        settlement_type: null,
        exchange_difference: resolution === 'Replaced' ? -Math.abs(replacementLoss) : null,
        updated_at: new Date().toISOString(),
      }).eq('id', ret.id);
      if (updateErr) throw new Error(updateErr.message);

      // Record write-off expenses — failure here is non-fatal (RLS may block, log only)
      for (const { productName, amount, units } of expenseQueue) {
        try {
          await supabase.from('expenses').insert({
            category: 'Damage Replacement',
            description: productName,
            amount,
            method: 'cash',
            notes: `Damage replacement for return ${ret.return_number} — ${units} unit(s) of ${productName} given as replacement`,
            created_by: role,
          });
        } catch (_) { /* non-fatal */ }
      }

      showToast(`Return marked as ${resolution}`);
      loadHistory();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to complete return', false);
    }
    setCompleting(null);
  }

  // ─── Undo ─────────────────────────────────────────────────────────────────

  async function undoReturn(ret: SalesReturn) {
    if (!confirm('Are you sure you want to undo/cancel this return?')) return;
    setUndoing(ret.id);
    try {
      if (ret.status === 'Pending') {
        await supabase.from('sales_returns').update({
          status: 'Cancelled', cancelled_at: new Date().toISOString(),
          cancelled_by: role, cancel_reason: 'Manually cancelled',
        }).eq('id', ret.id);

      } else if (ret.return_type === 'Exchange') {
        if (ret.exchange_invoice_no) {
          const { data: excInv } = await supabase
            .from('invoices').select('id').eq('invoice_no', ret.exchange_invoice_no).single();
          if (excInv) await supabase.from('invoices').delete().eq('id', (excInv as any).id);
        }
        const { data: retItems } = await supabase
          .from('sales_return_items')
          .select('product_id, return_cartons, return_pieces')
          .eq('return_id', ret.id);
        for (const item of (retItems ?? []) as Array<{ product_id: string; return_cartons: number; return_pieces: number }>) {
          const { data: prod } = await supabase
            .from('products').select('pieces_per_carton').eq('id', item.product_id).single();
          const ppc = Number((prod as { pieces_per_carton?: number } | null)?.pieces_per_carton ?? 1) || 1;
          const units = item.return_cartons * ppc + item.return_pieces;
          if (units > 0) await deductStock(item.product_id, units);
        }
        await supabase.from('sales_returns').update({
          status: 'Cancelled', cancelled_at: new Date().toISOString(),
          cancelled_by: role, cancel_reason: 'Undone',
        }).eq('id', ret.id);

      } else if (ret.resolution_type === 'Replaced') {
        const { data: retItems } = await supabase
          .from('sales_return_items')
          .select('product_id, return_cartons, return_pieces')
          .eq('return_id', ret.id);
        for (const item of (retItems ?? []) as any[]) {
          const { data: prod } = await supabase
            .from('products').select('pieces_per_carton').eq('id', item.product_id).single();
          const ppc = Number((prod as any)?.pieces_per_carton ?? 1) || 1;
          const units = item.return_cartons * ppc + item.return_pieces;
          await supabase.from('stock_adjustments').insert({
            product_id: item.product_id,
            adjustment_pieces: units,
            reason: `Undo replaced return ${ret.return_number}`,
            adjusted_by: role,
          });
        }
        await supabase.from('sales_returns').update({
          status: 'Cancelled', cancelled_at: new Date().toISOString(),
          cancelled_by: role, cancel_reason: 'Undone',
        }).eq('id', ret.id);

      } else if (ret.resolution_type === 'Repaired') {
        await supabase.from('sales_returns').update({
          status: 'Cancelled', cancelled_at: new Date().toISOString(),
          cancelled_by: role, cancel_reason: 'Undone',
        }).eq('id', ret.id);

      } else if (ret.return_type === 'Return' && ret.status === 'Completed') {
        // A finished cash / credit return (no repair or replace step). It used to match none of the
        // branches above, so Undo gave the customer's credit back but left the return "Completed"
        // and the stock on the shelf. Take the stock back out, drop the cash refund, then cancel.
        const { data: retItems } = await supabase
          .from('sales_return_items')
          .select('product_id, return_cartons, return_pieces')
          .eq('return_id', ret.id);
        for (const item of (retItems ?? []) as Array<{ product_id: string; return_cartons: number; return_pieces: number }>) {
          const { data: prod } = await supabase
            .from('products').select('pieces_per_carton').eq('id', item.product_id).single();
          const ppc = Number((prod as { pieces_per_carton?: number } | null)?.pieces_per_carton ?? 1) || 1;
          const units = item.return_cartons * ppc + item.return_pieces;
          if (units > 0) await deductStock(item.product_id, units);
        }
        if (ret.refund_amount > 0) {
          const { data: refundRow } = await supabase
            .from('payments')
            .select('id')
            .eq('invoice_id', ret.original_invoice_id)
            .eq('amount', -Math.abs(ret.refund_amount))
            .like('reference', 'RETURN-%')
            .limit(1);
          const refundId = (refundRow ?? [])[0]?.id as string | undefined;
          if (refundId) await supabase.from('payments').delete().eq('id', refundId);
        }
        await supabase.from('sales_returns').update({
          status: 'Cancelled', cancelled_at: new Date().toISOString(),
          cancelled_by: role, cancel_reason: 'Undone',
        }).eq('id', ret.id);
      }

      // Reverse whatever this return/exchange did to the customer's
      // outstanding balance. credit_adjustment is 0 for return modes that
      // never touched it (Pending/Damaged, Repaired), so this is a no-op there.
      if (ret.credit_adjustment && ret.customer_id) {
        await supabase.rpc('adjust_customer_outstanding', {
          p_customer_id: ret.customer_id,
          p_delta: -ret.credit_adjustment,
        });
      }

      showToast('Return cancelled');
      loadHistory();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to undo return', false);
    }
    setUndoing(null);
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="pos-standard-page p-6 space-y-6 relative">

      {/* Toast */}
      {toast && (
        <div className={cn(
          'fixed top-5 right-5 z-[200] flex items-center gap-2 px-4 py-3 rounded-xl text-sm font-semibold shadow-xl',
          toast.ok
            ? 'bg-green-500/15 border border-green-500/30 text-green-400'
            : 'bg-red-500/15 border border-red-500/30 text-red-400',
        )} style={{ animation: 'posFadeIn 180ms ease' }}>
          {toast.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />} {toast.msg}
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-white">Returns & Exchanges</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {isAdmin ? `Bills from the last ${EXTENDED_RETURN_WINDOW_MONTHS} months can be returned` : `Bills from the last ${STANDARD_RETURN_WINDOW_DAYS} days can be returned`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {tab === 'history' && (
            <button onClick={loadHistory} disabled={historyLoading}
              className="p-2 bg-[#1d222a] border border-[#2b313a] text-gray-400 rounded-xl hover:text-white transition-all">
              <RefreshCw size={13} className={historyLoading ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 bg-[#1d222a] border border-[#2b313a] rounded-xl p-1">
        {(['new', 'history'] as const).map(t => (
          <button key={t} onClick={() => { setTab(t); if (t === 'new') resetForm(); }}
            className={cn('flex-1 py-2 text-[14px] font-bold uppercase tracking-widest rounded-lg transition-all',
              tab === t ? 'bg-[#f8fafc] text-black' : 'text-gray-500 hover:text-gray-300')}>
            {t === 'new' ? 'New Return' : 'History'}
          </button>
        ))}
      </div>

      {/* ── NEW RETURN ── */}
      {tab === 'new' && (
        <div className="space-y-4">

          {/* Step 1: invoice search */}
          {step === 1 && (
            <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-[#2b313a] bg-[#1d222a]">
                <p className="text-[14px] font-bold uppercase tracking-widest text-gray-500">Select Invoice</p>
              </div>
              <div className="p-4 space-y-3">
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
                    <input type="text" placeholder="Search invoice number…"
                      value={searchTerm} onChange={e => setSearchTerm(e.target.value)}
                      className="w-full bg-[#1d222a] border border-[#2b313a] text-gray-300 text-sm rounded-xl py-2.5 pl-9 pr-9 focus:outline-none focus:border-primary/40" />
                    {searchLoading
                      ? <RefreshCw size={12} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-gray-500" />
                      : searchTerm && <button onClick={() => setSearchTerm('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white"><X size={12} /></button>}
                  </div>
                  <input type="date"
                    value={searchDate} onChange={e => setSearchDate(e.target.value)}
                    className="bg-[#1d222a] border border-[#2b313a] text-gray-300 text-sm rounded-xl py-2.5 px-3 focus:outline-none focus:border-primary/40 w-40" />
                  {searchDate && (
                    <button onClick={() => setSearchDate('')} className="text-gray-500 hover:text-white px-2">
                      <X size={13} />
                    </button>
                  )}
                </div>
                <div className="space-y-2 max-h-[420px] overflow-y-auto custom-scrollbar">
                  {invoices.length === 0 && !searchLoading && (
                    <p className="text-center text-sm text-gray-600 py-10">No returnable invoices found</p>
                  )}
                  {invoices.map(inv => {
                    const isCancelled = inv.payment_status === 'cancelled';
                    return (
                    <button key={inv.id}
                      onClick={() => !isCancelled && selectInvoice(inv)}
                      disabled={isCancelled}
                      className={`w-full text-left border rounded-xl px-4 py-3.5 transition-colors ${
                        isCancelled
                          ? 'bg-[#1a1e25] border-[#2b313a] opacity-50 cursor-not-allowed'
                          : 'bg-[#1d222a] hover:bg-[#22282f] border-[#2b313a] cursor-pointer'
                      }`}>
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm font-bold text-white font-mono">{inv.invoice_no}</p>
                          <p className="text-[13px] text-gray-500 mt-0.5">{inv.customer_name}</p>
                        </div>
                        <div className="text-right">
                          <p className="text-sm font-bold font-mono text-white">{fmt(inv.total)}</p>
                          <div className="flex items-center gap-1.5 justify-end mt-0.5">
                            {isCancelled && <span className="text-[13px] uppercase tracking-wider text-red-500 font-bold">Cancelled</span>}
                            {!isCancelled && inv.returned_before && <span className="text-[13px] uppercase tracking-wider text-amber-400 font-bold">Returned before</span>}
                            <p className="text-[13px] text-gray-600">{new Date(inv.created_at).toLocaleDateString()}</p>
                          </div>
                        </div>
                      </div>
                      <p className="text-[13px] text-gray-600 mt-1">{inv.items.length} item{inv.items.length !== 1 ? 's' : ''}</p>
                    </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Step 2 */}
          {step === 2 && selectedInvoice && (
            <div className="space-y-4">
              {/* Invoice bar */}
              <div className="bg-[#1d222a] border border-[#2b313a] rounded-2xl px-5 py-4 flex items-center justify-between">
                <div>
                  <p className="text-[14px] text-gray-500 font-bold uppercase tracking-widest">Invoice</p>
                  <p className="text-sm font-bold text-white font-mono mt-0.5">{selectedInvoice.invoice_no}</p>
                  <p className="text-[13px] text-gray-500">{selectedInvoice.customer_name}</p>
                </div>
                <div className="text-right">
                  <p className="text-base font-bold text-white font-mono">{fmt(selectedInvoice.total)}</p>
                  <button onClick={() => { setStep(1); setSelectedInvoice(null); setReturnItems([]); }}
                    className="text-[13px] text-primary hover:text-white transition-colors mt-1">← Change</button>
                </div>
              </div>

              {/* Return type */}
              <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl p-5">
                <p className="text-[14px] font-bold text-gray-500 uppercase tracking-widest mb-3">Return Type</p>
                <div className="flex gap-1 bg-[#1d222a] border border-[#2b313a] rounded-xl p-1">
                  {(['Return', 'Exchange'] as const).map(t => (
                    <button key={t} onClick={() => setReturnType(t)}
                      className={cn('flex-1 py-2 text-[14px] font-bold uppercase tracking-widest rounded-lg transition-all flex items-center justify-center gap-1.5',
                        returnType === t ? 'bg-[#f8fafc] text-black' : 'text-gray-500 hover:text-gray-300')}>
                      {t === 'Exchange' ? <ArrowLeftRight size={11} /> : <RotateCcw size={11} />}
                      {t}
                    </button>
                  ))}
                </div>
              </div>

              {/* Reason */}
              <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl p-5">
                <p className="text-[14px] font-bold text-gray-500 uppercase tracking-widest mb-3">Reason</p>
                <div className="flex flex-wrap gap-2">
                  {RETURN_REASONS.map(r => (
                    <button key={r} onClick={() => setReason(r)}
                      className={cn('px-3 py-1.5 rounded-xl text-[14px] font-bold border transition-all',
                        reason === r
                          ? 'bg-primary/15 border-primary/30 text-primary'
                          : 'bg-[#1d222a] border-[#2b313a] text-gray-500 hover:text-gray-300')}>
                      {r}
                    </button>
                  ))}
                </div>
              </div>

              {/* Salesperson */}
              {salespeople.length > 0 && (
                <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl p-5">
                  <p className="text-[14px] font-bold text-gray-500 uppercase tracking-widest mb-3">Salesperson</p>
                  <select
                    value={selectedSalespersonId}
                    onChange={e => setSelectedSalespersonId(e.target.value)}
                    className="w-full bg-[#1d222a] border border-[#2b313a] text-gray-300 text-sm rounded-xl px-4 py-2.5 outline-none focus:border-primary/40"
                  >
                    <option value="">— None —</option>
                    {salespeople.map(sp => (
                      <option key={sp.id} value={sp.id}>{sp.name}</option>
                    ))}
                  </select>
                </div>
              )}

              {/* Items to return */}
              <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl overflow-hidden">
                <div className="px-5 py-3.5 border-b border-[#2b313a] bg-[#1d222a] flex items-center justify-between">
                  <p className="text-[14px] font-bold uppercase tracking-widest text-gray-500">Items to Return</p>
                  <span className="text-[14px] text-gray-500">{returnItems.length} selected</span>
                </div>
                <div className="p-4 border-b border-[#2b313a]">
                  <select onChange={e => {
                      const item = selectedInvoice.items.find(ii => ii.id === e.target.value);
                      if (item) addReturnItem(item);
                      e.target.value = '';
                    }} defaultValue=""
                    className="w-full bg-[#1d222a] border border-[#2b313a] text-gray-300 text-sm rounded-xl px-4 py-2.5 outline-none focus:border-primary/40">
                    <option value="" disabled>+ Select item to return</option>
                    {selectedInvoice.items.filter(ii => !returnItems.find(r => r.invoice_item_id === ii.id)).map(ii => (
                      <option key={ii.id} value={ii.id}>
                        {ii.product_name} — {Math.floor(ii.remaining_pieces / (ii.pieces_per_carton || 1))}c {ii.remaining_pieces % (ii.pieces_per_carton || 1)}p left
                        {ii.remaining_pieces < ii.sold_pieces ? ` (of ${ii.sold_pieces} sold)` : ''} @ {fmt(ii.unit_price)}
                      </option>
                    ))}
                  </select>
                </div>
                {returnItems.length === 0 ? (
                  <p className="px-5 py-8 text-center text-sm text-gray-600">No items selected yet</p>
                ) : (
                  <div className="divide-y divide-[#2b313a]">
                    {returnItems.map(r => (
                      <div key={r.invoice_item_id} className="flex items-center gap-3 px-5 py-3.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-semibold text-white truncate">{r.product_name}</p>
                          <p className="text-[13px] text-gray-500 mt-0.5">{fmt(r.unit_price)} / unit</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="flex items-center gap-1">
                            <span className="text-[14px] text-gray-500">C</span>
                            <input type="number" min={0} max={Math.floor(r.max_total_pieces / (r.pieces_per_carton || 1))} value={r.return_cartons}
                              onChange={e => updateReturnItem(r.invoice_item_id, 'return_cartons', parseInt(e.target.value) || 0)}
                              className="w-12 bg-[#1d222a] border border-[#2b313a] text-sm text-white rounded-lg px-2 py-1.5 outline-none text-center font-mono focus:border-primary/40" />
                          </div>
                          <div className="flex items-center gap-1">
                            <span className="text-[14px] text-gray-500">P</span>
                            <input type="number" min={0} max={r.max_total_pieces} value={r.return_pieces}
                              onChange={e => updateReturnItem(r.invoice_item_id, 'return_pieces', parseInt(e.target.value) || 0)}
                              className="w-12 bg-[#1d222a] border border-[#2b313a] text-sm text-white rounded-lg px-2 py-1.5 outline-none text-center font-mono focus:border-primary/40" />
                          </div>
                        </div>
                        <span className="text-sm font-bold font-mono text-amber-400 w-24 text-right shrink-0">
                          {fmt(r.unit_price * (r.return_cartons * r.pieces_per_carton + r.return_pieces))}
                        </span>
                        <button onClick={() => setReturnItems(prev => prev.filter(x => x.invoice_item_id !== r.invoice_item_id))}
                          className="p-1.5 rounded-lg text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors">
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                    <div className="flex justify-end px-5 py-3 bg-[#1d222a]">
                      <span className="text-sm font-bold text-white font-mono">Return Value: {fmt(returnedValue)}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* Return settlement split — how much comes off outstanding vs cash refund */}
              {returnType === 'Return' && reason !== 'Damaged' && returnItems.length > 0 && (
                <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl p-5 space-y-2">
                  <p className="text-[14px] font-bold text-gray-500 uppercase tracking-widest mb-1">Settlement</p>
                  {creditPortion > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-gray-400">Off outstanding balance</span>
                      <span className="font-mono font-bold text-green-400">−{fmt(creditPortion)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-400">Cash refund</span>
                    <span className="font-mono font-bold text-amber-400">{fmt(cashPortion)}</span>
                  </div>
                  {creditPortion > 0 && (
                    <p className="text-[13px] text-gray-600 pt-1">
                      This invoice had Rs. {(unpaidPortion).toLocaleString('en-LK', { minimumFractionDigits: 2 })} still unpaid — returned goods release that credit first.
                    </p>
                  )}
                </div>
              )}

              {/* Exchange replacements */}
              {returnType === 'Exchange' && (
                <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#2b313a] bg-[#1d222a]">
                    <p className="text-[14px] font-bold uppercase tracking-widest text-gray-500">Replacement Items</p>
                  </div>
                  <div className="p-4 border-b border-[#2b313a] relative">
                    <div className="relative">
                      <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
                      <input type="text" placeholder="Search product to replace…"
                        value={productSearch} onChange={e => setProductSearch(e.target.value)}
                        className="w-full bg-[#1d222a] border border-[#2b313a] text-gray-300 text-sm rounded-xl py-2.5 pl-9 pr-4 focus:outline-none focus:border-primary/40" />
                    </div>
                    {filteredProducts.length > 0 && (
                      <div className="absolute left-4 right-4 top-full mt-1 bg-[#1d222a] border border-[#2b313a] rounded-xl overflow-hidden z-20 max-h-48 overflow-y-auto shadow-xl">
                        {filteredProducts.map(p => (
                          <button key={p.id} onClick={() => addReplacement(p)}
                            className="w-full text-left px-4 py-2.5 hover:bg-[#22282f] text-sm text-gray-300 flex items-center justify-between transition-colors">
                            <span className="flex flex-col">
                              <span>{p.name}</span>
                              {p.item_code && <span className="text-[10px] font-mono text-gray-500">{p.item_code}</span>}
                            </span>
                            <span className="text-gray-500 font-mono">{fmt(p.wholesale_price)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  {replacements.length === 0 ? (
                    <p className="px-5 py-8 text-center text-sm text-gray-600">No replacements added</p>
                  ) : (
                    <>
                      <div className="divide-y divide-[#2b313a]">
                        {replacements.map(r => (
                          <div key={r.id} className="flex items-center gap-3 px-5 py-3.5">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-semibold text-white truncate">{r.product_name}</p>
                              <input type="number" min="0.01" step="0.01" value={r.unit_price}
                                onChange={e => updateReplacement(r.id, 'unit_price', parseFloat(e.target.value) || 0)}
                                className="mt-1 w-24 bg-[#1d222a] border border-[#2b313a] text-[13px] text-gray-300 rounded-lg px-2 py-1 outline-none font-mono focus:border-primary/40" />
                            </div>
                            <div className="flex items-center gap-2">
                              <div className="flex items-center gap-1">
                                <span className="text-[14px] text-gray-500">C</span>
                                <input type="number" min={0} value={r.cartons}
                                  onChange={e => updateReplacement(r.id, 'cartons', parseInt(e.target.value) || 0)}
                                  className="w-12 bg-[#1d222a] border border-[#2b313a] text-sm text-white rounded-lg px-2 py-1.5 outline-none text-center font-mono focus:border-primary/40" />
                              </div>
                              <div className="flex items-center gap-1">
                                <span className="text-[14px] text-gray-500">P</span>
                                <input type="number" min={0} value={r.pieces}
                                  onChange={e => updateReplacement(r.id, 'pieces', parseInt(e.target.value) || 0)}
                                  className="w-12 bg-[#1d222a] border border-[#2b313a] text-sm text-white rounded-lg px-2 py-1.5 outline-none text-center font-mono focus:border-primary/40" />
                              </div>
                            </div>
                            <span className="text-sm font-bold font-mono text-blue-400 w-24 text-right shrink-0">
                              {fmt(r.unit_price * (r.cartons * r.pieces_per_carton + r.pieces))}
                            </span>
                            <button onClick={() => setReplacements(prev => prev.filter(x => x.id !== r.id))}
                              className="p-1.5 rounded-lg text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors">
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                      {/* Settlement summary */}
                      <div className="px-5 py-4 border-t border-[#2b313a] bg-[#1d222a] space-y-2">
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">Return value</span>
                          <span className="font-mono text-amber-400">{fmt(returnedValue)}</span>
                        </div>
                        <div className="flex justify-between text-sm">
                          <span className="text-gray-500">Replacement value</span>
                          <span className="font-mono text-blue-400">{fmt(replacementValue)}</span>
                        </div>
                        <div className="flex justify-between text-sm font-bold pt-2 border-t border-[#2b313a]">
                          <span className={cn(exchangeDiff === 0 ? 'text-gray-400' : exchangeDiff > 0 ? 'text-white' : 'text-green-400')}>
                            {settlementType === 'EvenExchange' ? 'Even Exchange' : exchangeDiff > 0 ? 'Customer pays extra' : 'Refund to customer'}
                          </span>
                          {Math.abs(exchangeDiff) >= 0.01 && (
                            <span className={cn('font-mono', exchangeDiff > 0 ? 'text-red-400' : 'text-green-400')}>
                              {exchangeDiff > 0 ? '+' : '−'}{fmt(Math.abs(exchangeDiff))}
                            </span>
                          )}
                        </div>
                        {Math.abs(exchangeDiff) >= 0.01 && (
                          <div className="pt-1">
                            <p className="text-[14px] text-gray-500 uppercase tracking-widest font-bold mb-2">
                              {exchangeDiff > 0 ? 'Payment method' : 'Refund method'}
                            </p>
                            <div className="flex flex-wrap gap-2">
                              {['cash', 'card', 'bank_transfer', 'credit'].map(m => (
                                <button key={m} onClick={() => setSettlementMethod(m)}
                                  className={cn('px-3 py-1.5 rounded-xl text-[14px] font-bold border transition-all capitalize',
                                    settlementMethod === m
                                      ? 'bg-primary/15 border-primary/30 text-primary'
                                      : 'bg-[#22282f] border-[#2b313a] text-gray-500 hover:text-gray-300')}>
                                  {m}
                                </button>
                              ))}
                            </div>
                            {settlementMethod === 'bank_transfer' && (
                              <input
                                type="text"
                                value={settlementBank}
                                onChange={e => setSettlementBank(e.target.value)}
                                placeholder="Bank name (e.g. Commercial Bank)"
                                className="mt-2 w-full bg-[#1d222a] border border-[#2b313a] rounded-xl px-3 py-2 text-sm text-white placeholder-gray-600 outline-none focus:border-primary/50"
                              />
                            )}
                            {settlementMethod === 'credit' && (
                              <div className="mt-3 space-y-2 p-3 bg-[#171c23] rounded-xl border border-[#2b313a]">
                                <p className="text-[14px] text-gray-400">No money changes hands — the customer's outstanding balance moves instead:</p>
                                <div className="flex justify-between text-[13px] font-mono">
                                  <span className="text-gray-500">Credit released (return)</span>
                                  <span className="text-green-400">−{fmt(returnedValue)}</span>
                                </div>
                                <div className="flex justify-between text-[13px] font-mono">
                                  <span className="text-gray-500">Credit added (replacement)</span>
                                  <span className="text-red-400">+{fmt(replacementValue)}</span>
                                </div>
                                <div className="flex justify-between text-[13px] font-mono font-bold pt-1.5 border-t border-[#2b313a]">
                                  <span className="text-gray-400">Net change to outstanding</span>
                                  <span className={exchangeDiff >= 0 ? 'text-red-400' : 'text-green-400'}>
                                    {exchangeDiff >= 0 ? '+' : '−'}{fmt(Math.abs(exchangeDiff))}
                                  </span>
                                </div>
                                {exchangeCreditLimitBreach && returnCustomer && (
                                  <div className="flex items-center gap-2 mt-2 p-2.5 bg-amber-500/10 border border-amber-500/20 rounded-lg text-[13px] text-amber-400">
                                    <AlertCircle size={13} className="shrink-0" />
                                    This will exceed {selectedInvoice.customer_name}'s credit limit (remaining: {fmt(getRemainingCredit(returnCustomer) === Infinity ? 0 : getRemainingCredit(returnCustomer))}). You can still proceed.
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {submitError && (
                <div className="flex items-center gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-sm text-red-400">
                  <AlertCircle size={13} /> {submitError}
                </div>
              )}

              <button onClick={submitReturn}
                disabled={submitting || returnItems.length === 0}
                className="w-full h-[52px] bg-primary hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed rounded-2xl text-sm font-bold text-white transition-all flex items-center justify-center gap-2 active:scale-[0.98]">
                {submitting ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
                {returnType === 'Exchange' ? 'Process Exchange' : 'Submit Return'}
              </button>
            </div>
          )}

          {/* Step 3: success */}
          {step === 3 && submitResult && (
            <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl p-10 text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-green-500/10 border border-green-500/20 flex items-center justify-center mx-auto">
                <CheckCircle2 size={24} className="text-green-400" />
              </div>
              <h3 className="text-lg font-bold text-white">
                {returnType === 'Exchange' ? 'Exchange Processed' : 'Return Submitted'}
              </h3>
              <p className="text-sm text-gray-400">
                Return: <span className="font-mono font-bold text-white">{submitResult.returnNumber}</span>
              </p>
              {submitResult.exchangeInvoiceNo && (
                <p className="text-sm text-gray-400">
                  Exchange invoice: <span className="font-mono font-bold text-blue-400">{submitResult.exchangeInvoiceNo}</span>
                </p>
              )}
              {returnType === 'Return' && reason === 'Damaged' && (
                <p className="text-sm text-gray-500 max-w-xs mx-auto">
                  Status: Pending — resolve via Return History once the item is inspected.
                </p>
              )}
              {returnType === 'Return' && reason !== 'Damaged' && (
                <p className="text-sm text-gray-500 max-w-xs mx-auto">
                  Status: Completed — stock restored and cash refund recorded.
                </p>
              )}
              <button onClick={resetForm}
                className="mt-4 px-6 py-2.5 bg-[#1d222a] border border-[#2b313a] rounded-xl text-sm font-bold text-gray-300 hover:text-white hover:bg-[#22282f] transition-colors">
                New Return
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── HISTORY ── */}
      {tab === 'history' && (
        <div className="space-y-3">
          {historyLoading && (
            <div className="flex items-center justify-center py-16">
              <Loader2 size={20} className="animate-spin text-primary" />
            </div>
          )}
          {!historyLoading && returns.length === 0 && (
            <div className="bg-[#171c23] border border-[#2b313a] rounded-2xl py-16 text-center text-sm text-gray-600">
              No returns found
            </div>
          )}
          {!historyLoading && returns.map(ret => {
            const cfg = STATUS_CONFIG[ret.status] ?? STATUS_CONFIG.Cancelled;
            const StatusIcon = cfg.icon;
            const isExpanded = expandedId === ret.id;
            return (
              <div key={ret.id} className="bg-[#171c23] border border-[#2b313a] rounded-2xl overflow-hidden">
                <button onClick={() => setExpandedId(isExpanded ? null : ret.id)}
                  className="w-full flex items-center px-5 py-4 gap-4 hover:bg-[#1d222a] transition-colors text-left">
                  <StatusIcon size={15} className={cfg.color} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-white font-mono">{ret.return_number}</span>
                      <span className={cn('px-2 py-0.5 rounded-full text-[13px] font-bold uppercase', cfg.badge)}>
                        {ret.status}
                      </span>
                      <span className={cn('px-2 py-0.5 rounded-full text-[13px] font-bold uppercase border',
                        ret.return_type === 'Exchange'
                          ? 'bg-blue-500/10 border-blue-500/20 text-blue-400'
                          : 'bg-amber-500/10 border-amber-500/20 text-amber-400')}>
                        {ret.return_type}
                      </span>
                    </div>
                    <p className="text-[13px] text-gray-500 mt-0.5 truncate">
                      {ret.original_invoice_no} · {ret.customer_name} · {ret.reason}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className={cn(
                      'text-sm font-bold font-mono',
                      ret.resolution_type === 'Replaced' && ret.exchange_difference != null
                        ? 'text-red-400'
                        : 'text-amber-400'
                    )}>
                      {ret.resolution_type === 'Replaced' && ret.exchange_difference != null
                        ? `Loss ${fmt(Math.abs(ret.exchange_difference))}`
                        : fmt(ret.return_value)}
                    </p>
                    <p className="text-[13px] text-gray-600">{fmtDateTime(ret.created_at)}</p>
                  </div>
                  {isExpanded ? <ChevronUp size={13} className="text-gray-500 shrink-0" /> : <ChevronDown size={13} className="text-gray-500 shrink-0" />}
                </button>

                {isExpanded && (
                  <div className="px-5 pb-5 border-t border-[#2b313a] pt-4 space-y-4">
                    <div className="grid grid-cols-2 gap-3">
                      {[
                        { label: 'Invoice', value: ret.original_invoice_no, cls: 'text-white font-mono' },
                        { label: 'Processed By', value: displayRole(ret.returned_by), cls: 'text-white' },
                        ret.branch ? { label: 'Branch', value: ret.branch, cls: 'text-white' } : null,
                        { label: 'Date & Time', value: fmtDateTime(ret.created_at), cls: 'text-white' },
                        ret.old_bill_override ? { label: 'Old Bill', value: `Approved by ${displayRole(ret.returned_by)}`, cls: 'text-amber-400' } : null,
                        ret.exchange_invoice_no
                          ? { label: 'Exchange Invoice', value: ret.exchange_invoice_no, cls: 'text-blue-400 font-mono' }
                          : null,
                        ret.resolution_type
                          ? { label: 'Resolution', value: ret.resolution_type, cls: 'text-green-400' }
                          : null,
                        ret.resolution_type === 'Replaced' && ret.exchange_difference != null
                          ? { label: 'Replacement Loss', value: fmt(Math.abs(ret.exchange_difference)), cls: 'text-red-400 font-mono' }
                          : null,
                      ].filter(Boolean).map((f: any) => (
                        <div key={f.label}>
                          <p className="text-[14px] font-bold uppercase tracking-widest text-gray-600">{f.label}</p>
                          <p className={cn('text-sm mt-0.5', f.cls)}>{f.value}</p>
                        </div>
                      ))}
                    </div>

                    <ReturnDetailPanel ret={ret} />

                    <div className="flex gap-2 flex-wrap">
                      {ret.status === 'Pending' && ret.return_type === 'Return' && (
                        <>
                          <button onClick={() => completeReturn(ret, 'Repaired')} disabled={completing === ret.id}
                            className="flex-1 py-2.5 rounded-xl text-[14px] font-bold bg-green-500/10 border border-green-500/20 text-green-400 hover:bg-green-500/15 transition-all flex items-center justify-center gap-1.5 min-w-[100px]">
                            {completing === ret.id ? <Loader2 size={11} className="animate-spin" /> : <CheckCircle2 size={11} />}
                            Repaired
                          </button>
                          <button onClick={() => completeReturn(ret, 'Replaced')} disabled={completing === ret.id}
                            className="flex-1 py-2.5 rounded-xl text-[14px] font-bold bg-blue-500/10 border border-blue-500/20 text-blue-400 hover:bg-blue-500/15 transition-all flex items-center justify-center gap-1.5 min-w-[100px]">
                            {completing === ret.id ? <Loader2 size={11} className="animate-spin" /> : <ArrowLeftRight size={11} />}
                            Replaced
                          </button>
                        </>
                      )}
                      {(ret.status === 'Pending' || (ret.status === 'Completed' && isAdmin)) && (
                        <button onClick={() => undoReturn(ret)} disabled={undoing === ret.id}
                          className="flex-1 py-2.5 rounded-xl text-[14px] font-bold bg-red-500/10 border border-red-500/20 text-red-400 hover:bg-red-500/15 transition-all flex items-center justify-center gap-1.5 min-w-[80px]">
                          {undoing === ret.id ? <Loader2 size={11} className="animate-spin" /> : <XCircle size={11} />}
                          {ret.status === 'Pending' ? 'Cancel' : 'Undo'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
