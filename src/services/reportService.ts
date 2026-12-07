import { supabase } from '../lib/supabase';
import { listPriceFor } from '../utils/profit';
import { fetchAllRows } from '../lib/fetchAllRows';
import { PRODUCT_STOCK_COLUMNS } from './inventoryService';
import {
  signedSaleUnits, colomboTodayKey, colomboEndOfDayIso,
  sumSalesRevenue, sumSalesCogs, summarizeReturns, type ReturnRowForTotals,
} from '../utils/reportUtils';

// ============================================================
// Types & Interfaces
// ============================================================

export interface DashboardStats {
  totalRevenue: number;
  totalOrders: number;
  newCustomers: number;
  successRate: number;
}

export interface DashboardMetrics {
  revenue: number;
  expenses: number;
  customers: number;
  lowStockCount: number;
  cogs: number;
  netProfit: number;
}

export interface ProductMovement {
  name: string;
  totalSold: number;
  rank: 'fast' | 'slow';
}

export interface TopPerformer {
  product_id: string;
  name: string;
  revenue: number;
  unitsSold: number;
  rank: number;
}

export interface RecentSale {
  invoice_no: string;
  customer_name: string;
  product_name: string;
  total: number;
  payment_status: 'paid' | 'partial' | 'unpaid';
  created_at: string;
}

export interface ProfitExpensePoint {
  month: string;
  revenue: number;
  expenses: number;
  profit: number;
}

// ============================================================
// Phase 1: Service Layer Extensions
// ============================================================

/** 1.1 Profit & Loss Report */
export const getProfitAndLoss = async (from?: string, to?: string) => {
  // Each query is paged: one API response is capped at 1000 rows, which would
  // silently drop everything older than the latest ~1000 rows on long ranges.
  type InvRow = { total: number; subtotal: number; discount: number; payment_status: string; created_at: string };
  type ExpRow = { amount: number; created_at: string };
  const [invoices, expenses, items] = await Promise.all([
    fetchAllRows<InvRow>((lo, hi) => {
      let q = supabase.from('invoices').select('total, subtotal, discount, payment_status, created_at');
      if (from) q = q.gte('created_at', from);
      if (to) q = q.lte('created_at', to);
      return q.order('id').range(lo, hi);
    }),
    fetchAllRows<ExpRow>((lo, hi) => {
      let q = supabase.from('expenses').select('amount, created_at');
      if (from) q = q.gte('created_at', from);
      if (to) q = q.lte('created_at', to);
      return q.order('id').range(lo, hi);
    }),
    // Line items are selected through their invoice's date (not their own
    // created_at) so revenue and COGS always cover the same set of invoices.
    fetchAllRows<any>((lo, hi) => {
      let q = supabase.from('invoice_items').select('total, cartons, pieces, products(pieces_per_carton, cost_price), invoices!inner(payment_status, created_at)');
      if (from) q = q.gte('invoices.created_at', from);
      if (to) q = q.lte('invoices.created_at', to);
      return q.order('id').range(lo, hi);
    }),
  ]);
  const returns = await getReturnsAdjustment(from, to);

  // Every non-cancelled sale (cash, online, credit — paid or not), less returns.
  const grossSales = sumSalesRevenue(invoices);
  const revenue = grossSales - returns.revenue;

  const totalExpenses = expenses.reduce((sum, e) => sum + Number(e.amount), 0);

  // Same invoices as revenue; the cost of returned stock is reversed.
  const salesCogs = sumSalesCogs(items);
  const cogs = salesCogs - returns.cogs;

  const grossProfit = revenue - cogs;
  const netProfit = grossProfit - totalExpenses;

  return {
    revenue, cogs, grossProfit, expenses: totalExpenses, netProfit,
    grossSales, returns: returns.revenue, salesCogs, returnedCogs: returns.cogs,
  };
};

/**
 * Customer returns in a period: value taken back and the cost put back into
 * stock. Shared by the P&L, Sales Report and Sales Profit report.
 */
