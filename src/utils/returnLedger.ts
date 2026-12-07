// One definition of "what a customer return is worth on the ledger", shared by the customer
// page, the Excel statement and the aged-receivables report so they always agree.

export interface LedgerReturn {
  id: string;
  return_number: string;
  return_type: string;
  status: string;
  resolution_type?: string | null;
  created_at: string;
  original_invoice_id?: string;
  sales_return_items?: { total: number | string }[] | null;
}

export interface LedgerPayment {
  amount: number | string;
  cheque_status?: string | null;
}

/**
 * Value a return takes off the bill: returned qty x the bill's rate (saved on every return
 * line). Counted for a finished plain return only:
 *  - cancelled returns never count,
 *  - a pending damaged return has not been settled yet,
 *  - a damaged return resolved as Repaired/Replaced gives the item back, so no money moves,
 *  - an exchange is already netted inside its EXC- bill.
 */
export function returnCreditValue(r: LedgerReturn): number {
  if (r.return_type !== 'Return' || r.status !== 'Completed' || r.resolution_type) return 0;
  return (r.sales_return_items ?? []).reduce((s, it) => s + Math.abs(Number(it.total ?? 0)), 0);
}

/**
 * What is still owed on a bill: total - money paid in (cleared payments, less cash already
 * refunded) - value of returns taken off it. Never below zero.
 */
export function invoiceBalance(total: number, payments: LedgerPayment[], returns: LedgerReturn[]): number {
  const paid = payments
    .filter(p => p.cheque_status == null || p.cheque_status === 'completed')
    .reduce((s, p) => s + Number(p.amount || 0), 0);
  const returned = returns.reduce((s, r) => s + returnCreditValue(r), 0);
  return Math.max(0, Math.round((Number(total || 0) - paid - returned) * 100) / 100);
}
