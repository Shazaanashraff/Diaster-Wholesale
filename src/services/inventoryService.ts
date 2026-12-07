import { supabase } from '../lib/supabase';
import type { Product, ProductStock, StockAdjustment } from '../types';
import { computeStock } from '../utils/stockUtils';
import { fetchAllRows } from '../lib/fetchAllRows';

/** Columns for stock views — avoids select('*') egress. */
export const SHOP_STOCK_COLUMNS =
  'product_id, item_code, name, model, category, wholesale_price, retail_price, pieces_per_carton, reorder_level, cartons_in, pieces_in, cartons_sold, pieces_sold, carton_adj, piece_adj' as const;

export const PRODUCT_STOCK_COLUMNS = SHOP_STOCK_COLUMNS;

function mapShopStockRowToProduct(r: ProductStock): Product {
  return {
    id: r.product_id,
    item_code: r.item_code,
    name: r.name,
    model: r.model ?? '',
    category: r.category ?? 'general',
    wholesale_price: Number(r.wholesale_price ?? 0),
    retail_price: Number(r.retail_price ?? 0),
    pieces_per_carton: r.pieces_per_carton ?? 1,
    reorder_level: r.reorder_level ?? 0,
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  } as Product;
}

export type StockLocation = 'store' | 'shop';

export interface InventoryByLocationRow {
  product_id: string;
  item_code: string;
  name: string;
  pieces_per_carton: number;
  location_id: string | null;
  location_name: string | null;
  location_type: 'warehouse' | 'shop' | null;
  total_units: number;
}

export interface StockLedgerEntry {
  id: string;
  product_id: string;
  item_code: string;
  product_name: string;
  quantity: number;
  action: string;
  location: string;
  reference: string;
  actor: string;
  created_at: string;
}

// ============================================================
// Inventory Service — queries against Supabase
// ============================================================

/**
 * Fetch all rows from the product_stock view, ordered by name (A-Z).
 * Returns TOTAL stock across all locations (warehouse + shop).
 * Used by admin/accountant Inventory page.
 */
export async function getInventory(): Promise<ProductStock[]> {
  const { data, error } = await supabase
    .from('product_stock')
    .select(PRODUCT_STOCK_COLUMNS)
    .order('name', { ascending: true });

  if (error) {
    console.error('getInventory error:', error.message);
    throw new Error(error.message);
  }

  return data as ProductStock[];
}

/**
 * Fetch stock split by location from product_stock_by_location.
 * Used by Inventory page for location-wise filtering.
 */
