// Billing rules for a small shop. Every function says what it should do; the bugs are the places
// where the code does something else. All amounts are whole cents.

export interface Item {
  sku: string;
  priceCents: number;
  quantity: number;
}

export interface Order {
  id: string;
  status: 'pending' | 'paid' | 'refunded';
  items: Item[];
}

export interface Coupon {
  code: string;
  percentOff: number; // 0 to 100
  used: boolean;
}

const MAX_QUANTITY = 100;

/** Percent off a price. percentOff is 0 to 100, so 20 means 20% off. */
export function applyDiscount(priceCents: number, percentOff: number): number {
  return Math.round(priceCents * (1 - percentOff));
}

/** The same, written correctly. */
export function applyDiscountChecked(priceCents: number, percentOff: number): number {
  return Math.round(priceCents * (1 - percentOff / 100));
}

/** One page of results. Pages start at 0 and hold `size` entries. */
export function pageOf<T>(entries: T[], page: number, size: number): T[] {
  return entries.slice(page * size, page * size + size + 1);
}

/** The same, written correctly. */
export function pageOfChecked<T>(entries: T[], page: number, size: number): T[] {
  return entries.slice(page * size, (page + 1) * size);
}

/** A paid order can be refunded once. Anything else cannot. */
export function canRefund(order: Order): boolean {
  return order.status !== 'paid';
}

/** The same, written correctly. */
export function canRefundChecked(order: Order): boolean {
  return order.status === 'paid';
}

/** Orders of 5000 cents or more ship free. */
export function shippingCents(subtotalCents: number): number {
  return subtotalCents > 5000 ? 0 : 499;
}

/** The same, written correctly. */
export function shippingCentsChecked(subtotalCents: number): number {
  return subtotalCents >= 5000 ? 0 : 499;
}

/** The subtotal is the sum of price times quantity over every item. */
export function subtotal(order: Order): number {
  let total = 0;
  for (const item of order.items) {
    total += item.priceCents;
  }
  return total;
}

/** The same, written correctly. */
export function subtotalChecked(order: Order): number {
  let total = 0;
  for (const item of order.items) {
    total += item.priceCents * item.quantity;
  }
  return total;
}

/** A coupon can be redeemed once: redeeming marks it used. */
export function redeem(coupon: Coupon, subtotalCents: number): number {
  if (coupon.used) {
    throw new Error('coupon already used');
  }
  return applyDiscountChecked(subtotalCents, coupon.percentOff);
}

/** The same, written correctly. */
export function redeemChecked(coupon: Coupon, subtotalCents: number): number {
  if (coupon.used) {
    throw new Error('coupon already used');
  }
  coupon.used = true;
  return applyDiscountChecked(subtotalCents, coupon.percentOff);
}

/** A quantity is a whole number from 1 to 100. */
export function validQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity <= MAX_QUANTITY;
}

/** The same, written correctly. */
export function validQuantityChecked(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_QUANTITY;
}

/** The order total in cents: items, then shipping. */
export function totalCents(order: Order): number {
  const items = subtotalChecked(order);
  return items + shippingCentsChecked(items);
}

/** The names of the SKUs in an order, in order. */
export function skus(order: Order): string[] {
  const names: string[] = [];
  for (let i = 0; i < order.items.length - 1; i++) {
    names.push(order.items[i]!.sku);
  }
  return names;
}

/** The same, written correctly. */
export function skusChecked(order: Order): string[] {
  return order.items.map((item) => item.sku);
}
