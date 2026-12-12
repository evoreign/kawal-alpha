# js-ts/express-interfile

A small Express API (CommonJS) whose injection spans two files: the route takes the request value,
and the data class two files away uses it in a database query. Written for Kawal; no third-party
code. **Never install, build, or run it.** The answer key is [expected.json](expected.json).

| ID                         | Kind  | CWE     | Where                         | Requirement | Safe look-alike                       |
| -------------------------- | ----- | ------- | ----------------------------- | ----------- | ------------------------------------- |
| `nosql-injection-orders`   | taint | CWE-943 | `src/data/order-store.js:6`   | FR-TAINT-01 | `src/routes/orders.js:13` (`Number`); a third route reaches it through `src/services/orders.js`, which only forwards the value  |

The source is `req.query.customer` at `src/routes/orders.js:9`; the finding is at the query in
`order-store.js`, with the call in `orders.js` between them. Opengrep alone, which follows values
inside one file, cannot see it.