export async function getInventoryByLocation(): Promise<InventoryByLocationRow[]> {
  // product_stock_by_location has one row per product per location, so it passes
  // the 1000-row API cap on a big catalogue — page through it. The stable order
  // (…, product_id, location_id) keeps pages from skipping or repeating rows.
  try {
    return await fetchAllRows<InventoryByLocationRow>((from, to) =>
      supabase
        .from('product_stock_by_location')
        .select('product_id, item_code, name, pieces_per_carton, location_id, location_name, location_type, total_units')
        .order('location_name', { ascending: true })
        .order('name', { ascending: true })
        .order('product_id', { ascending: true })
        .order('location_id', { ascending: true })
        .range(from, to),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error('getInventoryByLocation error:', message);
    throw new Error(message);
  }
}

/**
 * Units available per product at ONE location — the same number the Stock page
 * shows for that location (both read product_stock_by_location). Clamped at 0.
 * Stock Transfers uses this so its "available" check can never disagree with Stock.
 */
export function buildLocationStockMap(
  rows: InventoryByLocationRow[],
  locationId: string,
): Record<string, number> {
  const map: Record<string, number> = {};
  if (!locationId) return map;
  for (const row of rows) {
    if (row.location_id !== locationId) continue;
    map[row.product_id] = (map[row.product_id] ?? 0) + Math.max(0, Number(row.total_units ?? 0));
  }
  return map;
}

/**
 * Single shop_stock fetch for POS — products + inventory rows (one round trip).
 */
export async function getPosShopCatalog(): Promise<{
  products: Product[];
  inventory: ProductStock[];
}> {
  const { data, error } = await supabase
    .from('shop_stock')
    .select(SHOP_STOCK_COLUMNS)
    .order('name', { ascending: true });

  if (error) {
    console.error('getPosShopCatalog error:', error.message);
    throw new Error(error.message);
  }

  const inventory = (data ?? []) as ProductStock[];
  const products = inventory
    .filter((r) => computeStock(r).totalPieces > 0)
    .map(mapShopStockRowToProduct);

  return { products, inventory };
}

/**
 * Fetch stock from the shop_stock view — only products physically in the shop.
 * Used by POS cashier. Stock only appears here after a Warehouse→Shop transfer.
 */
export async function getShopInventory(): Promise<ProductStock[]> {
  const { inventory } = await getPosShopCatalog();
  return inventory;
}

/**
 * Insert a stock adjustment row.
 * Accepts carton and piece deltas (can be negative for reductions).
 */
export async function insertStockAdjustment(
  data: Omit<StockAdjustment, 'id' | 'created_at'>
): Promise<StockAdjustment> {
  const { data: row, error } = await supabase
    .from('stock_adjustments')
    .insert(data)
    .select()
    .single();

  if (error) {
    console.error('insertStockAdjustment error:', error.message);
    throw new Error(error.message);
  }

  return row as StockAdjustment;
}

/**
 * Fetch movement rates (units sold in last 30 days) keyed by product_id.
 */
export async function getMovementRates(): Promise<Record<string, { units30d: number; perDay: number }>> {
  const { data, error } = await supabase
    .from('product_movement_30d')
    .select('product_id, units_sold_30d, units_per_day');

  if (error) {
    console.warn('getMovementRates:', error.message);
    return {};
  }

  const result: Record<string, { units30d: number; perDay: number }> = {};
  for (const row of data ?? []) {
    result[row.product_id] = {
      units30d: Number(row.units_sold_30d),
      perDay: Number(row.units_per_day),
    };
  }
  return result;
}

/**
 * Fetch weighted average cost per piece for a product list.
 * This is used by POS to prevent discounting below cost.
 */
export async function getAverageCostPerPiece(
  productIds: string[]
): Promise<Record<string, number>> {
  if (productIds.length === 0) return {};

  const { data, error } = await supabase
    .from('stock_batches')
    .select(`
      product_id,
      cartons,
      loose_pieces,
      cost_per_piece,
      products!inner ( pieces_per_carton )
    `)
    .in('product_id', productIds);

  if (error) {
    console.error('getAverageCostPerPiece error:', error.message);
    throw new Error(error.message);
  }

  const totals: Record<string, { pieces: number; cost: number }> = {};

  for (const row of (data ?? []) as Array<{
    product_id: string;
    cartons: number;
    loose_pieces: number;
    cost_per_piece: number;
    products?: { pieces_per_carton?: number } | Array<{ pieces_per_carton?: number }>;
  }>) {
    const product = Array.isArray(row.products) ? row.products[0] : row.products;
    const piecesPerCarton = Number(product?.pieces_per_carton ?? 1) || 1;
    const batchPieces = Number(row.cartons ?? 0) * piecesPerCarton + Number(row.loose_pieces ?? 0);
    const batchCost = batchPieces * Number(row.cost_per_piece ?? 0);

    if (!totals[row.product_id]) {
      totals[row.product_id] = { pieces: 0, cost: 0 };
    }

    totals[row.product_id].pieces += batchPieces;
    totals[row.product_id].cost += batchCost;
  }

  const averages: Record<string, number> = {};
  for (const [productId, total] of Object.entries(totals)) {
    averages[productId] = total.pieces > 0 ? total.cost / total.pieces : 0;
  }

  return averages;
}

/**
 * Fetch all available stock batches for a list of products.
 * Ordered by received_at (FIFO).
 */
export async function getBatchesForProducts(productIds: string[]): Promise<any[]> {
  if (productIds.length === 0) return [];
  const { data, error } = await supabase
    .from('stock_batches')
    .select('id, product_id, cartons, loose_pieces, cost_per_piece, notes, received_at, shipments(reference)')
    .in('product_id', productIds)
    .gt('cartons', 0)
    .order('received_at', { ascending: true });
  
  if (error) throw new Error(error.message);
  return data;
}

export async function transferStoreToShop(data: {
  product_id: string;
  units: number;
  note?: string;
  transferred_by: string;
}): Promise<void> {
  const units = Math.max(0, Math.floor(data.units));
  if (units <= 0) {
    throw new Error('Transfer quantity must be greater than zero.');
  }

  const suffix = data.note?.trim() ? ` ${data.note.trim()}` : '';
  const rows = [
    {
      product_id: data.product_id,
      adjustment_pieces: -units,
      reason: `[TRANSFER-OUT STORE->SHOP]${suffix}`,
      adjusted_by: data.transferred_by,
    },
    {
      product_id: data.product_id,
      adjustment_pieces: units,
      reason: `[TRANSFER-IN STORE->SHOP]${suffix}`,
      adjusted_by: data.transferred_by,
    },
  ];

  const { error } = await supabase.from('stock_adjustments').insert(rows);
  if (error) {
    throw new Error(error.message);
  }
}

export async function getStockLedger(productId?: string, limit: number | null = 200): Promise<StockLedgerEntry[]> {
  type ProductJoin = { name?: string; item_code?: string; pieces_per_carton?: number } | Array<{ name?: string; item_code?: string; pieces_per_carton?: number }>;
  type ShipmentJoin = { reference?: string } | Array<{ reference?: string }>;
  type LocationJoin = { name?: string; type?: string } | Array<{ name?: string; type?: string }>;
  type StockInRow = {
    id: string;
    product_id: string;
    cartons: number;
    loose_pieces: number;
    original_units: number | null;
    notes: string;
    received_at: string;
    products?: ProductJoin;
    shipments?: ShipmentJoin;
    locations?: LocationJoin;
  };
  type SalesRow = {
    id: string;
    product_id: string;
    cartons: number;
    pieces: number;
    created_at: string;
    products?: ProductJoin;
    invoices?: { invoice_no?: string; created_at?: string } | Array<{ invoice_no?: string; created_at?: string }>;
  };
  type AdjustmentRow = {
    id: string;
    product_id: string;
    adjustment_pieces: number;
    reason: string;
    adjusted_by: string;
    created_at: string;
    products?: ProductJoin;
    locations?: LocationJoin;
  };

  // limit === null → full history: page through each source (PostgREST caps a response at 1000 rows)
  const PAGE = 1000;
  async function fetchRows<T>(
    build: () => { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }> }
  ): Promise<{ data: T[]; error: { message: string } | null }> {
    if (limit !== null) {
      const { data, error } = await build().range(0, limit - 1);
      return { data: data ?? [], error };
    }
    const all: T[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await build().range(from, from + PAGE - 1);
      if (error) return { data: all, error };
      all.push(...(data ?? []));
      if (!data || data.length < PAGE) break;
    }
    return { data: all, error: null };
  }

  const buildBatches = () => {
    let q = supabase
      .from('stock_batches')
      .select('id, product_id, cartons, loose_pieces, original_units, notes, received_at, products(name, item_code, pieces_per_carton), shipments(reference), locations(name, type)')
      .order('received_at', { ascending: false });
    if (productId) q = q.eq('product_id', productId);
    return q;
  };
  const buildSales = () => {
    let q = supabase
      .from('invoice_items')
      .select('id, product_id, cartons, pieces, created_at, products(name, item_code, pieces_per_carton), invoices(invoice_no, created_at)')
      .order('created_at', { ascending: false });
    if (productId) q = q.eq('product_id', productId);
    return q;
  };
  const buildAdjustments = () => {
    let q = supabase
      .from('stock_adjustments')
      .select('id, product_id, adjustment_pieces, reason, adjusted_by, created_at, products(name, item_code), locations(name, type)')
      .order('created_at', { ascending: false });
    if (productId) q = q.eq('product_id', productId);
    return q;
  };

  const [
    { data: stockInRows, error: stockInError },
    { data: salesRows, error: salesError },
    { data: adjustmentRows, error: adjustmentError },
  ] = await Promise.all([
    fetchRows<StockInRow>(buildBatches as never),
    fetchRows<SalesRow>(buildSales as never),
    fetchRows<AdjustmentRow>(buildAdjustments as never),
  ]);

  if (stockInError) throw new Error(stockInError.message);
  if (salesError) throw new Error(salesError.message);
  if (adjustmentError) throw new Error(adjustmentError.message);

  const stockInLedger = ((stockInRows ?? []) as StockInRow[]).map((row) => {
    const product = Array.isArray(row.products) ? row.products[0] : row.products;
    const shipment = Array.isArray(row.shipments) ? row.shipments[0] : row.shipments;
    const locationObj = Array.isArray(row.locations) ? row.locations[0] : row.locations;
    const piecesPerCarton = Number(product?.pieces_per_carton ?? 1) || 1;
    // Prefer original_units (immutable at receipt time) so FIFO deductions don't
    // retroactively change the displayed received quantity in the history.
    const quantity = row.original_units != null
      ? Number(row.original_units)
      : Number(row.cartons ?? 0) * piecesPerCarton + Number(row.loose_pieces ?? 0);
    return {
      id: `stock-${row.id}`,
      product_id: row.product_id,
      item_code: product?.item_code ?? '-',
      product_name: product?.name ?? 'Unknown Product',
      quantity,
      action: 'Stock In',
      location: locationObj?.name ?? 'Shop',
      reference: shipment?.reference ?? row.notes ?? '',
      actor: 'procurement',
      created_at: row.received_at,
    };
  });

  const salesLedger = ((salesRows ?? []) as SalesRow[]).map((row) => {
    const product = Array.isArray(row.products) ? row.products[0] : row.products;
    const invoice = Array.isArray(row.invoices) ? row.invoices[0] : row.invoices;
    const piecesPerCarton = Number(product?.pieces_per_carton ?? 1) || 1;
    const quantity = -1 * (Number(row.cartons ?? 0) * piecesPerCarton + Number(row.pieces ?? 0));
    return {
      id: `sale-${row.id}`,
      product_id: row.product_id,
      item_code: product?.item_code ?? '-',
      product_name: product?.name ?? 'Unknown Product',
      quantity,
      action: 'Sale',
      location: 'Shop',
      reference: invoice?.invoice_no ?? '',
      actor: 'pos',
      created_at: invoice?.created_at ?? row.created_at,
    };
  });

  const adjustmentLedger = ((adjustmentRows ?? []) as AdjustmentRow[]).map((row) => {
    const product = Array.isArray(row.products) ? row.products[0] : row.products;
    const locationObj = Array.isArray(row.locations) ? row.locations[0] : row.locations;
    const reason = String(row.reason ?? '');
    let action = Number(row.adjustment_pieces) >= 0 ? 'Adjustment In' : 'Adjustment Out';
    let location = locationObj?.name ?? '—';

    if (reason.startsWith('[CANCEL]')) {
      action = 'Invoice Cancelled';
      location = locationObj?.name ?? 'Shop';
    } else if (reason.startsWith('[TRANSFER-OUT STORE->SHOP]') || /^Transfer out:/i.test(reason)) {
      action = 'Transfer Out';
      location = locationObj?.name ?? 'Main Warehouse';
    } else if (reason.startsWith('[TRANSFER-IN STORE->SHOP]') || /^Transfer in:/i.test(reason)) {
      action = 'Transfer In';
      location = locationObj?.name ?? 'Shop';
    } else if (/^Supplier Return:/i.test(reason)) {
      action = 'Supplier Return';
      location = locationObj?.name ?? 'Main Warehouse';
    } else if (reason.toLowerCase().includes('return')) {
      action = 'Sale Return';
      location = locationObj?.name ?? 'Shop';
    }

    return {
      id: `adj-${row.id}`,
      product_id: row.product_id,
      item_code: product?.item_code ?? '-',
      product_name: product?.name ?? 'Unknown Product',
      quantity: Number(row.adjustment_pieces ?? 0),
      action,
      location,
      reference: reason,
      actor: row.adjusted_by || 'system',
      created_at: row.created_at,
    };
  });

  return [...stockInLedger, ...salesLedger, ...adjustmentLedger]
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, limit ?? undefined);
}

