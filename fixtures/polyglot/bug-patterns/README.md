# polyglot/bug-patterns

Plain correctness bugs, not security weaknesses: a TypeScript order module (`web/src/orders.ts`)
and a Python one (`api/orders.py`), each with seeded bugs and safe look-alikes. Written for Kawal;
no third-party code. **Never install, build, run, or "fix" it.** The answer key is
[expected.json](expected.json).

It tests the bug-pattern rules (FR-BUG-01): each seeded bug must be reported as an advisory `bug`
finding (tier `info`) at its line, and no look-alike may be. No business-logic error is seeded: a
wrong discount or an inverted condition that looks fine on its own can't be found by a rule that
doesn't know what the code is for.

| ID                           | Language | CWE      | Where                   | Safe look-alike                       |
| ---------------------------- | -------- | -------- | ----------------------- | ------------------------------------- |
| `ts-nan-comparison`          | TS       | CWE-697  | `web/src/orders.ts:12`  | `orders.ts:19` (Number.isNaN)         |
| `ts-typeof-typo`             | TS       | CWE-697  | `web/src/orders.ts:26`  | `orders.ts:33` (a valid typeof)       |
| `ts-callback-without-return` | TS       | CWE-670  | `web/src/orders.ts:40`  | `orders.ts:46` (returns the value)    |
| `ts-async-foreach`           | TS       | CWE-670  | `web/src/orders.ts:52`  | `orders.ts:58` (Promise.all and map)  |
| `ts-self-assignment`         | TS       | CWE-1164 | `web/src/orders.ts:73`  | `orders.ts:77` (this.total = total)   |
| `ts-duplicate-condition`     | TS       | CWE-561  | `web/src/orders.ts:82`  | `orders.ts:91` (another status)       |
| `py-mutable-default-argument`| Python   | CWE-665  | `api/orders.py:5`       | `orders.py:11` (None default)         |
| `py-assert-on-tuple`         | Python   | CWE-670  | `api/orders.py:20`      | `orders.py:24` (no parentheses)       |
| `py-is-with-literal`         | Python   | CWE-697  | `api/orders.py:28`      | `orders.py:34` (==)                   |
