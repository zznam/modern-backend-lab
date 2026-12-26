# A02: HTTP API and realtime

The contract every client sees: routing, validation, errors, orders, Server-Sent Events and WebSocket.

**Watch out:** A02-01 unblocks four other areas. Finish and merge it before anything else here. Orders are frozen records with a status index, so an update must replace the record in both places.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A02-01](#a02-01) | Split the server into route modules | M | [PR 37](https://github.com/zznam/modern-backend-lab/pull/37) | done [#90](https://github.com/zznam/modern-backend-lab/pull/90) |
| [A02-02](#a02-02) | Answer 405 for unsupported methods | S | [A02-01](#a02-01) | done [#91](https://github.com/zznam/modern-backend-lab/pull/91) |
| [A02-03](#a02-03) | Reject unknown parameters | S | [A02-01](#a02-01) | done [#57](https://github.com/zznam/modern-backend-lab/pull/57) |
| [A02-04](#a02-04) | Store order amounts as whole cents | M | None | done [#53](https://github.com/zznam/modern-backend-lab/pull/53) |
| [A02-05](#a02-05) | Change order status safely | M | [A02-04](#a02-04) | done [#54](https://github.com/zznam/modern-backend-lab/pull/54) |
| [A02-06](#a02-06) | Bound the order store | S | None | done [#56](https://github.com/zznam/modern-backend-lab/pull/56) |
| [A02-07](#a02-07) | Test the API against its own OpenAPI document | M | [A02-01](#a02-01) | review [#125](https://github.com/zznam/modern-backend-lab/pull/125) |
| [A02-08](#a02-08) | Make the event stream survive slow clients and restarts | M | [A02-01](#a02-01) | done [#92](https://github.com/zznam/modern-backend-lab/pull/92) |
| [A02-09](#a02-09) | Publish what each error means | S | [A02-01](#a02-01) | done [#91](https://github.com/zznam/modern-backend-lab/pull/91) |
| [A02-10](#a02-10) | Give the WebSocket a useful protocol | M | [A02-08](#a02-08) | done [#92](https://github.com/zznam/modern-backend-lab/pull/92) |

### A02-01

**Split the server into route modules**

- **Now:** `src/server.ts` is 536 lines. It builds every dependency at import time and defines every route, so five areas would edit it at once.
- **Change:** Add `createApp(config, dependencies)` and one router per concern under `src/routes/`: health and metrics, orders, experiments, jobs and events. Keep the middleware order as it is. `src/server.ts` keeps startup and shutdown, and must still export `app`, `server` and the HTTP server as its default export: `tests/deployment-entry.test.ts` and the hosted deployment depend on that.
- **Done when:** All existing tests pass unchanged. A new test builds two apps with different rate limits in one process and shows they do not share state.

### A02-02

**Answer 405 for unsupported methods**

- **Now:** `DELETE /api/v1/orders` returns 404, as if the resource did not exist.
- **Change:** Return 405 with an `Allow` header when the path exists but the method does not. Derive `Allow` from the registered routes. Answer `OPTIONS` the same way with 204.
- **Done when:** A test walks every documented path and checks an unsupported method returns 405 with the right `Allow` value. Unknown paths still return 404.

### A02-03

**Reject unknown parameters**

- **Now:** `GET /api/v1/orders?limit=2&bogus=1` returns 200. A misspelled `statsu=PENDING` silently returns unfiltered data. Playground and workbench already reject unknown fields.
- **Change:** Add `knownKeys` to `http-validation.ts` and use it for order queries, order bodies, the history query and experiment `params`. Name the unknown key and list the accepted ones.
- **Done when:** Tests cover one unknown key for each endpoint. The dashboard and the browser tests still pass, which shows no client sends extra keys.

### A02-04

**Store order amounts as whole cents**

- **Now:** Amounts are floating-point numbers, and an order for `0.001` is accepted with 201.
- **Change:** Store `amountMinor` (an integer) and `currency` (ISO 4217, default `USD`). Keep accepting and returning `amount`, but reject more decimals than the currency has. Mark `amount` as deprecated in the OpenAPI document.
- **Done when:** `0.001` returns 422, `0.1 + 0.2` style totals are exact in a property test, and existing clients that send `amount` still work.

### A02-05

**Change order status safely**

- **Now:** Orders cannot change after creation, although four statuses exist.
- **Change:** Add `PATCH /api/v1/orders/:id` for status. Allow `PENDING` to `PROCESSING` or `CANCELLED`, and `PROCESSING` to `COMPLETED` or `CANCELLED`. Require `If-Match` with the order's ETag: 428 without it, 412 when it is stale. Keep the status index correct.
- **Done when:** Two concurrent updates with the same ETag give one 200 and one 412. Every forbidden transition returns 409.

### A02-06

**Bound the order store**

- **Now:** `createOrder` appends to an array forever, and any anonymous client may call it. Idempotency records are also unbounded within their 60-second lifetime.
- **Change:** Add `ORDERS_MAX_STORED` (default 50,000, including the 10,000 seeded rows). At the limit, return 507 with a clear problem document. Cap idempotency records, and export both sizes as gauges.
- **Done when:** A test with a low limit shows creation stops at it, reads keep working, and replaying an existing idempotency key still returns its order.

### A02-07

**Test the API against its own OpenAPI document**

- **Now:** Most responses are described only as `{ "type": "object" }`, and nothing checks the document against real responses. It also fixes the history limit at 200, while the server uses `EXPERIMENT_HISTORY_SIZE`.
- **Change:** Write real schemas for every JSON response. Add a test that calls each operation and validates status, headers and body with a JSON Schema 2020-12 validator, added as a development dependency. Fail when a registered route is missing from the document, or the other way round.
- **Done when:** Renaming a response field or adding an undocumented route makes the test fail.

### A02-08

**Make the event stream survive slow clients and restarts**

- **Now:** `EventStreamHub.publish` ignores the result of `res.write`, so one stalled subscriber buffers events in memory without limit. Event IDs restart at 1 with the process, so a client that reconnects with a higher `Last-Event-ID` misses events and is not told.
- **Change:** Disconnect a subscriber whose unsent data passes a limit, and count it. Prefix event IDs with a per-process value. When the requested ID is from another process or has left the buffer, send a `reset` event first.
- **Done when:** A subscriber that stops reading is dropped while others keep receiving. After a simulated restart, a reconnecting client receives `reset`.

### A02-09

**Publish what each error means**

- **Now:** Problem documents have a `type` such as `/problems/rate-limited`, but no route serves it.
- **Change:** Serve `GET /problems` and `GET /problems/:type` as JSON or HTML with the meaning, likely causes, whether to retry, and an example. Keep the texts in one table keyed by `ProblemType`, so the compiler rejects a missing entry.
- **Done when:** Every `ProblemType` resolves with 200, and the `type` URL in a real error response can be fetched.

### A02-10

**Give the WebSocket a useful protocol**

- **Now:** `/ws` only echoes messages. Live events are available only over Server-Sent Events.
- **Change:** Add a versioned message format with `subscribe`, `unsubscribe` and `ping`, and topics for `run` and `job` events from the same hub. Reply to unknown types with an error message. Keep the echo for messages without a `type`, because the browser tests use it.
- **Done when:** One socket receives only its subscribed topics, a slow socket is closed under the rule from A02-08, and `tests/e2e/websocket.spec.js` still passes.
