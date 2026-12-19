-- ================================================================
-- Supplier returns reduce what we owe the supplier.
--
-- Supplier outstanding = purchases - payments - credit from completed returns.
--
--   credit_lkr  = the amount a completed return took off the supplier balance
--                 (a debit note). Set once, by the database, when the return is
--                 completed, in the same statement that moves the stock.
--                   Return only ........... credit = return value
--                   Exchange, credit note . credit = return value - replacement value
--                   Exchange, we owe extra  credit = the same figure, negative
--                                           (it adds to what we owe)
--                   Exchange, cash refund / even -> 0 (no balance effect)
--   created_by / completed_by = who raised and who completed the return.
--
-- Existing completed returns (SR0001..SR0003) keep credit_lkr = 0 until
-- fix_existing_supplier_returns.sql is run, so nothing is deducted twice if the
-- balance was already corrected by hand.
-- Idempotent.
-- ================================================================

ALTER TABLE public.supplier_returns ADD COLUMN IF NOT EXISTS credit_lkr    NUMERIC(16,2) NOT NULL DEFAULT 0;
ALTER TABLE public.supplier_returns ADD COLUMN IF NOT EXISTS created_by   TEXT;
ALTER TABLE public.supplier_returns ADD COLUMN IF NOT EXISTS completed_by  TEXT;

CREATE OR REPLACE FUNCTION public.handle_supplier_return_complete()
RETURNS TRIGGER AS $$
DECLARE
  v_loc UUID;
BEGIN
  IF OLD.status <> 'completed' AND NEW.status = 'completed' THEN
    -- Stock leaves from / returns to the purchase's location, else the main warehouse
    SELECT p.location_id INTO v_loc FROM public.purchases p WHERE p.id = NEW.purchase_id;
    IF v_loc IS NULL THEN
      SELECT id INTO v_loc FROM public.locations
      WHERE type = 'warehouse' ORDER BY created_at LIMIT 1;
    END IF;

    -- Returned items leave stock
    INSERT INTO public.stock_adjustments (product_id, adjustment_pieces, reason, adjusted_by, location_id)
    SELECT sri.product_id, -(sri.quantity), 'Supplier Return: ' || NEW.reference, 'System', v_loc
    FROM public.supplier_return_items sri
    WHERE sri.return_id = NEW.id AND sri.item_type = 'return';

    -- Replacement items enter stock
    INSERT INTO public.stock_batches (product_id, cartons, loose_pieces, cost_per_piece, notes, location_id)
    SELECT sri.product_id, 0, sri.quantity, sri.unit_value_lkr,
           'Supplier Exchange Replacement: ' || NEW.reference, v_loc
    FROM public.supplier_return_items sri
    WHERE sri.return_id = NEW.id AND sri.item_type = 'replacement';

    -- Debit note on the supplier balance
    IF NEW.return_type = 'exchange' THEN
      IF NEW.settlement_type IN ('credit_note', 'payable') THEN
        NEW.credit_lkr := COALESCE(NEW.return_value_lkr, 0) - COALESCE(NEW.replacement_value_lkr, 0);
      ELSE
        NEW.credit_lkr := 0;
      END IF;
    ELSE
      NEW.credit_lkr := COALESCE(NEW.return_value_lkr, 0);
    END IF;

    NEW.completed_at = now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supplier_return_complete ON public.supplier_returns;
CREATE TRIGGER trg_supplier_return_complete
  BEFORE UPDATE ON public.supplier_returns
  FOR EACH ROW EXECUTE FUNCTION public.handle_supplier_return_complete();