export const getReturnsAdjustment = async (from?: string, to?: string) => {
  const rows = await fetchAllRows<ReturnRowForTotals>((lo, hi) => {
    let q = supabase
      .from('sales_returns')
      .select('return_type, reason, status, sales_return_items(return_cartons, return_pieces, total, products(pieces_per_carton, cost_price))')
      .eq('return_type', 'Return')
      .neq('status', 'Cancelled');
    if (from) q = q.gte('created_at', from);
    if (to) q = q.lte('created_at', to);
    return q.order('id').range(lo, hi);
  });
  return summarizeReturns(rows);
};

/** 1.2 Sales Profit Report */
export const getSalesProfitReport = async (from?: string, to?: string) => {
  // Paged: one API response is capped at 1000 rows.
  const data = await fetchAllRows<any>((lo, hi) => {
    let query = supabase
      .from('invoice_items')
      .select('invoice_id, product_id, cartons, pieces, unit_price, total, created_at, products(name, pieces_per_carton, cost_price, wholesale_price, retail_price), invoices!inner(invoice_no, mode, payment_status, created_at, salesperson_id, salesperson_name, subtotal, discount, salesperson:salespeople(name))');
    // Filter by the invoice's date so this report and the P&L cover the same bills.
    if (from) query = query.gte('invoices.created_at', from);
    if (to) query = query.lte('invoices.created_at', to);
    return query.order('created_at', { ascending: false }).order('id').range(lo, hi);
  });

  return data
    .filter(item => (item.invoices as { payment_status?: string } | null)?.payment_status !== 'cancelled')
    .map(item => {
    const prod = item.products as { name?: string; pieces_per_carton?: number; cost_price?: number; wholesale_price?: number; retail_price?: number } | null;
    const ppc = prod?.pieces_per_carton || 1;
    // Exchange return credit lines carry a negative unit_price — show them as a
    // negative quantity / negative cost so the line nets the original sale out
    // rather than reading as a second sale at a huge loss.
    const totalPieces = signedSaleUnits(item.cartons * ppc + item.pieces, item.unit_price);
    const unitCost = prod?.cost_price || 0;
    const totalCost = unitCost * totalPieces;
    const inv = item.invoices as {
      invoice_no?: string;
      mode?: string;
      salesperson?: { name?: string } | { name?: string }[];
      salesperson_name?: string;
      subtotal?: number;
      discount?: number;
    } | null;
    const salesperson = inv?.salesperson;
    const spName = Array.isArray(salesperson) ? salesperson[0]?.name : salesperson?.name;

    // Allocate the bill-level discount proportionally across line items
    const discountRatio = inv?.subtotal ? Number(inv.discount) / Number(inv.subtotal) : 0;
    const allocatedDiscount = Number(item.total) * discountRatio;
    const netRevenue = Number(item.total) - allocatedDiscount;
    const profit = netRevenue - totalCost;
    // Sold price minus the product's set selling price (wholesale or retail by bill mode).
    const sellingProfit = netRevenue - listPriceFor(inv?.mode, prod) * totalPieces;

    return {
      invoice_no: inv?.invoice_no,
      product: prod?.name,
      salesperson_name: spName ?? inv?.salesperson_name ?? null,
      quantity: totalPieces,
      selling_price: item.unit_price,
      cost_price: unitCost,
      discount: allocatedDiscount,
      total_revenue: netRevenue,
      total_cost: totalCost,
      profit,
      selling_profit: sellingProfit
    };
  });
};

/** 2.1 Current Stock Report */
export const getCurrentStockReport = async () => {
  const { data, error } = await supabase
    .from('product_stock')
    .select(PRODUCT_STOCK_COLUMNS)
    .order('name', { ascending: true });

  if (error) throw error;
  return data ?? [];
};

type AsOfRow = {
  product_id: string; name: string; item_code: string | null; pieces_per_carton: number;
  location_id: string | null; location_name: string | null; location_type: string | null;
  units: number; unit_cost: number;
};

/**
 * Stock + unit cost per product/location as at the END of `asOfDate` (YYYY-MM-DD, Colombo),
 * rebuilt from the stock movement history (see migration 20261107000000_stock_history_as_of).
 */
const getStockAsOfRows = async (asOfDate: string): Promise<AsOfRow[]> => {
  const { data, error } = await supabase.rpc('get_stock_as_of', { p_as_of: colomboEndOfDayIso(asOfDate) });
  if (error) {
    throw new Error(
      `Could not load stock as of ${asOfDate}: ${error.message}. ` +
      'Make sure migration 20261107000000_stock_history_as_of.sql has been run on the database.'
    );
  }
  return (data ?? []) as AsOfRow[];
};

