# js-ts/logic-bugs

Business-logic errors in a small billing module (`src/billing.ts`): eight functions that do
something other than what their comment says, each next to a correct twin. Written for Kawal; no
third-party code. **Never install, build, run, or "fix" it.** The answer key is
[expected.json](expected.json).

Every line is valid code. No pattern rule can tell `1 - percentOff` from `1 - percentOff / 100`
without knowing that `percentOff` is 0 to 100, so a scan is **not** expected to report these
(`analysis: review` in the key). The fixture has two jobs:

- It is the test set for any review beyond patterns (FR-BUG-02): how many of the eight does a
  reviewer find, and how many of the correct twins does it wrongly flag?
- It checks that today's scan stays quiet on the correct twins, so a new rule can't start flagging
  ordinary code.

| ID                                  | CWE      | Where                 | Correct twin                   |
| ----------------------------------- | -------- | --------------------- | ------------------------------ |
| `wrong-percent-scale`               | CWE-682  | `src/billing.ts:26`   | `billing.ts:31` (divides by 100) |
| `page-one-too-many`                 | CWE-193  | `src/billing.ts:36`   | `billing.ts:41`                |
| `refund-inverted`                   | CWE-670  | `src/billing.ts:46`   | `billing.ts:51`                |
| `free-shipping-boundary`            | CWE-193  | `src/billing.ts:56`   | `billing.ts:61` (`>=`)         |
| `subtotal-ignores-quantity`         | CWE-682  | `src/billing.ts:68`   | `billing.ts:77`                |
| `coupon-never-marked-used`          | CWE-841  | `src/billing.ts:87`   | `billing.ts:95`                |
| `quantity-allows-zero-and-negative` | CWE-1284 | `src/billing.ts:101`  | `billing.ts:106`               |
| `skus-drops-last-item`              | CWE-193  | `src/billing.ts:118`  | `billing.ts:126`               |
