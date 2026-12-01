import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import type { CartItem } from '../pages/POSPage';

/** An item the customer handed back on an exchange invoice (all values positive; printed as minus). */
export interface ReturnedReceiptItem {
  product: CartItem['product'];
  quantityCartons: number;
  quantityPieces: number;
  unitPrice: number;
  /** Credit value of the line (positive number). */
  amount: number;
}

export interface SaleReceiptData {
  invoiceNo: string;
  cartSnapshot: CartItem[];
  customerName: string;
  salespersonName: string;
  paymentSplits: { method: string; amount: number }[];
  subtotal: number;
  discount: number;
  redeemedPoints: number;
  total: number;
  isWholesale: boolean;
  earnedPoints: number;
  timestamp: Date;
  /** Exchange invoices: the invoice this one is an exchange for (e.g. INV-903565). */
  exchangeFor?: string | null;
  /** Exchange invoices: items returned by the customer. */
  returnedItems?: ReturnedReceiptItem[];
}

interface RawInvoiceLine {
  cartons: number;
  pieces: number;
  unit_price: number;
  total?: number | null;
  batch_id?: string | null;
  products: CartItem['product'] | null;
}

/**
 * Splits a saved invoice's lines into sold items (cart snapshot) and, for exchange invoices,
 * the returned items (stored as negative-price credit lines). Per-unit line discount is the
 * RECORDED one (gross - total), so the receipt agrees with the invoice view.
 */
export function splitInvoiceLinesForReceipt(lines: RawInvoiceLine[]): {
  cartSnapshot: CartItem[];
  returnedItems: ReturnedReceiptItem[];
} {
  const cartSnapshot: CartItem[] = [];
  const returnedItems: ReturnedReceiptItem[] = [];
  for (const line of lines) {
    if (!line.products) continue;
    const ppc = line.products.pieces_per_carton || 1;
    const qty = line.cartons * ppc + line.pieces;
    if (Number(line.unit_price) < 0) {
      returnedItems.push({
        product: line.products,
        quantityCartons: line.cartons,
        quantityPieces: line.pieces,
        unitPrice: Math.abs(Number(line.unit_price)),
        amount: Math.abs(Number(line.total ?? Number(line.unit_price) * qty)),
      });
      continue;
    }
    const gross = Number(line.unit_price) * qty;
    const recordedDiscount = line.total != null && qty > 0 ? Math.max(0, gross - Number(line.total)) : 0;
    cartSnapshot.push({
      product: line.products,
      quantityCartons: line.cartons,
      quantityPieces: line.pieces,
      unitPrice: Number(line.unit_price),
      batchId: line.batch_id ?? undefined,
      lineDiscount: qty > 0 ? recordedDiscount / qty : 0,
    });
  }
  return { cartSnapshot, returnedItems };
}

/** 'Exchange for INV-123' -> 'INV-123' (null if the note is not an exchange note). */
export function exchangeForFromNotes(notes?: string | null): string | null {
  const m = /^Exchange for\s+(.+)$/i.exec((notes || '').trim());
  return m ? m[1].trim() : null;
}

interface POSSaleReceiptProps {
  data: SaleReceiptData;
  onClose?: () => void;
}

const fmt = (n: number) =>
  Number(n).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Styling of the print copy (80mm roll). Emitted twice from this one function — inside
 * `@media print`, and under `.rcp-measuring` for the off-screen height measurement — so
 * the measured height always matches what actually prints.
 */
const printCopyCss = (root: string) => `
  ${root} {
    width: 80mm !important;
    margin: 0 auto !important;
    padding: 0 1mm !important;
    font-size: 13px !important;
    line-height: 1.42 !important;
  }
  ${root}, ${root} * {
    /* Force every line bold + pure black so thermal output is dark and legible */
    font-weight: 700 !important;
    color: #000 !important;
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
  ${root} img {
    display: block !important;
    margin: 0 auto 4px !important;
    width: 48mm !important;
    height: auto !important;
    filter: grayscale(100%) contrast(1.6) brightness(0.5) !important;
  }
`;

