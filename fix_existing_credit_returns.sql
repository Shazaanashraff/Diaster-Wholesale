-- ============================================================================
-- Fix returns on credit bills that never took their value off the bill / the
-- customer's outstanding (change request 3, Eyaas 7 Dec 2026).
--
-- HOW TO USE  (run in the Supabase SQL editor, in this order)
--   STEP 1  Run the PREVIEW query. Nothing is changed. It lists every completed
--           plain return that has no credit applied, how much of it falls on the
--           unpaid part of the bill, and the customer's current outstanding.
--   STEP 2  Run the MANUAL ADJUSTMENTS query for the same customers. If a manual
--           "Balance Adjustment" already covers a return (for example the
--           55,000 on 11/3/2026 for UTC 1ST CROS STREET SHOP), put that
--           return number in the skip list at the top of STEP 3 so it is not
--           deducted twice.
--   STEP 3  Run the APPLY block. For each remaining return it records the credit
--           on the return (credit_adjustment) and lowers the customer's
--           outstanding by the same amount, once. Cancelled returns are never
--           touched. Re-running it does nothing (a return with credit applied is
--           no longer a candidate).
--
-- Value of a return = sum of its saved lines (returned qty x the bill's rate).
-- Only the unpaid part of the bill is credited; anything already paid would be a
-- cash refund, which these rows do not have, so they are left for a human.
-- ============================================================================

-- ── STEP 1: PREVIEW (read-only) ─────────────────────────────────────────────
WITH ret AS (
  SELECT sr.id, sr.return_number, sr.created_at, sr.original_invoice_id,
         i.invoice_no, i.total AS bill_total, i.customer_id, c.name AS customer,
         c.outstanding_balance,
         (SELECT COALESCE(SUM(abs(sri.total)), 0) FROM sales_return_items sri WHERE sri.return_id = sr.id) AS value
  FROM sales_returns sr
  JOIN invoices i ON i.id = sr.original_invoice_id
  LEFT JOIN customers c ON c.id = i.customer_id
  WHERE sr.return_type = 'Return'
    AND sr.status = 'Completed'
    AND sr.resolution_type IS NULL
    AND COALESCE(sr.credit_adjustment, 0) = 0
    AND COALESCE(sr.refund_amount, 0) = 0
    AND i.customer_id IS NOT NULL
    AND i.payment_status <> 'cancelled'
), calc AS (
  SELECT r.*,
         COALESCE((SELECT SUM(p.amount) FROM payments p
                    WHERE p.invoice_id = r.original_invoice_id AND p.amount > 0
                      AND (p.cheque_status IS NULL OR p.cheque_status = 'completed')), 0) AS paid,
         COALESCE((SELECT SUM(-x.credit_adjustment) FROM sales_returns x
                    WHERE x.original_invoice_id = r.original_invoice_id
                      AND x.status <> 'Cancelled' AND x.return_type = 'Return'
                      AND x.credit_adjustment < 0), 0) AS already_credited,
         COALESCE(SUM(r.value) OVER (PARTITION BY r.original_invoice_id ORDER BY r.created_at
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS earlier_candidates
  FROM ret r
)
SELECT return_number, invoice_no, customer, created_at::date AS return_date,
       bill_total, paid, value AS return_value,
       GREATEST(0, LEAST(value, bill_total - paid - already_credited - earlier_candidates)) AS credit_to_apply,
       outstanding_balance AS customer_outstanding_now
FROM calc
WHERE GREATEST(0, LEAST(value, bill_total - paid - already_credited - earlier_candidates)) > 0
ORDER BY customer, created_at;

-- ── STEP 2: MANUAL ADJUSTMENTS for the same customers (read-only) ───────────
SELECT c.name AS customer, p.paid_at::date AS adjusted_on, p.amount AS credit_given_by_hand,
       p.reason, p.adjusted_by
FROM payments p
JOIN customers c ON c.id = p.customer_id
WHERE p.payment_type = 'manual_adjustment'
  AND p.customer_id IN (
    SELECT i.customer_id FROM sales_returns sr JOIN invoices i ON i.id = sr.original_invoice_id
    WHERE sr.return_type = 'Return' AND sr.status = 'Completed' AND sr.resolution_type IS NULL
      AND COALESCE(sr.credit_adjustment, 0) = 0 AND COALESCE(sr.refund_amount, 0) = 0
  )
ORDER BY c.name, p.paid_at;

-- ── STEP 3: APPLY (changes data: review STEP 1 and STEP 2 first) ────────────
DO $$
DECLARE
  -- Return numbers already adjusted by hand: leave them out, e.g. ARRAY['RET-MXA3COJZ']
  v_skip TEXT[] := ARRAY[]::TEXT[];
  rec RECORD;
  v_done INT := 0;
BEGIN
  FOR rec IN
    WITH ret AS (
      SELECT sr.id, sr.return_number, sr.created_at, sr.original_invoice_id,
             i.total AS bill_total, i.customer_id,
             (SELECT COALESCE(SUM(abs(sri.total)), 0) FROM sales_return_items sri WHERE sri.return_id = sr.id) AS value
      FROM sales_returns sr
      JOIN invoices i ON i.id = sr.original_invoice_id
      WHERE sr.return_type = 'Return' AND sr.status = 'Completed' AND sr.resolution_type IS NULL
        AND COALESCE(sr.credit_adjustment, 0) = 0 AND COALESCE(sr.refund_amount, 0) = 0
        AND i.customer_id IS NOT NULL AND i.payment_status <> 'cancelled'
        AND NOT (sr.return_number = ANY (v_skip))
    ), calc AS (
      SELECT r.*,
             COALESCE((SELECT SUM(p.amount) FROM payments p
                        WHERE p.invoice_id = r.original_invoice_id AND p.amount > 0
                          AND (p.cheque_status IS NULL OR p.cheque_status = 'completed')), 0) AS paid,
             COALESCE((SELECT SUM(-x.credit_adjustment) FROM sales_returns x
                        WHERE x.original_invoice_id = r.original_invoice_id
                          AND x.status <> 'Cancelled' AND x.return_type = 'Return'
                          AND x.credit_adjustment < 0), 0) AS already_credited,
             COALESCE(SUM(r.value) OVER (PARTITION BY r.original_invoice_id ORDER BY r.created_at
                        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS earlier_candidates
      FROM ret r
    )
    SELECT id, customer_id,
           GREATEST(0, LEAST(value, bill_total - paid - already_credited - earlier_candidates)) AS credit
    FROM calc
    WHERE GREATEST(0, LEAST(value, bill_total - paid - already_credited - earlier_candidates)) > 0
    ORDER BY created_at
  LOOP
    UPDATE sales_returns SET credit_adjustment = -rec.credit, updated_at = now() WHERE id = rec.id;
    PERFORM adjust_customer_outstanding(rec.customer_id, -rec.credit);
    v_done := v_done + 1;
  END LOOP;
  RAISE NOTICE 'Credit applied to % return(s).', v_done;
END $$;
