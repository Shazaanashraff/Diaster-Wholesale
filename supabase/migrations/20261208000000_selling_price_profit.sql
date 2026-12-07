-- ============================================================================
-- Dashboard: "Profit from selling price" (change request 4, Eyaas 7 Dec 2026)
--
--   Profit from cost          = sold price - cost price        (already on the dashboard: Net Profit)
--   Profit from selling price = sold price - selling price     (this function)
--
-- The selling price is the product's wholesale price on a wholesale bill and its retail price on a
-- retail bill. Same definition of "a sale" as the other dashboard figures: every non-cancelled
-- invoice line (exchange credit lines, which have a negative total, subtract), minus plain
-- customer returns (a return counts for what it was sold for, measured the same way).
--
-- The app hides the dashboard tile when this function is missing, so it is safe to deploy the
-- app before running this. Idempotent.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_selling_price_profit()
RETURNS NUMERIC
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT
    COALESCE((
      SELECT SUM(
        ii.total
        - (CASE WHEN inv.mode = 'wholesale' THEN COALESCE(p.wholesale_price, 0) ELSE COALESCE(p.retail_price, 0) END)
          * (CASE WHEN ii.total < 0 THEN -1 ELSE 1 END)
          * (ii.cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + ii.pieces)
      )
      FROM public.invoice_items ii
      JOIN public.products p   ON p.id = ii.product_id
      JOIN public.invoices inv ON inv.id = ii.invoice_id
      WHERE inv.payment_status <> 'cancelled'
    ), 0)
    -
    COALESCE((
      SELECT SUM(
        abs(sri.total)
        - (CASE WHEN inv.mode = 'wholesale' THEN COALESCE(p.wholesale_price, 0) ELSE COALESCE(p.retail_price, 0) END)
          * (sri.return_cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + sri.return_pieces)
      )
      FROM public.sales_returns sr
      JOIN public.sales_return_items sri ON sri.return_id = sr.id
      JOIN public.products p   ON p.id = sri.product_id
      JOIN public.invoices inv ON inv.id = sr.original_invoice_id
      WHERE sr.return_type = 'Return' AND sr.status <> 'Cancelled'
    ), 0);
$$;

GRANT EXECUTE ON FUNCTION public.get_selling_price_profit() TO anon, authenticated;