/** 2.1a Current Stock Report by Location (pass asOfDate for a past day) */
export const getCurrentStockReportByLocation = async (asOfDate?: string) => {
  if (asOfDate && asOfDate < colomboTodayKey()) {
    const rows = await getStockAsOfRows(asOfDate);
    const grouped: Record<string, { location_id: string | null; location_name: string | null; location_type: string | null; products: any[] }> = {};
    rows
      .slice()
      .sort((a, b) => (a.location_name ?? '').localeCompare(b.location_name ?? '') || a.name.localeCompare(b.name))
      .forEach((r) => {
        const key = r.location_id || 'unassigned';
        if (!grouped[key]) {
          grouped[key] = { location_id: r.location_id, location_name: r.location_name || 'Unassigned', location_type: r.location_type, products: [] };
        }
        grouped[key].products.push({
          product_id: r.product_id, name: r.name, item_code: r.item_code,
          pieces_per_carton: r.pieces_per_carton, location_id: r.location_id,
          location_name: r.location_name, location_type: r.location_type, total_units: Number(r.units),
        });
      });
    return Object.values(grouped);
  }

  const { data, error } = await supabase
    .from('product_stock_by_location')
    .select('product_id, name, item_code, pieces_per_carton, location_id, location_name, location_type, total_units')
    .order('location_name', { ascending: true })
    .order('name', { ascending: true });

  if (error) throw error;

  const grouped: Record<string, { location_id: string | null; location_name: string | null; location_type: string | null; products: NonNullable<typeof data> }> = {};

  (data || []).forEach(row => {
    const locKey = row.location_id || 'unassigned';
    if (!grouped[locKey]) {
      grouped[locKey] = {
        location_id: row.location_id,
        location_name: row.location_name || 'Unassigned',
        location_type: row.location_type,
        products: []
      };
    }
    grouped[locKey].products.push(row);
  });

  return Object.values(grouped);
};

/** 2.4 Low Stock Report */
export const getLowStockReport = async (threshold = 10) => {
  const stocks = await getCurrentStockReport();
  return stocks.filter(s => {
    const remaining = (s.cartons_in + s.carton_adj - s.cartons_sold) * s.pieces_per_carton +
                      (s.pieces_in + s.piece_adj - s.pieces_sold);
    return remaining <= threshold;
  });
};

/** 3.1 Daily Sales Report */
export const getDailySalesReport = async (from?: string, to?: string) => {
  let query = supabase.from('invoices').select('total, payment_status, created_at').neq('payment_status', 'cancelled');
  if (from) query = query.gte('created_at', from);
  if (to) query = query.lte('created_at', to);

  const { data, error } = await query;
  if (error) throw error;

  const totalSales = (data || []).reduce((sum, i) => sum + Number(i.total), 0);
  const transactions = data?.length || 0;

  return { totalSales, transactions, data };
};

export const getDashboardStats = async (): Promise<DashboardStats> => {
  const { data, error } = await supabase.rpc('get_dashboard_stats');
  if (error) throw error;
  const row = data as Record<string, number>;
  return {
    totalRevenue: Number(row.totalRevenue ?? 0),
    totalOrders: Number(row.totalOrders ?? 0),
    newCustomers: Number(row.newCustomers ?? 0),
    successRate: Number(row.successRate ?? 100),
  };
};

export const getRecentSales = async (): Promise<RecentSale[]> => {
  const { data, error } = await supabase
    .from('invoices')
    .select('invoice_no, total, payment_status, created_at, customers(name), invoice_items(total, products(name))')
    .neq('payment_status', 'cancelled')
    .order('created_at', { ascending: false })
    .limit(8);

  if (error) throw error;

  return (data || []).map(inv => {
    const items = (inv.invoice_items as { total?: number; products?: { name?: string } }[]) || [];
    const productName = items.length === 1 ? (items[0]?.products?.name || 'Item') : `${items.length} items`;
    return {
      invoice_no: inv.invoice_no,
      customer_name: (inv.customers as { name?: string } | null)?.name || '—',
      product_name: productName,
      total: Number(inv.total),
      payment_status: inv.payment_status as RecentSale['payment_status'],
      created_at: inv.created_at || '',
    };
  });
};

