-- ============================================================================
-- Fix supplier returns that never reduced the supplier outstanding
-- (SR0001, SR0002 Najeem Boss 285,000, SR0003 Osaka National 21,390 ...).
--
-- REQUIRES migration 20261209000000_supplier_return_credit.sql to be applied first
-- (adds supplier_returns.credit_lkr / created_by / completed_by and posts the credit
-- automatically for every NEW return).
--
-- HOW TO USE  (Supabase SQL editor, in this order. STEPS 1-3 only read data.)
--   STEP 1  Returns and each supplier's balance today.
--   STEP 2  Look for hand adjustments: payments, income, audit entries or purchase
--           edits that may already have compensated for a return. If a return was
--           already adjusted by hand, put its reference in v_skip in STEP 4.
--   STEP 3  Returns with no PO link. Put "SR0003" => "PO00xx" in v_po_links in STEP 4.
--   STEP 4  APPLY. For every completed return that has no credit yet it records the
--           credit on the return (credit_lkr), once. The supplier outstanding is
--           purchases - payments - credits, so it drops by exactly that amount.
--           Re-running does nothing for a return that already has its credit.
--
-- Credit rule (same as the database trigger for new returns):
--   plain return ............ credit = return value
--   exchange, credit note ... credit = return value - replacement value
--   exchange, we owe extra .. same figure, negative (adds to what we owe)
--   exchange, refund / even . 0
-- ============================================================================

-- ── STEP 1: RETURNS + BALANCES (read-only) ──────────────────────────────────
WITH bal AS (
  SELECT s.id AS supplier_id, s.name,
         COALESCE((SELECT SUM(CASE WHEN p.exchange_rate > 0 AND p.total_lkr > 0 THEN p.total_lkr / p.exchange_rate
                                   WHEN p.total_lkr > 0 THEN p.total_lkr
                                   ELSE p.total_rmb END)
                     FROM purchases p
                    WHERE p.supplier_id = s.id AND p.status NOT IN ('draft','cancelled')), 0) AS purchased,
         COALESCE((SELECT SUM(sp.amount) FROM supplier_payments sp WHERE sp.supplier_id = s.id), 0) AS paid,
         COALESCE((SELECT SUM(r.credit_lkr) FROM supplier_returns r
                    WHERE r.supplier_id = s.id AND r.status = 'completed'), 0) AS credited
  FROM suppliers s
)
SELECT r.reference, b.name AS supplier, po.reference AS po, r.return_type, r.status,
       r.created_at::date AS return_date, r.return_value_lkr, r.replacement_value_lkr,
       r.difference_lkr, r.settlement_type, r.credit_lkr AS credit_posted,
       b.purchased, b.paid, b.credited AS all_credits_posted,
       GREATEST(0, b.purchased - b.paid - b.credited) AS outstanding_now
FROM supplier_returns r
JOIN bal b ON b.supplier_id = r.supplier_id
LEFT JOIN purchases po ON po.id = r.purchase_id
ORDER BY r.reference;

-- ── STEP 2: HAND ADJUSTMENTS (read-only) ────────────────────────────────────
-- 2a. Payments that look like a return was netted off (note mentions a return /
--     credit / adjustment / the SR number, a negative amount, or the exact value).
SELECT r.reference AS return_ref, s.name AS supplier, sp.paid_at::date AS paid_on,
       sp.amount, sp.method, sp.notes, sp.purchase_id
FROM supplier_returns r
JOIN suppliers s ON s.id = r.supplier_id
JOIN supplier_payments sp ON sp.supplier_id = r.supplier_id
WHERE r.status = 'completed'
  AND ( sp.amount < 0
        OR sp.notes ILIKE '%return%' OR sp.notes ILIKE '%credit%' OR sp.notes ILIKE '%adjust%'
        OR sp.notes ILIKE '%' || r.reference || '%'
        OR abs(sp.amount - r.return_value_lkr) < 0.01 )
ORDER BY s.name, sp.paid_at;

-- 2b. Supplier refunds / credit notes booked as other income.
SELECT r.reference AS return_ref, s.name AS supplier, oi.created_at::date AS booked_on,
       oi.source_type, oi.amount, oi.method, oi.notes
FROM supplier_returns r
JOIN suppliers s ON s.id = r.supplier_id
JOIN other_income oi ON oi.supplier_id = r.supplier_id
WHERE r.status = 'completed'
ORDER BY s.name, oi.created_at;

-- 2c. Purchase orders of these suppliers edited after a return was made (a PO total
--     reduced by hand would also hide the return). Compare with the PO you expect.
SELECT DISTINCT r.reference AS return_ref, s.name AS supplier, po.reference AS po,
       po.status, po.total_lkr, po.total_rmb, po.exchange_rate,
       po.created_at::date AS po_created, po.updated_at::date AS po_updated
