-- ============================================================================
-- Dashboard figures now use the SAME definitions as the Profit & Loss report
--
--  revenue = every non-cancelled invoice (cash, online AND credit, paid or not)
--            minus customer returns (sales_returns of type 'Return', not cancelled)
--  cogs    = cost_price x units on the same invoices (exchange credit lines, which
--            have a negative total, subtract) minus the cost of returned stock
--            that went back to the shelf (a return with reason 'Damaged' is
--            written off, so its cost is NOT reversed)
--  netProfit = revenue - cogs - expenses
--
-- Exchanges are already netted inside their EXC- invoice, so only plain 'Return'
-- rows are deducted here.
--
-- Idempotent: safe to run more than once.
-- ============================================================================

-- Revenue / COGS of returned goods (shared by both functions below).
CREATE OR REPLACE FUNCTION public.returns_value_and_cost(p_from TIMESTAMPTZ DEFAULT NULL, p_to TIMESTAMPTZ DEFAULT NULL)
RETURNS TABLE (revenue NUMERIC, cogs NUMERIC)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT
    COALESCE(SUM(abs(sri.total)), 0)::numeric AS revenue,
    COALESCE(SUM(
      CASE WHEN lower(btrim(sr.reason)) = 'damaged' THEN 0
           ELSE (sri.return_cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + sri.return_pieces)
                * COALESCE(p.cost_price, 0)
      END
    ), 0)::numeric AS cogs
  FROM public.sales_returns sr
  JOIN public.sales_return_items sri ON sri.return_id = sr.id
  LEFT JOIN public.products p ON p.id = sri.product_id
  WHERE sr.return_type = 'Return'
    AND sr.status <> 'Cancelled'
    AND (p_from IS NULL OR sr.created_at >= p_from)
    AND (p_to   IS NULL OR sr.created_at <= p_to);
$$;

CREATE OR REPLACE FUNCTION public.get_dashboard_metrics(
  p_low_stock_threshold INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_gross NUMERIC := 0;
  v_revenue NUMERIC := 0;
  v_expenses NUMERIC := 0;
  v_cogs NUMERIC := 0;
  v_ret_rev NUMERIC := 0;
  v_ret_cogs NUMERIC := 0;
  v_customers BIGINT := 0;
  v_low_stock BIGINT := 0;
BEGIN
  SELECT COALESCE(SUM(total), 0) INTO v_gross
  FROM public.invoices
  WHERE payment_status <> 'cancelled';

  SELECT r.revenue, r.cogs INTO v_ret_rev, v_ret_cogs
  FROM public.returns_value_and_cost() r;

  v_revenue := v_gross - v_ret_rev;

  SELECT COALESCE(SUM(amount), 0) INTO v_expenses
  FROM public.expenses;

  SELECT COUNT(*) INTO v_customers FROM public.customers;

  SELECT COALESCE(SUM(
    CASE WHEN ii.total < 0 THEN -1 ELSE 1 END
    * (ii.cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + ii.pieces)
    * COALESCE(p.cost_price, 0)
  ), 0) INTO v_cogs
  FROM public.invoice_items ii
  JOIN public.products p ON p.id = ii.product_id
  JOIN public.invoices inv ON inv.id = ii.invoice_id
  WHERE inv.payment_status <> 'cancelled';

  v_cogs := v_cogs - v_ret_cogs;

  SELECT COUNT(*) INTO v_low_stock
  FROM public.product_stock ps
  WHERE (
    (ps.cartons_in + ps.carton_adj - ps.cartons_sold) * ps.pieces_per_carton
    + (ps.pieces_in + ps.piece_adj - ps.pieces_sold)
  ) <= p_low_stock_threshold;

  RETURN jsonb_build_object(
    'revenue', v_revenue,
    'expenses', v_expenses,
    'customers', v_customers,
    'lowStockCount', v_low_stock,
    'cogs', v_cogs,
    'netProfit', v_revenue - v_cogs - v_expenses
  );
END;
$$;

-- Profit chart: monthly profit was revenue - expenses (no COGS). Now net profit.
CREATE OR REPLACE FUNCTION public.get_profit_expenses_timeline()
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH months AS (
    SELECT generate_series(
      date_trunc('month', now()) - interval '5 months',
      date_trunc('month', now()),
      interval '1 month'
    )::timestamptz AS month_start
  ),
  rev AS (
    SELECT date_trunc('month', created_at) AS m, SUM(total) AS revenue
    FROM public.invoices
    WHERE payment_status <> 'cancelled'
      AND created_at >= (SELECT MIN(month_start) FROM months)
    GROUP BY 1
  ),
  cost AS (
    SELECT date_trunc('month', inv.created_at) AS m,
           SUM(
             CASE WHEN ii.total < 0 THEN -1 ELSE 1 END
             * (ii.cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + ii.pieces)
             * COALESCE(p.cost_price, 0)
           ) AS cogs
    FROM public.invoice_items ii
    JOIN public.products p ON p.id = ii.product_id
    JOIN public.invoices inv ON inv.id = ii.invoice_id
    WHERE inv.payment_status <> 'cancelled'
      AND inv.created_at >= (SELECT MIN(month_start) FROM months)
    GROUP BY 1
  ),
  ret AS (
    SELECT date_trunc('month', sr.created_at) AS m,
           SUM(abs(sri.total)) AS revenue,
           SUM(
             CASE WHEN lower(btrim(sr.reason)) = 'damaged' THEN 0
                  ELSE (sri.return_cartons * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + sri.return_pieces)
                       * COALESCE(p.cost_price, 0)
             END
           ) AS cogs
    FROM public.sales_returns sr
    JOIN public.sales_return_items sri ON sri.return_id = sr.id
    LEFT JOIN public.products p ON p.id = sri.product_id
    WHERE sr.return_type = 'Return'
      AND sr.status <> 'Cancelled'
      AND sr.created_at >= (SELECT MIN(month_start) FROM months)
    GROUP BY 1
  ),
  exp AS (
    SELECT date_trunc('month', created_at) AS m, SUM(amount) AS expenses
    FROM public.expenses
    WHERE created_at >= (SELECT MIN(month_start) FROM months)
    GROUP BY 1
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'month', to_char(mo.month_start, 'Mon'),
        'revenue', COALESCE(r.revenue, 0) - COALESCE(rt.revenue, 0),
        'expenses', COALESCE(e.expenses, 0),
        'profit', (COALESCE(r.revenue, 0) - COALESCE(rt.revenue, 0))
                  - (COALESCE(c.cogs, 0) - COALESCE(rt.cogs, 0))
                  - COALESCE(e.expenses, 0)
      )
      ORDER BY mo.month_start
    ),
    '[]'::jsonb
  )
  FROM months mo
  LEFT JOIN rev r  ON r.m  = mo.month_start
  LEFT JOIN cost c ON c.m  = mo.month_start
  LEFT JOIN ret rt ON rt.m = mo.month_start
  LEFT JOIN exp e  ON e.m  = mo.month_start;
$$;

GRANT EXECUTE ON FUNCTION public.returns_value_and_cost(TIMESTAMPTZ, TIMESTAMPTZ) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_dashboard_metrics(INT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_profit_expenses_timeline() TO anon, authenticated;