// ============================================================
// Full stock history of ONE product — every movement from the start, with a running balance
// ============================================================

export interface StockHistoryLine {
  id: string;
  when: string;
  action: string;
  location: string;
  /** Signed pieces: + stock in, - stock out. */
  quantity: number;
  /** Pieces on hand after this line. */
  balance: number;
  /** Invoice / GRN / transfer / return number (the document behind the movement). */
  reference: string;
  /** Extra words (adjustment reason, note) shown under the reference. */
  note: string;
  by: string;
}

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);

/** Pull the document number out of a free-text adjustment reason, e.g. "Transfer out: ST0004 → ...". */
function referenceFromReason(reason: string): string {
  const m = reason.match(/\b(ST\d+|INV-\w+|EXC-\w+|RET-\w+|PO-?\w+|GRN-?\w+)\b/i);
  return m ? m[1].toUpperCase() : '';
}

/**
 * Every stock movement of a product, oldest first, each with the quantity left afterwards.
 *
 * Built from the records that survive: purchase receipts (GRN), sales, exchanges, customer returns,
 * transfers and manual adjustments / cancellations / damages. Stock that arrived before any of
 * those were recorded (opening stock, imports, batches already used up) is shown as the first
 * line, worked out so the final balance equals the stock on hand today.
 *
 * @param currentUnits pieces on hand now (all locations) — what the last balance must equal.
 */
