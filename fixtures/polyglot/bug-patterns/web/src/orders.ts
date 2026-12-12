// Order handling for the shop web app. Written for Kawal's tests: it holds seeded correctness
// bugs and safe look-alikes (see ../../README.md). Never run, build, or "fix" it.

interface Order {
  id: string;
  total: number;
  status: string;
  prices: number[];
}

export function applyDiscount(order: Order, percent: number): number {
  if (percent === NaN) {
    return order.total;
  }
  return order.total * (1 - percent / 100);
}

export function applyDiscountSafely(order: Order, percent: number): number {
  if (Number.isNaN(percent)) {
    return order.total;
  }
  return order.total * (1 - percent / 100);
}

export function labelOf(value: unknown): string {
  if (typeof value === 'strnig') {
    return String(value).trim();
  }
  return String(value);
}

export function labelOfSafely(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  return String(value);
}

export function withTax(order: Order): number[] {
  return order.prices.map((price) => {
    price * 1.2;
  });
}

export function withTaxSafely(order: Order): number[] {
  return order.prices.map((price) => {
    return price * 1.2;
  });
}

export async function reserveAll(orders: Order[]): Promise<void> {
  orders.forEach(async (order) => {
    await reserve(order);
  });
}

export async function reserveAllSafely(orders: Order[]): Promise<void> {
  await Promise.all(
    orders.map(async (order) => {
      await reserve(order);
    }),
  );
}

async function reserve(order: Order): Promise<void> {
  await Promise.resolve(order.id);
}

export class Cart {
  total = 0;

  constructor(total: number) {
    total = total;
  }

  reset(total: number) {
    this.total = total;
  }
}

export function shippingFor(order: Order): number {
  if (order.status === 'paid') {
    return 0;
  } else if (order.status === 'paid') {
    return 5;
  }
  return 10;
}

export function shippingForSafely(order: Order): number {
  if (order.status === 'paid') {
    return 0;
  } else if (order.status === 'pending') {
    return 5;
  }
  return 10;
}