FROM supplier_returns r
JOIN suppliers s ON s.id = r.supplier_id
JOIN purchases po ON po.supplier_id = r.supplier_id
WHERE r.status = 'completed' AND po.updated_at > r.created_at
ORDER BY s.name, po.reference;

-- 2d. Audit entries mentioning these returns or suppliers (what the app recorded).
SELECT a.created_at, a.table_name, a.action, a.user_label, a.notes
FROM audit_log a
WHERE a.record_id IN (SELECT id::text FROM supplier_returns)
   OR a.record_id IN (SELECT DISTINCT supplier_id::text FROM supplier_returns)
   OR a.notes ILIKE '%SR000%'
ORDER BY a.created_at;

-- ── STEP 3: RETURNS WITHOUT A PO LINK (read-only) ───────────────────────────
-- Candidate POs are the supplier's received/completed purchases.
SELECT r.reference AS return_ref, s.name AS supplier, r.return_value_lkr, r.created_at::date AS return_date,
       (SELECT string_agg(po.reference || ' (' || po.created_at::date || ')', ', ' ORDER BY po.created_at)
          FROM purchases po
         WHERE po.supplier_id = r.supplier_id AND po.status IN ('received','completed')) AS candidate_pos,
       (SELECT string_agg(DISTINCT po.reference, ', ')
          FROM purchases po
          JOIN purchase_receive pr ON pr.purchase_id = po.id
          JOIN supplier_return_items sri ON sri.return_id = r.id AND sri.product_id = pr.product_id
         WHERE po.supplier_id = r.supplier_id AND sri.item_type = 'return') AS pos_containing_returned_products
FROM supplier_returns r
JOIN suppliers s ON s.id = r.supplier_id
WHERE r.purchase_id IS NULL
ORDER BY r.reference;

-- ── STEP 4: APPLY (changes data: review STEPS 1-3 first) ────────────────────
DO $$
DECLARE
  -- Returns already adjusted by hand: leave them out, e.g. ARRAY['SR0002']
  v_skip     TEXT[] := ARRAY[]::TEXT[];
  -- Link returns that have no PO yet, e.g. '{"SR0003": "PO0021", "SR0002": "PO0017"}'
  v_po_links JSONB  := '{}'::jsonb;

  rec      RECORD;
  v_po     UUID;
  v_credit NUMERIC(16,2);
  v_linked INT := 0;
  v_done   INT := 0;
BEGIN
  -- Link to POs (only returns that have none; the PO must belong to the same supplier)
  FOR rec IN
    SELECT r.id, r.reference, r.supplier_id, v_po_links ->> r.reference AS po_ref
    FROM supplier_returns r
    WHERE r.purchase_id IS NULL AND (v_po_links ->> r.reference) IS NOT NULL
  LOOP
    SELECT id INTO v_po FROM purchases WHERE reference = rec.po_ref AND supplier_id = rec.supplier_id;
    IF v_po IS NULL THEN
      RAISE EXCEPTION 'PO % not found for the supplier of %', rec.po_ref, rec.reference;
    END IF;
    UPDATE supplier_returns SET purchase_id = v_po WHERE id = rec.id;
    v_linked := v_linked + 1;
  END LOOP;

  -- Post the credit on completed returns that never got one
  FOR rec IN
    SELECT r.id, r.reference, r.return_type, r.settlement_type, r.return_value_lkr, r.replacement_value_lkr
    FROM supplier_returns r
    WHERE r.status = 'completed'
      AND COALESCE(r.credit_lkr, 0) = 0
      AND NOT (r.reference = ANY (v_skip))
    ORDER BY r.created_at
  LOOP
    IF rec.return_type = 'exchange' THEN
      IF rec.settlement_type IN ('credit_note', 'payable') THEN
        v_credit := COALESCE(rec.return_value_lkr, 0) - COALESCE(rec.replacement_value_lkr, 0);
      ELSE
        v_credit := 0;
      END IF;
    ELSE
      v_credit := COALESCE(rec.return_value_lkr, 0);
    END IF;

    IF v_credit <> 0 THEN
      UPDATE supplier_returns SET credit_lkr = v_credit WHERE id = rec.id;
      INSERT INTO audit_log (table_name, record_id, action, new_values, user_label, notes)
      VALUES ('supplier_returns', rec.id::text, 'UPDATE', jsonb_build_object('credit_lkr', v_credit), 'System',
              'Back-posted supplier return credit ' || rec.reference || ' (' || v_credit || ')');
      v_done := v_done + 1;
    END IF;
  END LOOP;

  RAISE NOTICE 'Linked % return(s) to a PO; credit posted on % return(s).', v_linked, v_done;
END $$;

-- ── AFTER: re-run STEP 1 and check each supplier's outstanding_now ──────────