export async function getProductStockHistory(productId: string, currentUnits: number): Promise<StockHistoryLine[]> {
  const PAGE = 1000;
  async function all<T>(build: () => { range: (a: number, b: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }> }): Promise<T[]> {
    const rows: T[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await build().range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      rows.push(...(data ?? []));
      if (!data || data.length < PAGE) break;
    }
    return rows;
  }

  // Sales are essential; the other sources are best-effort so one unavailable table never blanks the history.
  const optional = async <T,>(label: string, run: Promise<T[]>): Promise<T[]> => {
    try { return await run; } catch (err) {
      console.warn(`Stock history: ${label} could not be loaded`, err);
      return [];
    }
  };

  const [product, receipts, sales, returnRows, adjustments, transferRows] = await Promise.all([
    supabase.from('products').select('pieces_per_carton, created_at').eq('id', productId).single(),
    optional('purchase receipts', all<any>(() => supabase
      .from('purchase_receive')
      .select('id, received_units, damaged_units, received_at, purchases(reference, status, created_at, locations(name))')
      .eq('product_id', productId).order('received_at', { ascending: true }) as never)),
    all<any>(() => supabase
      .from('invoice_items')
      .select('id, cartons, pieces, unit_price, created_at, products(pieces_per_carton), invoices(invoice_no, created_at, notes, salesperson_name, salesperson:salespeople(name))')
      .eq('product_id', productId).gte('unit_price', 0).order('created_at', { ascending: true }) as never),
    optional('returns', all<any>(() => supabase
      .from('sales_return_items')
      .select('id, return_cartons, return_pieces, products(pieces_per_carton), sales_returns!inner(return_number, return_type, status, reason, resolution_type, returned_by, created_at, updated_at, location:locations(name), original:invoices!original_invoice_id(invoice_no))')
      .eq('product_id', productId) as never)),
    all<any>(() => supabase
      .from('stock_adjustments')
      .select('id, adjustment_pieces, reason, adjusted_by, created_at, locations(name)')
      .eq('product_id', productId).order('created_at', { ascending: true }) as never),
    optional('transfers', all<any>(() => supabase
      .from('stock_transfer_items')
      .select('id, quantity, stock_transfers!inner(reference, status, completed_at, created_at, approved_by, requested_by, to_loc:locations!to_location_id(name))')
      .eq('product_id', productId) as never)),
  ]);

  const ppcOf = (p: unknown) => Number(one<{ pieces_per_carton?: number }>(p as never)?.pieces_per_carton ?? 1) || 1;
  type Raw = Omit<StockHistoryLine, 'balance'> & { order: number };
  const lines: Raw[] = [];

  // GRN — stock received against a purchase order
  for (const r of receipts) {
    const pu = one<{ reference?: string; status?: string; created_at?: string; locations?: unknown }>(r.purchases);
    if (pu && pu.status && !['received', 'completed'].includes(pu.status)) continue;
    const qty = Math.max(0, Number(r.received_units ?? 0) - Number(r.damaged_units ?? 0));
    if (qty <= 0) continue;
    lines.push({
      id: `grn-${r.id}`, when: r.received_at ?? pu?.created_at ?? '', action: 'GRN (stock in)',
      location: one<{ name?: string }>(pu?.locations as never)?.name ?? 'Warehouse',
      quantity: qty, reference: pu?.reference ?? '', note: '', by: 'Procurement', order: 0,
    });
  }

  // Sales and exchange items handed out
  for (const r of sales) {
    const inv = one<{ invoice_no?: string; created_at?: string; salesperson_name?: string; salesperson?: unknown }>(r.invoices);
    const qty = Number(r.cartons ?? 0) * ppcOf(r.products) + Number(r.pieces ?? 0);
    if (qty <= 0) continue;
    const isExchange = (inv?.invoice_no ?? '').startsWith('EXC-');
    const sp = one<{ name?: string }>(inv?.salesperson as never)?.name ?? inv?.salesperson_name;
    lines.push({
      id: `sale-${r.id}`, when: inv?.created_at ?? r.created_at, action: isExchange ? 'Exchange (given)' : 'Sale',
      location: 'Shop', quantity: -qty, reference: inv?.invoice_no ?? '', note: '', by: sp || 'POS', order: 1,
    });
  }

  // Customer returns and exchanges (stock coming back), damaged-return replacements (stock going out)
  for (const r of returnRows) {
    const sr = one<any>(r.sales_returns);
    if (!sr || sr.status === 'Cancelled') continue;
    const qty = Number(r.return_cartons ?? 0) * ppcOf(r.products) + Number(r.return_pieces ?? 0);
    if (qty <= 0) continue;
    const isDamaged = sr.return_type === 'Return' && String(sr.reason ?? '').trim().toLowerCase() === 'damaged';
    const loc = one<{ name?: string }>(sr.location)?.name ?? 'Shop';
    const orig = one<{ invoice_no?: string }>(sr.original)?.invoice_no;
    if (!isDamaged) {
      lines.push({
        id: `ret-${r.id}`, when: sr.created_at, action: sr.return_type === 'Exchange' ? 'Exchange (returned)' : 'Customer return',
        location: loc, quantity: qty, reference: sr.return_number, note: orig ? `on ${orig}` : '', by: sr.returned_by || '—', order: 0,
      });
    } else if (sr.resolution_type === 'Replaced') {
      lines.push({
        id: `dmg-${r.id}`, when: sr.updated_at ?? sr.created_at, action: 'Damage replacement',
        location: loc, quantity: -qty, reference: sr.return_number, note: orig ? `on ${orig}` : '', by: sr.returned_by || '—', order: 1,
      });
    }
  }

  // Manual adjustments, cancellations, damages, supplier returns, transfers out
  const transferInSeen = new Set<string>();
  for (const a of adjustments) {
    const reason = String(a.reason ?? '');
    const qty = Number(a.adjustment_pieces ?? 0);
    if (qty === 0) continue;
    let action = qty >= 0 ? 'Adjustment in' : 'Adjustment out';
    if (reason.startsWith('[CANCEL]')) action = 'Invoice cancelled (stock back)';
    else if (reason.startsWith('[TRANSFER-OUT STORE->SHOP]') || /^Transfer out:/i.test(reason)) action = 'Transfer out';
    else if (reason.startsWith('[TRANSFER-IN STORE->SHOP]') || /^Transfer in:/i.test(reason)) action = 'Transfer in';
    else if (/^Supplier Return:/i.test(reason)) action = 'Supplier return';
    else if (/damage/i.test(reason)) action = 'Damage / write-off';
    else if (reason.toLowerCase().includes('return')) action = 'Return adjustment';
    const ref = referenceFromReason(reason);
    if (action === 'Transfer in' && ref) transferInSeen.add(ref);
    lines.push({
      id: `adj-${a.id}`, when: a.created_at, action, location: one<{ name?: string }>(a.locations)?.name ?? '—',
      quantity: qty, reference: ref, note: reason.replace(/^\[[A-Z>\- ]+\]\s*/, ''), by: a.adjusted_by || 'system', order: qty >= 0 ? 0 : 1,
    });
  }

  // Transfers received at the destination (the matching "out" is the adjustment above)
  for (const t of transferRows) {
    const tr = one<any>(t.stock_transfers);
    if (!tr || tr.status !== 'completed' || transferInSeen.has(String(tr.reference).toUpperCase())) continue;
    lines.push({
      id: `trf-${t.id}`, when: tr.completed_at ?? tr.created_at, action: 'Transfer in',
      location: one<{ name?: string }>(tr.to_loc)?.name ?? 'Shop', quantity: Number(t.quantity ?? 0),
      reference: tr.reference, note: '', by: tr.approved_by || tr.requested_by || '—', order: 0,
    });
  }

  const dated = lines.filter(l => l.when && !Number.isNaN(new Date(l.when).getTime()));
  dated.sort((a, b) => new Date(a.when).getTime() - new Date(b.when).getTime() || a.order - b.order);

  // Whatever the records above do not explain is stock that was already there at the start.
  const recorded = dated.reduce((s, l) => s + l.quantity, 0);
  const opening = currentUnits - recorded;
  const created = (product.data as { created_at?: string } | null)?.created_at;
  const firstWhen = dated.length ? new Date(dated[0].when).getTime() : Date.now();
  const openingWhen = new Date(Math.min(firstWhen, created ? new Date(created).getTime() : firstWhen) - 1000).toISOString();

  const result: StockHistoryLine[] = [];
  let balance = 0;
  if (opening !== 0) {
    balance = opening;
    result.push({
      id: 'opening', when: openingWhen,
      action: opening > 0 ? 'Opening stock' : 'Earlier stock correction',
      location: '—', quantity: opening, balance, reference: '',
      note: opening > 0 ? 'Stock on hand before the first recorded movement' : 'Stock change that was not recorded', by: '—',
    });
  }
  for (const l of dated) {
    balance += l.quantity;
    const { order: _order, ...rest } = l;
    result.push({ ...rest, balance });
  }
  return result;
}
