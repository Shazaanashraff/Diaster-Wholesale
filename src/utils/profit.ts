import { getCurrentRole, type Role } from './permissions';

// Two different "profits" are shown in the app:
//   Profit from cost          = sold price - cost price            (the real profit)
//   Profit from selling price = sold price - selling (list) price  (how far above or below the set price it sold)
//
// Admin and Accountant see both everywhere. A cashier only ever sees the one measured against the
// selling price: cost price and anything derived from it must never reach a cashier's screen,
// export or print (and is not even requested from the database for them).

const COST_VISIBLE_ROLES: Role[] = ['admin', 'accountant', 'officer'];

/** May this user see cost prices and profit from cost? Defaults to the signed-in role. */
export function canSeeCostProfit(role: Role = getCurrentRole()): boolean {
  return COST_VISIBLE_ROLES.includes(role);
}

/** The selling price a bill line is measured against: the product's wholesale or retail price by bill mode. */
export function listPriceFor(
  mode: string | null | undefined,
  product: { wholesale_price?: number | string | null; retail_price?: number | string | null } | null | undefined,
): number {
  const price = mode === 'wholesale' ? product?.wholesale_price : product?.retail_price;
  return Number(price ?? 0) || 0;
}

/** Sold price minus selling price for `units` pieces (negative = sold below the set price). */
export function profitFromSellingPrice(soldAmount: number, listPrice: number, units: number): number {
  return Number(soldAmount) - listPrice * units;
}
