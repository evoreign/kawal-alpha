// Tests for bugs.yaml (`opengrep scan --test`). Not compiled or run.

function nan(value: number) {
  // ruleid: js-ts.bug.nan-comparison
  if (value === NaN) {
    return 0;
  }
  // ruleid: js-ts.bug.nan-comparison
  if (value != NaN) {
    return 1;
  }
  // ruleid: js-ts.bug.nan-comparison
  return NaN === value;
}

function nanOk(value: number) {
  // ok: js-ts.bug.nan-comparison
  if (Number.isNaN(value)) {
    return 0;
  }
  // ok: js-ts.bug.nan-comparison
  return value === Infinity;
}

function typeofTypo(value: unknown) {
  // ruleid: js-ts.bug.typeof-typo
  if (typeof value === 'strnig') {
    return 1;
  }
  // ruleid: js-ts.bug.typeof-typo
  if (typeof value !== 'array') {
    return 2;
  }
  // ruleid: js-ts.bug.typeof-typo
  return typeof value == 'null';
}

function typeofOk(value: unknown) {
  // ok: js-ts.bug.typeof-typo
  if (typeof value === 'string') {
    return 1;
  }
  // ok: js-ts.bug.typeof-typo
  if (typeof value !== 'undefined') {
    return 2;
  }
  // ok: js-ts.bug.typeof-typo
  return typeof value === 'function';
}

function callbacks(items: number[]) {
  // ruleid: js-ts.bug.callback-without-return
  const doubled = items.map((item) => {
    item * 2;
  });
  // ruleid: js-ts.bug.callback-without-return
  const big = items.filter(function (item) {
    item > 10;
  });
  // ruleid: js-ts.bug.callback-without-return
  return items.some((item) => {
    console.log(item);
  });
}

async function callbacksOk(items: number[]) {
  // ok: js-ts.bug.callback-without-return
  const doubled = items.map((item) => item * 2);
  // ok: js-ts.bug.callback-without-return
  const big = items.filter((item) => {
    return item > 10;
  });
  // ok: js-ts.bug.callback-without-return
  const named = items.map(function (item) {
    if (item > 1) {
      return 'big';
    }
    return 'small';
  });
  // ok: js-ts.bug.callback-without-return
  await Promise.all(
    items.map(async (item) => {
      await save(item);
    }),
  );
  // ok: js-ts.bug.callback-without-return
  items.forEach((item) => {
    console.log(item);
  });
}

async function save(item: number) {
  return item;
}

async function forEachAsync(items: number[]) {
  // ruleid: js-ts.bug.async-foreach
  items.forEach(async (item) => {
    await save(item);
  });
  // ruleid: js-ts.bug.async-foreach
  items.forEach(async function (item) {
    await save(item);
  });
}

async function forEachOk(items: number[]) {
  // ok: js-ts.bug.async-foreach
  items.forEach((item) => {
    console.log(item);
  });
  for (const item of items) {
    // ok: js-ts.bug.async-foreach
    await save(item);
  }
}

class Point {
  x = 0;
  constructor(x: number) {
    // ruleid: js-ts.bug.self-assignment
    x = x;
    // ruleid: js-ts.bug.self-assignment
    this.x = this.x;
  }
  ok(x: number) {
    // ok: js-ts.bug.self-assignment
    this.x = x;
    // ok: js-ts.bug.self-assignment
    x += x;
  }
}

export class Track {
  // ok: js-ts.bug.self-assignment
  public Status = Status;
}

function withDefault(delay?: number) {
  // ok: js-ts.bug.self-assignment
  delay ??= 1.0;
  return delay;
}

function duplicateCondition(role: string, level: number) {
  // ruleid: js-ts.bug.duplicate-condition
  if (role === 'admin') {
    return 1;
  } else if (role === 'admin') {
    return 2;
  }
  // ruleid: js-ts.bug.duplicate-condition
  if (level > 3 && role) {
    return 3;
  } else if (level > 3 && role) {
    return 4;
  }
}

function duplicateConditionOk(role: string, queue: number[]) {
  // ok: js-ts.bug.duplicate-condition
  if (role === 'admin') {
    return 1;
  } else if (role === 'editor') {
    return 2;
  }
  // ok: js-ts.bug.duplicate-condition
  if (queue.pop()) {
    return 3;
  } else if (queue.pop()) {
    return 4;
  }
}

export function arrowWithAssignment(): void {
  let flag = false;
  // ok: js-ts.bug.self-assignment
  const set = [[1, () => (flag = true)]];
  // ok: js-ts.bug.self-assignment
  const hook = () => void (flag = false);
  // ok: js-ts.bug.self-assignment
  const reset = () => (flag = true);
  void set;
  void hook;
  void reset;
}
