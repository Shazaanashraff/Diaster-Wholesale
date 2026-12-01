-- ============================================================================
-- Returns: several returns/exchanges per bill, who/when/where, and old-bill rule
--
--  1. sales_returns.root_invoice_id  – the ORIGINAL bill a return/exchange chain
--     started from. An exchange creates a new EXC- invoice; returning items from
--     that invoice again keeps pointing at the original bill, so the original
--     bill can show the full history.
--  2. sales_returns.location_id      – branch the return was taken at (the shop,
--     where returned stock is restored).
--  3. sales_returns.old_bill_override – true when the bill was older than the
--     normal 10-day window (only Admin / Accountant may do that). `returned_by`
--     (already stored) records the role, created_at the date + time.
--  4. Safety nets (the UI checks first; these catch races / other clients):
--       a. a line can never be returned more than was sold
--       b. a bill older than 10 days needs Admin/Accountant; older than 6 months
--          is refused for everyone
--
-- Idempotent: safe to run more than once.
-- ============================================================================

ALTER TABLE public.sales_returns
  ADD COLUMN IF NOT EXISTS root_invoice_id   UUID REFERENCES public.invoices(id)  ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS location_id       UUID REFERENCES public.locations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS old_bill_override BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_sales_returns_original_invoice ON public.sales_returns(original_invoice_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_root_invoice     ON public.sales_returns(root_invoice_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_items_invoice_item ON public.sales_return_items(invoice_item_id);

-- ── Backfill ────────────────────────────────────────────────────────────────
-- Every existing return starts its own chain at the bill it was taken on...
UPDATE public.sales_returns
SET root_invoice_id = original_invoice_id
WHERE root_invoice_id IS NULL;

-- ...then walk back through exchange bills ("Exchange for INV-123") so a return
-- taken on an EXC- bill points at the bill the chain began with.
DO $$
DECLARE
  n INT;
  passes INT := 0;
BEGIN
  LOOP
    UPDATE public.sales_returns sr
    SET root_invoice_id = parent.id
    FROM public.invoices cur
    JOIN public.invoices parent
      ON parent.invoice_no = btrim(substr(cur.notes, length('Exchange for ') + 1))
    WHERE sr.root_invoice_id = cur.id
      AND cur.invoice_no LIKE 'EXC-%'
      AND cur.notes LIKE 'Exchange for %'
      AND parent.id <> cur.id;
    GET DIAGNOSTICS n = ROW_COUNT;
    passes := passes + 1;
    EXIT WHEN n = 0 OR passes >= 10;
  END LOOP;
END $$;

-- ── Safety net (a): never return more than was sold on a line ───────────────
CREATE OR REPLACE FUNCTION public.guard_sales_return_item_qty()
RETURNS TRIGGER AS $$
DECLARE
  v_ppc       INT;
  v_sold      BIGINT;
  v_returned  BIGINT;
  v_this      BIGINT;
BEGIN
  IF NEW.invoice_item_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(NULLIF(p.pieces_per_carton, 0), 1),
         ii.cartons::BIGINT * COALESCE(NULLIF(p.pieces_per_carton, 0), 1) + ii.pieces
    INTO v_ppc, v_sold
  FROM public.invoice_items ii
  JOIN public.products p ON p.id = ii.product_id
  WHERE ii.id = NEW.invoice_item_id;

  IF v_sold IS NULL THEN
    RETURN NEW;
  END IF;

  -- Already returned on this line by earlier, non-cancelled returns.
  SELECT COALESCE(SUM(sri.return_cartons::BIGINT * v_ppc + sri.return_pieces), 0)
    INTO v_returned
  FROM public.sales_return_items sri
  JOIN public.sales_returns sr ON sr.id = sri.return_id
  WHERE sri.invoice_item_id = NEW.invoice_item_id
    AND sr.status <> 'Cancelled'
    AND sri.id IS DISTINCT FROM NEW.id;

  v_this := NEW.return_cartons::BIGINT * v_ppc + NEW.return_pieces;

  IF v_returned + v_this > v_sold THEN
    RAISE EXCEPTION 'Cannot return % unit(s) of this item: % sold, % already returned (% left).',
      v_this, v_sold, v_returned, GREATEST(v_sold - v_returned, 0)
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_sales_return_item_qty ON public.sales_return_items;
CREATE TRIGGER trg_guard_sales_return_item_qty
  BEFORE INSERT ON public.sales_return_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_sales_return_item_qty();

-- ── Safety net (b): bill-age rule ───────────────────────────────────────────
-- The app is the primary gate (10 days; Admin/Accountant 6 months). This trigger
-- repeats it with one day of slack so timezone/start-of-day differences between
-- the app and the database can never wrongly refuse a legitimate return.
CREATE OR REPLACE FUNCTION public.guard_sales_return_window()
RETURNS TRIGGER AS $$
DECLARE
  v_created TIMESTAMPTZ;
  v_role    TEXT := lower(btrim(COALESCE(NEW.returned_by, '')));
BEGIN
  SELECT created_at INTO v_created FROM public.invoices WHERE id = NEW.original_invoice_id;
  IF v_created IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_created < now() - interval '6 months 1 day' THEN
    RAISE EXCEPTION 'Returns are only allowed on bills up to 6 months old.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_created < now() - interval '11 days' AND v_role NOT IN ('admin', 'accountant') THEN
    RAISE EXCEPTION 'Only an Admin or Accountant can return items on a bill older than 10 days.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_sales_return_window ON public.sales_returns;
CREATE TRIGGER trg_guard_sales_return_window
  BEFORE INSERT ON public.sales_returns
  FOR EACH ROW EXECUTE FUNCTION public.guard_sales_return_window();