export const POSSaleReceipt: React.FC<POSSaleReceiptProps> = ({ data, onClose }) => {
  const printRef = useRef<HTMLDivElement>(null);

  // Logo lives in /public; BASE_URL keeps it resolvable in dev and the
  // Electron file:// build (vite base is './').
  const logoSrc = `${import.meta.env.BASE_URL}diastar-logo.png`;

  const {
    invoiceNo, cartSnapshot, customerName, salespersonName,
    paymentSplits, subtotal, discount, redeemedPoints, total,
    isWholesale, earnedPoints, timestamp, exchangeFor, returnedItems = [],
  } = data;

  const isExchange = !!exchangeFor || returnedItems.length > 0;
  const newItemsTotal = cartSnapshot.reduce((sum, item) => {
    const ppc = item.product.pieces_per_carton || 1;
    const qty = item.quantityCartons * ppc + item.quantityPieces;
    const basePrice = Number(isWholesale ? item.product.wholesale_price : item.product.retail_price);
    const rate = Number(item.unitPrice ?? basePrice);
    return sum + Math.max(0, rate - (item.lineDiscount ?? 0)) * qty;
  }, 0);
  const returnedItemsTotal = returnedItems.reduce((sum, r) => sum + r.amount, 0);
  // Net of the exchange = new items minus returned items, less any bill discount.
  const exchangeNet = newItemsTotal - returnedItemsTotal - (discount > 0 ? discount : 0);

  const totalPaid = paymentSplits.reduce((s, p) => s + p.amount, 0);
  const balanceDue = Math.max(0, total - totalPaid);

  const totalQty = cartSnapshot.reduce((s, item) => {
    const ppc = item.product.pieces_per_carton || 1;
    return s + item.quantityCartons * ppc + item.quantityPieces;
  }, 0);

  const dateStr = timestamp.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' });
  const timeStr = timestamp.toLocaleTimeString('en-LK', { hour12: false });

  const primaryMethod = paymentSplits[0]?.method?.toUpperCase().replace('_', ' ') ?? 'CASH';
  const invType = paymentSplits.length > 1 ? 'SPLIT' : primaryMethod;

  const handlePrint = () => {
    // The roll has no fixed length, so the page height has to follow the bill.
    // `@page { size: 80mm auto }` is not reliably honoured by Chromium for
    // continuous rolls, so we set an explicit height — measured from the PRINT
    // copy itself (13px bold, 80mm wide), NOT the on-screen preview, which uses
    // a smaller font and wraps differently. Measuring the preview under-counted
    // long bills: content overflowed the page, the top (logo) was cut off and the
    // bill split into several pages / cuts.
    const printEl = document.getElementById('pos-receipt-printable');
    let heightMm = 0;
    if (printEl) {
      // Lay the print copy out off-screen with the exact print styling, measure, restore.
      printEl.classList.add('rcp-measuring');
      const heightPx = printEl.getBoundingClientRect().height;
      printEl.classList.remove('rcp-measuring');
      heightMm = Math.ceil((heightPx * 25.4) / 96) + 8; // small safety margin only
    }
    const pageSizeStyle = document.getElementById('pos-receipt-page-size');
    if (pageSizeStyle && heightMm > 8) {
      pageSizeStyle.textContent = `@media print { @page { size: 80mm ${heightMm}mm; margin: 0; } }`;
    }
    window.print();
  };

  // ─── Thermal layout (272px ≈ 72mm printable area of an 80mm printer) ───────
  const s: React.CSSProperties = {
    fontFamily: "'Courier New', Courier, monospace",
    background: 'white',
    color: '#000',
    width: 302,
    padding: '8px 5px',
    margin: '0 auto',
    fontSize: 12,
    lineHeight: '1.42',
    fontWeight: 700,
  };

  const divider = (dashed = false) => (
    <div style={{ borderTop: `1px ${dashed ? 'dashed' : 'solid'} black`, margin: '5px 0' }} />
  );

  const line = (left: string, right?: string, bold = false) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: bold ? 900 : 700, fontSize: 12 }}>
      <span>{left}</span>
      {right !== undefined && <span style={{ textAlign: 'right' }}>{right}</span>}
    </div>
  );

  // Shared receipt markup: rendered once for the on-screen preview (inside
  // the success modal's scrollable 80vh box) and once more, unmodified,
  // in a portal appended directly to <body> for printing. The portal copy
  // stays in normal document flow with no ancestor overflow/position
  // constraints in its way, so the printed page can size itself to the
  // full receipt height (position: fixed/absolute here previously fought
  // the modal's own layout and either clipped or mispositioned long bills).
  const receiptBody = (
    <>
      {/* Header */}
        <div style={{ textAlign: 'center', marginBottom: 6 }}>
          <img src={logoSrc} alt="Diastar" style={{ width: '48mm', height: 'auto', display: 'block', margin: '0 auto 4px', filter: 'grayscale(100%) contrast(1.6) brightness(0.5)' }} />
          <div style={{ fontSize: 12 }}>No. 240, Dam Street, Colombo-12</div>
          <div style={{ fontSize: 12 }}>Tel: 0112324066  Mob: 0777495894</div>
        </div>

        {divider()}

        {/* Transaction meta */}
        <div style={{ fontSize: 12, marginBottom: 2 }}>
          {line('Customer', customerName || 'Walk-in')}
          {line(isWholesale ? 'Wholesale' : 'Retail')}
          {salespersonName && line('Sales Rep', salespersonName)}
          {line('Invoice No', invoiceNo)}
          {exchangeFor && line('Exchange for', exchangeFor)}
          {line('Date', `${dateStr}  ${timeStr}`)}
          {line('Inv Type', invType)}
        </div>

        {divider()}

        {/* Column header */}
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 9ch 3ch 9ch 9ch', gap: '0 5px', fontSize: 11, fontWeight: 900, borderBottom: '1px dashed black', paddingBottom: 3, marginBottom: 3 }}>
          <span style={{ overflow: 'hidden', whiteSpace: 'nowrap' }}>Item</span>
          <span style={{ textAlign: 'right' }}>Rate</span>
          <span style={{ textAlign: 'right' }}>Qty</span>
          <span style={{ textAlign: 'right' }}>Disc</span>
          <span style={{ textAlign: 'right' }}>Amt</span>
        </div>

        {/* Items */}
        {cartSnapshot.map((item, i) => {
          const ppc = item.product.pieces_per_carton || 1;
          const qty = item.quantityCartons * ppc + item.quantityPieces;
          const basePrice = Number(isWholesale ? item.product.wholesale_price : item.product.retail_price);
          const rate = Number(item.unitPrice ?? basePrice);
          const perUnitDisc = item.lineDiscount ?? 0;
          // Only the RECORDED line discount is shown. The gap to list price used to be added here,
          // which printed a "discount" the invoice view (and the amount column) never applied.
          const lineDisc = perUnitDisc * qty;
          const amt = Math.max(0, rate - perUnitDisc) * qty;
          return (
            <div key={item.product.id} style={{ marginBottom: 5, fontSize: 12 }}>
              <div style={{ fontWeight: 900, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                {i + 1}. {item.product.name.toUpperCase()}
              </div>
              {item.product.item_code && (
                <div style={{ fontSize: 10, color: '#000', marginBottom: 1 }}>{item.product.item_code}</div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 9ch 3ch 9ch 9ch', gap: '0 5px', fontSize: 11 }}>
                <span />
                <span style={{ textAlign: 'right' }}>{fmt(rate)}</span>
                <span style={{ textAlign: 'right' }}>{qty}</span>
                <span style={{ textAlign: 'right' }}>{lineDisc > 0 ? fmt(lineDisc) : '-'}</span>
                <span style={{ textAlign: 'right', fontWeight: 900 }}>{fmt(amt)}</span>
              </div>
            </div>
          );
        })}

        {/* Exchange: returned items, amounts as minus values */}
        {returnedItems.length > 0 && (
          <>
            {divider(true)}
            <div style={{ textAlign: 'center', fontWeight: 900, fontSize: 12, marginBottom: 3 }}>RETURNED ITEMS</div>
            {returnedItems.map((r, i) => {
              const ppc = r.product.pieces_per_carton || 1;
              const qty = r.quantityCartons * ppc + r.quantityPieces;
              return (
                <div key={`ret-${r.product.id}-${i}`} style={{ marginBottom: 5, fontSize: 12 }}>
                  <div style={{ fontWeight: 900, whiteSpace: 'normal', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                    {i + 1}. {r.product.name.toUpperCase()}
                  </div>
                  {r.product.item_code && (
                    <div style={{ fontSize: 10, color: '#000', marginBottom: 1 }}>{r.product.item_code}</div>
                  )}
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 9ch 3ch 9ch 9ch', gap: '0 5px', fontSize: 11 }}>
                    <span />
                    <span style={{ textAlign: 'right' }}>{fmt(r.unitPrice)}</span>
                    <span style={{ textAlign: 'right' }}>{qty}</span>
                    <span style={{ textAlign: 'right' }}>-</span>
                    <span style={{ textAlign: 'right', fontWeight: 900 }}>-{fmt(r.amount)}</span>
                  </div>
                </div>
              );
            })}
          </>
        )}

        {divider()}

        {/* Totals block */}
        <div style={{ fontSize: 12 }}>
          {isExchange ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>New Items</span>
                <span>{fmt(newItemsTotal)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Returned Items</span>
                <span>-{fmt(returnedItemsTotal)}</span>
              </div>
              {discount > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>Discount</span>
                  <span>-{fmt(discount)}</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900 }}>
                <span>Net Total</span>
                <span>{exchangeNet < 0 ? '-' : ''}{fmt(Math.abs(exchangeNet))}</span>
              </div>
            </>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>No. of Item  {cartSnapshot.length}</span>
                <span>Net Total  {fmt(subtotal)}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Total Qty  {totalQty}</span>
                <span />
              </div>
              {discount > 0 && (
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span />
                  <span>Discount  -{fmt(discount)}</span>
                </div>
              )}
            </>
          )}
          {redeemedPoints > 0 && (
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span />
              <span>Points Redeemed  -{fmt(redeemedPoints)}</span>
            </div>
          )}

          {/* Payment lines */}
          {paymentSplits.map((sp, idx) => (
            <div key={idx} style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span />
              <span>Payment {sp.method.charAt(0).toUpperCase() + sp.method.slice(1).replace('_', ' ')}  {fmt(sp.amount)}</span>
            </div>
          ))}

          {isExchange ? (
            exchangeNet < -0.005 ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900 }}>
                <span>Refund to customer</span>
                <span>{fmt(Math.abs(exchangeNet))}</span>
              </div>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span />
                <span>Balance to be paid  {fmt(Math.max(0, exchangeNet - totalPaid))}</span>
              </div>
            )
          ) : (
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span />
              <span>Balance to be paid  {fmt(balanceDue)}</span>
            </div>
          )}
        </div>

        {divider()}

        {/* Grand total */}
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900, fontSize: 17, margin: '5px 0' }}>
          <span>{isExchange ? 'NET TOTAL' : 'TOTAL'}</span>
          <span>LKR {isExchange && exchangeNet < 0 ? '-' : ''}{fmt(isExchange ? Math.abs(exchangeNet) : total)}</span>
        </div>

        {divider()}

        {/* Exchange policy */}
        <div style={{ textAlign: 'center', fontSize: 11, fontWeight: 900, margin: '4px 0', lineHeight: 1.5 }}>
          <div>EXCHANGE WITHIN 3 DAYS ONLY</div>
          <div>BILL MUST BE PRODUCED</div>
          <div>NO CASH REFUND</div>
        </div>

        {divider(true)}

        {/* Warranty note */}
        <div style={{ textAlign: 'center', fontSize: 11, fontWeight: 900, margin: '4px 0', lineHeight: 1.5 }}>
          <div>6 MONTHS WARRANTY APPLICABLE</div>
          <div>BILL MUST BE PRODUCED FOR</div>
          <div>WARRANTY CLAIM</div>
        </div>

        <div style={{ textAlign: 'center', fontWeight: 900, fontSize: 14, margin: '5px 0' }}>
          THANK YOU COME AGAIN
        </div>

        {divider()}

        {/* Print footer */}
        <div style={{ fontSize: 11, color: '#000' }}>
          <div>Printed on {dateStr} At {timeStr}</div>
          <div>User Id  POS</div>
          {earnedPoints > 0 && (
            <div style={{ marginTop: 2 }}>Loyalty pts earned: +{earnedPoints}</div>
          )}
        </div>
    </>
  );

  return (
    <>
      {/* Print-only styles */}
      <style>{`
        /* Off-screen layout used by handlePrint to measure the real printed height. */
        #pos-receipt-printable.rcp-measuring {
          display: block !important;
          position: absolute !important;
          left: -10000px !important;
          top: 0 !important;
          visibility: hidden !important;
        }
        ${printCopyCss('#pos-receipt-printable.rcp-measuring')}
        @media print {
          /* #pos-receipt-printable is a portal appended straight to <body>,
             so hiding everything else that's actually a direct body child
             (the app root) leaves only the receipt, in normal document
             flow, for the page to size itself around. */
          html, body { height: auto !important; overflow: visible !important; margin: 0 !important; padding: 0 !important; }
          body > *:not(#pos-receipt-printable) { display: none !important; }
          #pos-receipt-printable {
            display: block !important;
            /* one continuous bill: never split across pages (single cut) */
            break-inside: avoid !important;
            page-break-inside: avoid !important;
          }
          ${printCopyCss('#pos-receipt-printable')}
          @page {
            size: 80mm auto;
            margin: 0;
          }
        }
      `}</style>

      {/* Populated by handlePrint with an explicit height right before
          window.print() — overrides the "auto" fallback above, since auto
          isn't reliably respected and was truncating long bills. */}
      <style id="pos-receipt-page-size" />

      {/* Receipt preview on-screen */}
      <div ref={printRef} style={s}>
        {receiptBody}
      </div>

      {/* Print-only copy: portaled to <body>, hidden on screen, shown by
          the @media print rules above. Kept separate from the on-screen
          preview so print isolation doesn't have to fight the modal's own
          layout (see the comment on receiptBody). */}
      {createPortal(
        <div id="pos-receipt-printable" style={{ ...s, display: 'none' }}>
          {receiptBody}
        </div>,
        document.body
      )}

      {/* Screen-only controls */}
      <div className="no-print" style={{ display: 'flex', gap: 8, marginTop: 12, maxWidth: 302, margin: '12px auto 0' }}>
        <button
          onClick={handlePrint}
          style={{ flex: 1, padding: '10px', background: 'black', color: 'white', border: 'none', borderRadius: 10, fontWeight: 700, fontSize: 12, cursor: 'pointer' }}
        >
          Print Receipt
        </button>
        {onClose && (
          <button
            onClick={onClose}
            style={{ flex: 1, padding: '10px', background: '#eee', color: '#333', border: 'none', borderRadius: 10, fontWeight: 700, fontSize: 12, cursor: 'pointer' }}
          >
            Back to POS
          </button>
        )}
      </div>
    </>
  );
};
