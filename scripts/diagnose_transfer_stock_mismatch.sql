-- Stock Transfers "0 in stock" check (read-only).
--
-- The Stock Transfers form used to read GLOBAL net stock (product_stock: every
-- location combined, minus all sales). The Stock page reads PER-LOCATION stock
-- (product_stock_by_location). Any product where those two disagree was affected.
-- The form now reads per-location stock, so these rows should now transfer fine.
--
-- Lists every active product that has stock in a location but whose global net
-- figure is zero or lower (these were wrongly blocked as "Exceeds available stock (0)").

WITH global AS (
  SELECT
    product_id,
    (cartons_in - cartons_sold + carton_adj) * COALESCE(NULLIF(pieces_per_carton, 0), 1)
      + (pieces_in - pieces_sold + piece_adj) AS global_units
  FROM public.product_stock
)
SELECT
  l.item_code,
  l.name,
  l.location_name,
  l.location_type,
  l.total_units  AS stock_page_units,
  g.global_units AS old_transfer_form_units
FROM public.product_stock_by_location l
JOIN global g ON g.product_id = l.product_id
WHERE l.total_units > 0
  AND g.global_units <> l.total_units
ORDER BY (g.global_units <= 0) DESC, l.name, l.location_name;