export const getDashboardMetrics = async (): Promise<DashboardMetrics> => {
  const { data, error } = await supabase.rpc('get_dashboard_metrics', { p_low_stock_threshold: 10 });
  if (error) throw error;
  const row = data as Record<string, number>;
  return {
    revenue: Number(row.revenue ?? 0),
    expenses: Number(row.expenses ?? 0),
    customers: Number(row.customers ?? 0),
    lowStockCount: Number(row.lowStockCount ?? 0),
    cogs: Number(row.cogs ?? 0),
    netProfit: Number(row.netProfit ?? 0),
  };
};

/** Profit from selling price (sold price - set price) across all sales. null when the database function is not installed yet. */
export const getSellingPriceProfit = async (): Promise<number | null> => {
  const { data, error } = await supabase.rpc('get_selling_price_profit');
  if (error) return null;
  return Number(data ?? 0);
};

export const getTopPerformers = async (period: 'day' | 'month' | 'all' = 'month'): Promise<TopPerformer[]> => {
  const { data, error } = await supabase.rpc('get_top_performers', { p_period: period });
  if (error) throw error;
  return ((data as TopPerformer[]) ?? []).map((item) => ({
    product_id: item.product_id,
    name: item.name,
    revenue: Number(item.revenue ?? 0),
    unitsSold: Number(item.unitsSold ?? 0),
    rank: Number(item.rank ?? 0),
  }));
};

export const getProfitExpensesTimeline = async (): Promise<ProfitExpensePoint[]> => {
  const { data, error } = await supabase.rpc('get_profit_expenses_timeline');
  if (error) throw error;
  return ((data as ProfitExpensePoint[]) ?? []).map((pt) => ({
    month: pt.month,
    revenue: Number(pt.revenue ?? 0),
    expenses: Number(pt.expenses ?? 0),
    profit: Number(pt.profit ?? 0),
  }));
};

export const getCategoryDistribution = async (): Promise<{ name: string; value: number }[]> => {
  const { data, error } = await supabase.rpc('get_category_distribution');
  if (error) throw error;
  return ((data as { name: string; value: number }[]) ?? []).map((row) => ({
    name: row.name,
    value: Number(row.value ?? 0),
  }));
};

/** Stock valuation grouped by location (server-side aggregate). Pass asOfDate for a past day. */
export const getStockValuationReport = async (asOfDate?: string) => {
  if (asOfDate && asOfDate < colomboTodayKey()) {
    const rows = await getStockAsOfRows(asOfDate);
    const byLoc = new Map<string, {
      location_id: string | null; location_name: string; location_type: string | null;
      products: Array<{ product_id: string; name: string; item_code: string; available: number; unitCost: number; valuation: number }>;
      totalValuation: number;
    }>();
    rows.forEach((r) => {
      const key = r.location_id || 'unassigned';
      if (!byLoc.has(key)) {
        byLoc.set(key, { location_id: r.location_id, location_name: r.location_name || 'Unassigned', location_type: r.location_type, products: [], totalValuation: 0 });
      }
      const loc = byLoc.get(key)!;
      const available = Number(r.units);
      const unitCost = Number(r.unit_cost);
      const valuation = available * unitCost;
      loc.products.push({ product_id: r.product_id, name: r.name, item_code: r.item_code ?? '', available, unitCost, valuation });
      loc.totalValuation += valuation;
    });
    const order = (t: string | null) => (t === 'shop' ? 0 : t === 'warehouse' ? 1 : 2);
    return Array.from(byLoc.values())
      .map((loc) => ({ ...loc, products: loc.products.sort((a, b) => b.valuation - a.valuation) }))
      .sort((a, b) => order(a.location_type) - order(b.location_type) || a.location_name.localeCompare(b.location_name));
  }

  const { data, error } = await supabase.rpc('get_stock_valuation_report');
  if (error) throw error;
  return (data ?? []) as Array<{
    location_id: string | null;
    location_name: string;
    location_type: string | null;
    products: Array<{
      product_id: string;
      name: string;
      item_code: string;
      available: number;
      unitCost: number;
      valuation: number;
    }>;
    totalValuation: number;
  }>;
};
