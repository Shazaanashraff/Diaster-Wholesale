-- ============================================================================
-- Performance indexes for the live ERP database (Supabase "Disk IO Budget" warnings)
-- ============================================================================
--
-- WHAT THIS DOES
--   Adds indexes on the columns the app filters, joins and sorts on most:
--   invoice items, invoices, payments, stock batches, stock adjustments, returns,
--   expenses and other income. Postgres does not index foreign-key columns by
--   itself, so today most of these lookups read the whole table from disk.
--
-- WHAT THIS DOES NOT DO
--   It changes no data, drops nothing and alters no table or column. An index is
--   a separate lookup structure; it can be removed later with DROP INDEX and the
--   table data is untouched.
--
-- WHY "CONCURRENTLY"
--   CREATE INDEX CONCURRENTLY builds each index without blocking inserts or
--   updates, so the tills can keep selling while it runs. Each index takes a few
--   seconds on tables of this size; reads and writes carry on as normal.
--
-- HOW TO RUN (Supabase dashboard > SQL Editor)
--   CONCURRENTLY cannot run inside a transaction, and the SQL Editor wraps a
--   multi-statement run in one. So:
--     1. Optional: run STEP 0 to see table sizes.
--     2. Select ONE "CREATE INDEX" line at a time and press Run. Repeat for each.
--        (If you see "cannot run inside a transaction block", you ran several at once.)
--     3. Run STEP 2 at the end. It should return no rows.
--   Every statement uses IF NOT EXISTS, so running one twice is harmless.
--   Best done outside trading hours, though it is safe during them.
--
-- ============================================================================


-- ── STEP 0 (optional, read-only): table sizes ───────────────────────────────
-- SELECT relname AS table_name, n_live_tup AS approx_rows,
--        pg_size_pretty(pg_total_relation_size(relid)) AS total_size
-- FROM pg_stat_user_tables
-- WHERE schemaname = 'public'
-- ORDER BY pg_total_relation_size(relid) DESC
-- LIMIT 20;


-- ── STEP 1: one at a time ───────────────────────────────────────────────────

-- Invoice lines: loaded per invoice, joined to products in every sales/profit report.
-- Usually the largest table, so this pair takes the longest (still seconds to a minute).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoice_items_invoice_id ON public.invoice_items (invoice_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoice_items_product_id ON public.invoice_items (product_id);

-- Invoices: customer history, outstanding balances, date-range reports, dashboard.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_customer_id ON public.invoices (customer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_created_at ON public.invoices (created_at);

-- Payments: per invoice and per customer balances, Daily Finance and Cash Flow reports.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_invoice_id ON public.payments (invoice_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_customer_id ON public.payments (customer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_paid_at ON public.payments (paid_at);

-- Stock batches: FIFO picks at every sale, shop_stock / product_stock views, stock check trigger.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_batches_product_location_received ON public.stock_batches (product_id, location_id, received_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_batches_location_id ON public.stock_batches (location_id);

-- Stock adjustments: same stock views and stock check trigger.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_adjustments_product_location ON public.stock_adjustments (product_id, location_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_adjustments_location_id ON public.stock_adjustments (location_id);

-- Returns: return history and the returns value in dashboard / P&L.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_returns_created_at ON public.sales_returns (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_return_items_return_id ON public.sales_return_items (return_id);

-- Loyalty points per customer.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_loyalty_transactions_customer_id ON public.loyalty_transactions (customer_id);

-- Stock transfer lines per transfer.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_transfer_items_transfer_id ON public.stock_transfer_items (transfer_id);

-- Date-range finance reports.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_expenses_created_at ON public.expenses (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_other_income_created_at ON public.other_income (created_at);


-- ── STEP 2 (read-only): check nothing was left half-built ───────────────────
-- If a CONCURRENTLY build is interrupted it leaves an INVALID index behind.
-- This should return no rows. If it lists one, run: DROP INDEX CONCURRENTLY <name>;
-- (that only removes the broken index, never data) and then re-run its CREATE line.
SELECT c.relname AS invalid_index
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT i.indisvalid;
