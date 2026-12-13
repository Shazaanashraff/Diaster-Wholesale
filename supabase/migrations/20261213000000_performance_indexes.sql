-- Performance indexes (Disk IO Budget warnings on the live project).
-- Adds indexes only: no data changes, no drops, no table or column changes.
--
-- On the LIVE database, run add_performance_indexes.sql in the SQL Editor instead
-- (one statement at a time; it explains why and has a check query at the end).
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction, so if a migration
-- tool wraps this file in one, run the statements individually.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoice_items_invoice_id ON public.invoice_items (invoice_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoice_items_product_id ON public.invoice_items (product_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_customer_id ON public.invoices (customer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_invoices_created_at ON public.invoices (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_invoice_id ON public.payments (invoice_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_customer_id ON public.payments (customer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_paid_at ON public.payments (paid_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_batches_product_location_received ON public.stock_batches (product_id, location_id, received_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_batches_location_id ON public.stock_batches (location_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_adjustments_product_location ON public.stock_adjustments (product_id, location_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_adjustments_location_id ON public.stock_adjustments (location_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_returns_created_at ON public.sales_returns (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_return_items_return_id ON public.sales_return_items (return_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_loyalty_transactions_customer_id ON public.loyalty_transactions (customer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stock_transfer_items_transfer_id ON public.stock_transfer_items (transfer_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_expenses_created_at ON public.expenses (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_other_income_created_at ON public.other_income (created_at);
