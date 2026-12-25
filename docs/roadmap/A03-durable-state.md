# A03: Durable state

Orders, jobs, events and cached results live in one process today. This area moves them to PostgreSQL and Redis when those are configured, and keeps the in-memory mode for everyone else.

**Watch out:** the live suites reset data, so use disposable databases. TypeScript does not copy `.sql` files into `dist/`, so keep SQL in `.ts` files.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A03-01](#a03-01) | Versioned schema migrations | M | [A02-01](A02-http-api.md#a02-01) | review [#102](https://github.com/zznam/modern-backend-lab/pull/102) |
| [A03-02](#a03-02) | Store orders in PostgreSQL | M | [A03-01](#a03-01), [A02-05](A02-http-api.md#a02-05), [A02-06](A02-http-api.md#a02-06) | review [#108](https://github.com/zznam/modern-backend-lab/pull/108) |
| [A03-03](#a03-03) | Make idempotency keys durable | M | [A03-02](#a03-02) | review [#108](https://github.com/zznam/modern-backend-lab/pull/108) |
| [A03-04](#a03-04) | Share jobs between replicas | L | [A03-10](#a03-10) | review [#112](https://github.com/zznam/modern-backend-lab/pull/112) |
| [A03-05](#a03-05) | Share live events between replicas | M | [A03-10](#a03-10), [A02-08](A02-http-api.md#a02-08) | review [#110](https://github.com/zznam/modern-backend-lab/pull/110) |
| [A03-06](#a03-06) | Share cached results between replicas | S | [A03-10](#a03-10) | review [#110](https://github.com/zznam/modern-backend-lab/pull/110) |
| [A03-07](#a03-07) | Make the PostgreSQL pool configurable | S | None | review [#100](https://github.com/zznam/modern-backend-lab/pull/100) |
| [A03-08](#a03-08) | Keep serving when Redis is down | S | None | done [#69](https://github.com/zznam/modern-backend-lab/pull/69) |
| [A03-09](#a03-09) | Run a real transactional outbox | L | [A03-02](#a03-02) | review [#111](https://github.com/zznam/modern-backend-lab/pull/111) |
| [A03-10](#a03-10) | Run Redis features on one tested connection | M | None | review [#100](https://github.com/zznam/modern-backend-lab/pull/100) |

### A03-01

**Versioned schema migrations**

- **Now:** The only schema is a `CREATE TABLE IF NOT EXISTS` inside `DualModePostgresAdapter.initSchema`. A table can never change shape.
- **Change:** Add `src/storage/migrations/` and a runner that records versions and checksums, and takes a PostgreSQL advisory lock so replicas starting together do not race. Make the `accounts` table migration 1. Add `npm run migrate`.
- **Done when:** Live tests: ten runners started at once apply each migration once, an edited old migration stops startup, and a failed migration leaves the schema unchanged.

### A03-02

**Store orders in PostgreSQL**

- **Now:** `globalOrderDb` is an array in memory. Orders disappear on restart and differ between replicas.
- **Change:** Put an `OrderRepository` interface in `src/storage/`, with the current store as its in-memory version and a PostgreSQL version. Index `(status, order_number)` for cursor pages, and take order numbers from a sequence.
- **Done when:** One shared contract test suite passes against both versions. `EXPLAIN` shows an index scan for a filtered cursor page over 100,000 rows.

### A03-03

**Make idempotency keys durable**

- **Now:** Order keys are held in memory for 60 seconds. A retry after a restart, or one that reaches another replica, creates a second order.
- **Change:** Write the key, request hash and response in the same transaction as the order. Keep them for `IDEMPOTENCY_TTL_HOURS` (default 24). Let a concurrent duplicate wait briefly, then return 409.
- **Done when:** Live test: 20 simultaneous requests with one key, across two app instances, create one order. A crash between the insert and the commit leaves neither row.

### A03-04

**Share jobs between replicas**

- **Now:** `ExperimentJobQueue` keeps jobs in a `Map`. The Deployment runs three replicas, so polling a job usually reaches one that answers 404.
- **Change:** Add a `JobStore` interface with in-memory and Redis versions. Workers claim jobs with a lease and renew it. A job whose worker dies goes back in the queue once its lease ends, and a fencing token stops the old worker from saving a late result.
- **Done when:** Live test with two app instances: a job submitted to one can be read from the other, and a job whose instance is killed finishes on the survivor exactly once.

### A03-05

**Share live events between replicas**

- **Now:** A subscriber sees only the runs of the replica it is connected to.
- **Change:** Publish events to a capped Redis Stream and have each instance read it. Use stream IDs as event IDs, so `Last-Event-ID` works on any replica. Fall back to local events when Redis is down.
- **Done when:** Live test: a client that reconnects to another instance with its last event ID receives every missed event once and in order.

### A03-06

**Share cached results between replicas**

- **Now:** Each process keeps its own result cache, so every new replica recomputes everything.
- **Change:** Add Redis as a second level behind the in-memory cache. Include the package version and commit in the key, so a deployment never serves results from older code. Treat Redis errors as a miss.
- **Done when:** Live test: the second instance answers a deterministic run with `X-Cache: HIT` without running the model. Stopping Redis causes no errors.

### A03-07

**Make the PostgreSQL pool configurable**

- **Now:** Pool size (10) and all timeouts (3 s) are fixed in `dual-mode-adapters.ts`. With PostgreSQL down, every request waits for the connection timeout.
- **Change:** Add validated `PG_POOL_MAX`, `PG_CONNECT_TIMEOUT_MS` and `PG_STATEMENT_TIMEOUT_MS`. Put the existing `CircuitBreaker` in front of the pool so calls fail at once while the database is down. Do not count expected SQL errors as failures.
- **Done when:** With an unreachable database, requests after the breaker opens fail in under 10 ms, and service returns without a restart.

### A03-08

**Keep serving when Redis is down**

- **Now:** `/api/v1/ready` returns 503 when Redis is disconnected, so an outage takes every replica out of rotation together. The API does not need Redis: the rate limiter already falls back to local limits.
- **Change:** Mark each dependency as required or optional. Report `DEGRADED` with 200 when only an optional one is down. Reuse a check result for one second so probes do not add load. PostgreSQL stays required when it is configured.
- **Done when:** Live tests: stopping Redis gives 200 with `DEGRADED`, and stopping PostgreSQL gives 503. Update the readiness expectations in `tests/http-live.test.ts` on purpose, and say so in the pull request.

### A03-09

**Run a real transactional outbox**

- **Now:** `TransactionalOutboxService` simulates its transaction with two in-memory writes. Real orders publish nothing.
- **Change:** Write an outbox row in the order's transaction. Add a relay that claims rows with `FOR UPDATE SKIP LOCKED` and publishes them to a Redis Stream, plus an example consumer that ignores duplicates. Show the live path in the `outbox-pattern` lab when both services are configured.
- **Done when:** Live test: killing the relay between publishing and marking a row causes a second delivery but only one effect in the consumer. Relay lag is exported as a metric.

### A03-10

**Run Redis features on one tested connection**

- **Now:** `DualModeRedisAdapter` never reconnects by itself (`retryStrategy: () => null`); the next command has to do it. Blocking reads and subscriptions, which later items need, cannot share a command connection.
- **Change:** Add reconnection with a capped, jittered delay. Provide a separate connection for blocking reads. Give all keys one configurable prefix, so environments can share a server. Close every connection at shutdown.
- **Done when:** Live test: after Redis restarts, the adapter recovers with no request having triggered it, a blocked reader does not delay `get`, and shutdown leaves no open handles.
