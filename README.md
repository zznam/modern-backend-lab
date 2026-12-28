# 🚀 Modern Backend Engineering Mastery Lab

[![Tests](https://github.com/zznam/modern-backend-lab/actions/workflows/ci-cd.yml/badge.svg)](https://github.com/zznam/modern-backend-lab/actions/workflows/ci-cd.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.1.2-blue.svg)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-22.x-green.svg)](package.json)
[![Go Companion](https://img.shields.io/badge/Go-1.22+-00ADD8.svg)](src/companion-go/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ED.svg)](Dockerfile)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-Manifests-326CE5.svg)](k8s/)

A hands-on learning platform for exploring modern backend engineering, high-availability architecture, concurrency, data integrity, and distributed systems at scale.

## Artifact toolkit

Open **Artifact toolkit** from the dashboard or visit `/artifacts.html`. Its 231 tools operate on text you paste or open from a file. Each tool includes editable example input and produces output you can inspect, copy, or download. Files are processed in a browser worker. Choose **Open with this input** to reuse your file in another tool from the same collection. Drafts stay in memory while you switch tools and clear on reload.

| Collection | Tools | Example uses |
| --- | ---: | --- |
| Structured records | 35 | Apply a JSON merge patch, convert quoted CSV to records, reconcile keyed datasets, or materialize an NDJSON change feed. |
| API contracts | 35 | Extract an OpenAPI operation, document effective parameters, compare route inventories, or generate TypeScript from supported JSON Schema constructs. |
| Observability | 35 | Reassemble multiline logs, trace a request through spans, inspect metric label sets, or identify counter resets. |
| npm lockfiles | 18 | Inspect an npm v2 or v3 lockfile for duplicated packages, recorded licenses, and changes between installations. |
| Kubernetes manifests | 18 | Inspect exported JSON resources, resolve a Service's named target port, or check which supplied workloads a disruption budget selects. |
| Build graphs | 18 | Find a cycle, calculate a build's critical path, or plan work for a fixed number of workers. |
| PostgreSQL query plans | 18 | Inspect `EXPLAIN (FORMAT JSON)` output for row estimate errors, repeated work, spills, or differences between two plans. |
| HTTP archives | 18 | Inspect HAR 1.2 captures for overlapping requests, slow responses, page milestones, or compression savings. |
| LCOV coverage | 18 | Find uncovered line ranges, check per-file coverage targets, or compare the lines reached by two test suites. |
| Terraform plans | 18 | Inspect `terraform show -json` output for replaced resources and their reasons, destroyed data stores, rules open to every address, or differences between two plans. |

The same tools run in a local pipeline. Use `groups` to see collections and counts, `list "Build graphs"` to list one collection, or `search critical path` to find matching IDs. Use `describe <id>` for inputs and parameters and `example <id>` for a worked result. The `run` command reads UTF-8 input from stdin and writes the result to stdout. For example, this extracts the first invoice ID:

```sh
printf '%s' '{"items":[{"id":"INV-7"}]}' | npm run --silent artifacts -- run json-pointer-read /items/0/id
```

To find package names installed at multiple versions in this checkout, run:

```sh
npm run --silent artifacts -- run lockfile-version-spread < package-lock.json
```

For example, these commands read a database plan, a browser network capture, a coverage tracefile, and a Terraform plan.

```sh
npm run --silent artifacts -- run pg-plan-loop-work < plan.json
npm run --silent artifacts -- run har-concurrency < network.har
npm run --silent artifacts -- run lcov-summary < coverage/lcov.info
terraform show -json tfplan | npm run --silent artifacts -- run tf-replacements
```

A saved Terraform plan holds passwords in plain text. The tools hide each value that the plan marks as sensitive, and other values that contain it. They cannot recognize a secret that nothing marks, or an encoded copy of one, so check a report before you share it.

The catalog API at `GET /api/artifact-tools` returns tool metadata, examples, and the UTF-8 input limit in bytes (`sourceLimit`). npm lockfiles, Kubernetes manifests, PostgreSQL plans, HAR captures, LCOV tracefiles, and Terraform plans accept up to 512 KiB per input. Other collections accept 32 KiB. Parameters are limited to 4 KiB and output to 256 KiB. Each tool description specifies its accepted format or subset.

## Systems playground

Open **Systems playground** from the dashboard or visit `/playground.html`. Its 27 simulators offer **243 runnable operations**, nine per simulator. Each operation acts on the state left by earlier steps. Start with a guided example or choose an operation and supply your own inputs. Each simulator also has a challenge with a goal, a step limit and hints; the server checks your solution by replaying it.

| Area | Simulators | Example decisions |
| --- | --- | --- |
| Messaging and workflows | Leased work queue, partitioned event log, workflow scheduler, event-time windows | Retry a job after its lease expires, rewind a consumer, enforce task dependencies, or backfill a late reading. |
| Data management | Ledger transactions, index builder and query planner, schema rollout, versioned object bucket | Roll back to a savepoint, finish an index build, verify a backfill before switching reads, or restore an object version. |
| Service operations | Staged deployment, incident command, feature flag release, service discovery | Shift canary traffic, assign an incident task, evaluate a targeting rule, or route around an unavailable zone. |
| Storage internals | Point-in-time recovery, slotted page, LSM tree, buffer pool | Restore to a log position, compact a fragmented page, follow a deletion through compaction, or try to evict a pinned frame. |
| Traffic management | HTTP cache revalidation, connection pool, circuit breaker recovery, API gateway policies | Test a half-open probe, see retries trip a breaker, compare fresh and revalidated reads, or inspect which waiting borrower receives a released connection. |
| Control planes | Cluster scheduler, alert evaluator | Place a workload within node capacity or follow an alert from its first threshold breach to notification. |
| Message delivery | Transactional outbox, consumer group | Replay a delivery after a relay crash or hand a partition to a new consumer after a rebalance. |
| Consensus | Replicated log | Deliver, delay or drop each message between three nodes and see which entries survive a crash or a partition. |
| Operating systems | Buddy allocator, disk elevator | Follow a split block through coalescing or compare disk-head travel for the same request queue. |

Select a timeline step to inspect its inputs, observation, state changes, and full snapshot. **Continue from this step** lets you discard later steps and try another decision. Undo and Redo revisit the last 20 edits, including imports, branches and resets. Reloading or changing simulators clears the undo history. Each tab keeps its current commands when you reload. Simulations run in memory and use a deterministic starting state.

Use **Export timeline** to download all executed steps and their inputs as JSON. To try a different decision, inspect an earlier step and choose **Export through this step**. Import that file in another tab to continue from the selected state while keeping the original run. A failed import preserves the current timeline.

Discover operations and defaults with `GET /api/playground`. Replay up to 60 commands with `POST /api/playground/:id/replay`. The server returns the observation and resulting state for every step. An invalid transition returns HTTP 400 with the step number. `POST /api/playground/:id/challenge` takes the same body and reports whether it solves the challenge.

```sh
curl -s http://localhost:4000/api/playground/work-queue/replay \
  -H 'Content-Type: application/json' \
  -d '{"commands":[{"action":"enqueue","args":{"job":"invoice-12"}},{"action":"lease"}]}'
```

## Web pages

`public/` holds plain JavaScript and CSS. `npm run dev` serves it as it is. `npm run build` also writes `dist/public`, where each script, style and font has a hash of its content in its name, so browsers can keep it for a year. Write every import path out in full: the build rewrites the paths and fails if a file is missing.

A built copy also installs a service worker (`public/sw.js`), so the pages, the artifact toolkit and Study studio open without a connection. Labs, calculators and simulators still need the server. When a new version is ready the page offers to reload, and never reloads by itself.

## Engineering workbench

Open **Engineering workbench** from the dashboard or visit `/workbench.html` to use 160 calculators. Search by name, topic, or unit. Each calculator opens with an editable example and states its model assumptions.

| Engineering area | Calculators | Example decisions |
| --- | ---: | --- |
| Runtime & networking | 35 | Size a TCP window or estimate the cost of context switching. |
| Data systems | 35 | Compare storage layouts or estimate the time to restore a database. |
| Service operations | 35 | Set an error budget or estimate rollout capacity. |
| Messaging systems | 18 | Evaluate delivery retries, acknowledgment policies, and partition workloads. |
| Search engineering | 18 | Compare ranking scores, evaluate retrieval quality, or size a vector index. |
| Media delivery | 18 | Plan encoding and packaging, estimate playback stalls, or size a live rewind window. |

For example, a 1,000 Mbit/s link with a 40 ms round trip needs 5,000,000 bytes in flight to fill the path. Select **Set baseline**, halve the round trip, and calculate again to see the 2,500,000-byte decrease. Open **Share these inputs** to copy a scenario link. The link includes your pinned baseline and the last successful comparison or plotted range. Opening it recalculates the results. Choose **Restore baseline inputs** to reapply the original settings. A plain calculator link opens its example. In a chain, **Open step as a worksheet** carries over the values supplied by earlier steps.

Open **Compare input values** below a result to vary one field across 2–12 values. For example, compare round trips of `10, 20, 40, 80` ms and choose **Use** to apply a row. The changes are relative to the current worksheet. The API accepts `POST /api/workbench/:id/compare` with `{"inputs":{"rate":1000,"rtt":40},"field":"rtt","values":[10,20,40,80]}` for the bandwidth-delay product.

To see how an input changes a result, choose **Plot range** in the same panel. It draws 2–100 evenly spaced points, and marks points where the model has no finite result. Move the slider under the chart to read a point, or open the table. In the API, send `"range": {"from": 1, "to": 100, "points": 50}` instead of `values`.

To feed one calculator into another, choose **Start a chain** below a result. A step can use the result of any earlier step whose unit matches the input exactly. A chain has up to eight steps, and its link stores them all. The API is `POST /api/workbench/chain`.

API clients can discover field names, units, bounds, and defaults with `GET /api/workbench`. Post a JSON object to the calculator's endpoint to override individual defaults. The response includes the effective inputs, numeric result, label, and unit.

```sh
curl -s http://localhost:4000/api/workbench/bandwidth-delay-product \
  -H 'Content-Type: application/json' -d '{"rate":1000,"rtt":20}'
```

## Server platform

The HTTP server applies the same reliability patterns the labs teach. The defaults are safe without configuration.

| Capability | Behavior |
| --- | --- |
| Rate limiting | Each client address gets a token bucket (120-request burst, 20 requests per second). Over the limit, the API answers 429 with `Retry-After`. Every API response carries `RateLimit-Policy` and `RateLimit` headers. Buckets are stored in a bounded LRU table, so traffic from many addresses cannot exhaust memory. When `REDIS_URL` is set, buckets live in Redis, so all replicas share one limit per client. If Redis fails, a circuit breaker switches to per-process buckets for 5 s at a time, so requests never wait on a dead dependency. |
| Load shedding | When p99 event-loop delay exceeds 250 ms, the API answers 503 with `Retry-After`. `/api/v1/ready` reports `OVERLOADED` so a load balancer stops routing to the instance. Health, readiness, metrics and static files are never shed. Shedding is off by default on Vercel, which suspends idle instances: the pause would be read as event-loop delay. |
| Parameter sweeps | POST `/api/experiments/sweeps` with `{"experimentId":"pool-queueing","control":"poolSize","start":1,"end":50,"step":1}`. Read each value and its metrics in `data.series`. Up to 50 points share one slot and deadline. Use `params` for fixed controls and a negative step for descending ranges. |
| Experiment admission | At most 2 experiments compute at once, each with a 30-second deadline. A run past its deadline returns 504. Seeded models and the serialization benchmark run in reusable workers, terminated on deadline when no caller remains. Keep the compiled worker modules alongside the server. Other labs retain capacity until they stop. Heap, event-loop, worker, serialization and stress benchmarks wait for other computations to finish and run alone. Unknown experiment IDs return 404 without taking a slot. |
| Result caching | The advanced-systems models are deterministic, so their results are cached by their controls. Identical concurrent runs share one slot and result, with a separate deadline per request. `X-Cache` reports `MISS` for new work, `COALESCED` for waiters, `HIT` for a cached result or `BYPASS` for live labs. Deterministic results carry a strong `ETag`. With `REDIS_URL`, replicas of the same release also share results for 24 hours, and a result found there counts as a `HIT`. Redis trouble only means computing again. |
| Cacheable GET results | `GET /api/experiments/:id/result?control=value` serves a deterministic result with `Cache-Control: immutable`, so browsers and CDNs can store it. `If-None-Match` returns 304. Experiments with side effects return 405 here and stay POST-only. |
| Run history | `GET /api/experiments/history?limit=50` lists recent runs, newest first. Each entry has its outcome, cache result, duration, controls and correlation ID. |
| Error documents | Errors keep the `{ "error": "..." }` body. Send `Accept: application/problem+json` to get an RFC 9457 document with `type`, `title`, `status`, `detail`, `instance` and `correlationId`. Fetch the type URL or `/problems` for JSON or HTML guidance. |
| Allowed methods | Supported API paths answer `OPTIONS` with 204 and unsupported methods with 405. Both include `Allow`. Unknown paths return 404. |
| Trace context | An incoming W3C `traceparent` header is continued. The response returns the same trace ID with this server's span ID. Without `X-Correlation-ID`, the trace ID becomes the correlation ID, so logs and traces share one ID. `Server-Timing` reports the time spent in the process. |
| Security headers | Every response sends a Content Security Policy that permits only same-origin scripts and workers, plus `nosniff`, `X-Frame-Options: DENY`, a referrer policy, cross-origin isolation headers, and a permissions policy. HSTS is added in production. |
| HTTP timeouts | The server bounds header receipt (20 s), whole requests (60 s) and idle keep-alive (5 s), which limits slow-client (Slowloris) attacks. |
| WebSocket events | On `/ws`, send `{"v":1,"type":"subscribe","topic":"run"}` or choose `job` or `progress`. Use `unsubscribe` with the same topic to stop. The server acknowledges with `subscribed` or `unsubscribed`. Each `event` has a topic, ID and data. A v1 `ping` gets `pong`. Unknown commands receive `error`. Untyped messages still echo. |
| Slow readers | SSE and WebSocket connections close at a 256 KiB outbound buffer limit. The counter `slow_subscribers_dropped_total` distinguishes the transports. |
| WebSocket limits | The server accepts up to 500 sockets and closes further ones with code 1013. A client that exceeds 20 messages per second (40-message burst) is closed with 1008. Heartbeat pings every 30 s terminate sockets that stop answering. |
| Discovery | `GET /api/experiments` lists every experiment, with its track, control bounds and whether it is deterministic. `GET /api/openapi.json` serves an OpenAPI 3.1 document. Both are generated from the registry the dispatcher uses. `GET /api/v1/orders/:id` reads one order and supports `If-None-Match`. |
| Compression | Text responses of 1 KiB or more are compressed with Brotli or gzip, negotiated from `Accept-Encoding`. The 285 KB artifact catalog is sent as about 25 KB. Event streams, partial content, 304s and `no-transform` responses are not compressed. A compressed response's strong ETag becomes weak. |
| Experiment jobs | `POST /api/experiments/jobs` queues a run instead of refusing it when both slots are busy. It returns 202 with a `Location` to poll; `GET /api/experiments/jobs/:id` reports the queue position and, when done, the result. List summaries with `GET /api/experiments/jobs?limit=20` and pass `nextCursor` as `cursor` for older jobs. Optional `status` and `experimentId` filters reflect live state. Cancel queued or running work with `DELETE /api/experiments/jobs/:id` (409 once finished). Cancellation is cooperative. Shared computations continue for remaining callers. Jobs expose `progress`, `attempts` and `nextAttemptAt`. Connection refusals, network timeouts and PostgreSQL serialization failures or deadlocks get up to three jittered retries within queue limits. Experiment deadlines never retry. The queue holds 20 jobs; beyond that the API answers 429. Finished jobs are kept for 15 minutes. An `Idempotency-Key` returns the original job on resubmission. With `REDIS_URL`, all replicas share one queue and its limits: any of them can show, cancel or run a job. If a replica dies, another one runs its jobs again after `EXPERIMENT_JOBS_LEASE_MS`, so a job can run more than once but finishes once. Without a reachable Redis the job API answers 503. |
| Live events | `GET /api/experiments/events` is a Server-Sent Events stream with a `run` event for each experiment run and a `job` event for each job state change. Progress reports carry `id`, `done`, `total` and `label`, throttled to 250 ms with a final update. A reconnecting `EventSource` sends the opaque `Last-Event-ID` and receives missed events still in the buffer. On `reset`, refresh history and job snapshots because the server restarted or the cursor expired. Streams end when the server starts draining. With `REDIS_URL`, replicas share their events through a capped Redis stream, so a client can resume on any of them. While Redis is down, each replica sends only its own events. |
| Live SLO | `GET /api/v1/slo` reports availability and error-budget burn rate over 5 minutes, 30 minutes, 1 hour and 6 hours against a 99.9% objective. It also reports whether the fast-burn (14.4×) and slow-burn (6×) paging conditions hold. Only 5xx responses spend the budget. |
| Trace export | Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `JAEGER_ENDPOINT`, as `docker compose` does) to send a server span for every request, a child span for every experiment, and a client span for each PostgreSQL statement and Redis command inside a request (up to 200), to an OpenTelemetry collector over OTLP/HTTP. Database spans name the operation and table, never the statement, a value or a Redis key. Spans continue the caller's trace. A bounded queue drops spans rather than slow requests when the collector is down, and shutdown flushes what is queued. |
| Access logs | Each request produces one JSON log line with method, route, status, duration, client, correlation ID and trace ID. Requests slower than 1 s log at `warn` and 5xx responses at `error`. Passwords, tokens, cookies and authorization headers are redacted from every log line. |
| Secret checks | In production the server refuses to start if `JWT_SECRET` is shorter than 32 characters or looks like a placeholder, such as the value in `k8s/overlays/local/secret.yaml`. |
| Metrics | `/metrics` adds `http_requests_rejected_total{reason}`, `experiment_runs_total{experiment,outcome,cache}`, `experiment_duration_seconds`, `ws_connections_active`, `ws_events_total{event}` `event_loop_lag_ms`, `otel_spans_total{result}`, `rate_limit_store_fallback_total`, `experiment_jobs_queued`, `event_stream_subscribers` and `slo_burn_rate{window}`. |

Configuration is read once at startup. If any value is invalid, startup stops and lists every problem. Under `NODE_ENV=test`, rate limiting and load shedding default to off so test suites can issue requests quickly.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `4000`, `127.0.0.1` | Listen address |
| `TRUST_PROXY_HOPS` | `0` (`1` on Vercel) | Proxy hops to trust for the client address. Set to `1` behind one ingress or load balancer. |
| `AUTH_MODE` | `off` | `optional` lets anonymous callers read and run labs, and asks for an API key for operational detail. `required` asks for a key for everything except health probes, the API description and the pages themselves. |
| `API_KEYS_FILE`, `API_KEYS` | unset | API key records (hashes only), as a file or as JSON in the variable. A record may have its own `rateLimit`: `{ "burst": 600, "refillPerSecond": 100 }`. |
| `AUDIT_LOG_ENABLED`, `AUDIT_LOG_FILE` | on (off in tests), unset | Security events, written to standard output or to this file |
| `SECURITY_CONTACT` | [Private reporting form](https://github.com/zznam/modern-backend-lab/security/advisories/new) | Contact in `/.well-known/security.txt`: an `https://`, `mailto:` or `tel:` address |
| `METRICS_TOKEN`, `METRICS_TOKEN_FILE` | unset | A token of 32 or more random characters that may read `/metrics` and other operational detail |
| `ALLOWED_ORIGINS` | unset | Other websites, separated by commas, whose pages may open `/ws` |
| `RATE_LIMIT_ENABLED`, `RATE_LIMIT_BURST`, `RATE_LIMIT_REFILL_PER_SECOND`, `RATE_LIMIT_MAX_CLIENTS` | on, `120`, `20`, `10000` | Token bucket per API key, or per client address (per /64 network for IPv6). Running or queuing a lab takes 5 tokens, a sweep 10, any other API request 1. |
| `LOAD_SHEDDING_ENABLED`, `LOAD_SHEDDING_MAX_LAG_MS` | on (off on Vercel and in tests), `250` | Event-loop delay threshold |
| `HTTP_HEADERS_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS`, `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `20000`, `60000`, `5000` | Slow-client bounds |
| `IDEMPOTENCY_TTL_HOURS` | `24` | How long PostgreSQL remembers an order's `Idempotency-Key` (1–720) |
| `ORDERS_MAX_STORED` | `50000` | Order capacity including 10,000 seeded records (range 10,000–1,000,000) |
| `EXPERIMENTS_MAX_CONCURRENT`, `EXPERIMENT_TIMEOUT_MS` | `2`, `30000` | Experiment admission and deadline |
| `EXPERIMENT_CACHE_ENTRIES`, `EXPERIMENT_HISTORY_SIZE` | `500`, `200` | Result cache and history sizes |
| `WS_MAX_PER_CLIENT`, `EVENT_STREAM_MAX_PER_CLIENT` | `10`, `5` | WebSockets and event streams that one client may hold open, counted in each process |
| `WS_MAX_CONNECTIONS`, `WS_HEARTBEAT_MS`, `WS_MESSAGES_PER_SECOND`, `WS_MESSAGE_BURST` | `500`, `30000`, `20`, `40` | WebSocket limits |
| `HSTS_ENABLED` | on in production | Send `Strict-Transport-Security` |
| `RATE_LIMIT_STORE` | `redis` when `REDIS_URL` is set, else `memory` | Where token buckets live |
| `PG_POOL_MAX`, `PG_CONNECT_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` | `10`, `3000`, `3000` | PostgreSQL connections per process (at least 2) and time limits |
| `REDIS_KEY_PREFIX` | empty | Put before every Redis key, so environments can share a server. Changing it leaves the old keys behind. |
| `COMPRESSION_ENABLED`, `COMPRESSION_THRESHOLD_BYTES` | on, `1024` | Response compression |
| `ACCESS_LOG_ENABLED`, `SLOW_REQUEST_MS` | on (off in tests), `1000` | Per-request logs |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `JAEGER_ENDPOINT` | unset | Trace collector, checked in this order |
| `OTEL_TRACES_SAMPLER_ARG` | `1` | Fraction of new traces to sample, from 0 to 1. Incoming decisions take precedence. Local roots returning 5xx are always retained. |
| `OTEL_SERVICE_NAME`, `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BSP_SCHEDULE_DELAY` | `modern-backend-lab`, `2048`, `512`, `5000` | Span batching |
| `SLO_LATENCY_MS` | `300` | 99.9% of eligible API responses should finish below this duration. Excludes probes, experiment runs and event streams. The SLO snapshot reports `observedSince` for this process. |
| `PROFILE_DIR` | `/tmp` | Existing writable absolute directory for [CPU profiles](docs/runbooks/cpu-profile.md) |
| `SLO_TARGET_BASIS_POINTS` | `9990` | Availability objective (99.9%) |
| `EXPERIMENT_JOBS_LEASE_MS` | `15000` | With `REDIS_URL`: how long a job stays with a replica that has stopped responding (1000–600000) |
| `EXPERIMENT_JOBS_MAX_PER_CLIENT` | `5` | Waiting jobs per rate-limit client. Dispatch rotates among clients. |
| `EXPERIMENT_JOBS_MAX_QUEUED`, `EXPERIMENT_JOBS_MAX_STORED`, `EXPERIMENT_JOBS_TTL_MS` | `20`, `500`, `900000` | Job queue limits |
| `EVENT_STREAM_MAX_SUBSCRIBERS`, `EVENT_STREAM_HEARTBEAT_MS` | `100`, `15000` | Event stream limits |

```sh
curl -s 'http://localhost:4000/api/experiments/replication-quorums/result?readQuorum=2&writeQuorum=2' -i | grep -iE 'etag|x-cache|cache-control'
curl -s http://localhost:4000/api/v1/nope -H 'Accept: application/problem+json'
```

### Operating it

- **Audit log.** Refused keys, missing scopes, exceeded limits and refused connections each write one JSON line with `"log":"audit"`. A client over its rate limit is logged once a minute. Each line holds the hash of the one before, so `npm run audit:verify -- <file>` finds a removed or edited line and names it. It cannot tell if the newest lines were cut off, or if someone rewrote the whole file: for that, keep the last hash it prints somewhere else. Give each process its own `AUDIT_LOG_FILE`.
- **Threat model.** [docs/threat-model.md](docs/threat-model.md) lists the attacks considered, the test that covers each one, and the known gaps. Report problems as [SECURITY.md](SECURITY.md) says.
- **Policy violations.** Browsers report content that the Content Security Policy blocked to `/api/csp-reports`. The server counts reports in `csp_violations_total{directive}` and logs the blocked address without its query. Anyone can send a report, so treat the count as a hint.
- **Operational detail.** In production, anonymous callers of `/api/v1/health` and `/api/v1/ready` see only statuses and load, `/api/v1/slo` leaves out trace-export details, and `/metrics` answers 401. Give Prometheus `METRICS_TOKEN` (see [`prometheus.yml`](infra/prometheus/prometheus.yml)), or an API key with the `operate` scope. `docker compose` creates a random token by itself. In development everything stays open.
- **API keys.** `npm run keys -- create ci --scopes read,run` prints a new key once and adds its hash to `api-keys.json`. Start the server with `AUTH_MODE=optional API_KEYS_FILE=api-keys.json`, and send `Authorization: Bearer <key>`. The scopes are `read`, `run` and `operate`. `/api/openapi.json` lists the scope of every operation. `npm run keys -- revoke <id>` withdraws a key; restart the server to apply it. The browser pages send no key, so with `required` they load but cannot run anything.
- **Trace exemplars.** Request `/metrics` with `Accept: application/openmetrics-text` to see a recent `trace_id` on HTTP duration buckets. Trace IDs are exemplars and do not create new time series. A trace may be unavailable if export is disabled. Plain Prometheus scrapes remain the default.
- **Alerting.** [`infra/prometheus/alerts.yml`](infra/prometheus/alerts.yml) defines multiwindow SLO burn-rate alerts, plus alerts for load shedding, event-loop lag, rate-limit surges, experiment timeouts, job backlog, Redis fallback and trace-export failure. `docker compose up` loads them into Prometheus. Each alert has a firing and a quiet case in [`alerts.test.yml`](infra/prometheus/alerts.test.yml): `promtool test rules alerts.test.yml`.
- **Kubernetes.** The Deployment runs as a non-root user with a read-only root filesystem, no Linux capabilities and the runtime seccomp profile. It has no service account token, a startup probe, and a 5-second `preStop` pause so endpoints are removed before draining. Replicas are spread across nodes and zones. [`k8s/base/policies.yaml`](k8s/base/policies.yaml) adds a PodDisruptionBudget and a default-deny NetworkPolicy. Follow the [overlay instructions](k8s/README.md) to render local or production manifests. Production requires an external Secret and a digest-pinned image.
- **CI.** Every pull request that changes more than documentation runs the typecheck, the test suite against live PostgreSQL and Redis, and the desktop browser tests. Changes to the image, dependencies, `k8s/` or `infra/` also validate the manifests (kubeconform), check and unit-test the alert rules (promtool), and build the image. CI then starts the image as Kubernetes would (read-only, no capabilities) and checks readiness, compression and security headers, a clean `SIGTERM` exit, and refusal of a placeholder secret. Finally it scans the image for fixable critical CVEs (Trivy). `main` runs all of this plus the mobile browser tests; when several merges land together, only the newest waiting run is kept. CodeQL scans the JavaScript/TypeScript, Python, Go and workflow code every night. Dependabot proposes grouped weekly updates for npm, Actions, Docker and Go.

---

## 🧭 Syllabus & Concept Mapping

| Pillar | Core Topic | Live Runnable Lab | Implementation File |
| :--- | :--- | :--- | :--- |
| **1. Runtime & Systems** | Event Loop Phases & Microtasks | Observed event-loop phase trace | [`event-loop-demo.ts`](src/01-runtime-systems/event-loop/event-loop-demo.ts) |
| | Worker Threads vs CPU Lag | Event loop stall vs Worker pool | [`worker-pool.ts`](src/01-runtime-systems/worker-threads/worker-pool.ts) |
| | V8 Heap & Memory Leak Debugger | Live closure/emitter leak & GC detector | [`memory-leak-lab.ts`](src/01-runtime-systems/memory-gc/memory-leak-lab.ts) |
| | Data Structures (LRU, Ring, Heap, Bloom, Trie) | O(1) eviction, circular buffer, min-heap | [`data-structures.ts`](src/01-runtime-systems/data-structures/data-structures.ts) |
| | Networking (TCP/UDP, Handshake, Nagle) | Low-level sockets & TCP_NODELAY | [`tcp-udp-server.ts`](src/01-runtime-systems/networking/tcp-udp-server.ts) |
| | DNS Resolution & TTL | Hierarchy trace & cache invalidation | [`dns-resolver.ts`](src/01-runtime-systems/networking/dns-resolver.ts) |
| | TLS 1.2 vs 1.3 & ECDHE PFS | Ephemeral Diffie-Hellman key exchange | [`tls-handshake.ts`](src/01-runtime-systems/networking/tls-handshake.ts) |
| | L4 vs L7 Proxies & Load Balancers | Round Robin, Least Conns, IP Hash | [`proxy-load-balancer.ts`](src/01-runtime-systems/networking/proxy-load-balancer.ts) |
| | Protocol Showdown | HTTP/1.1 vs HTTP/2 vs HTTP/3 vs WS vs gRPC | [`protocol-showdown.ts`](src/01-runtime-systems/protocols/protocol-showdown.ts) |
| | OS Context Switching & epoll/kqueue | Green threads vs OS threads, file locks | [`process-vs-thread.ts`](src/01-runtime-systems/os-fundamentals/process-vs-thread.ts) |
| | Go Companion Concurrency | 100,000 parked goroutines; stack memory measurement | [`concurrency_bench.go`](src/companion-go/concurrency_bench.go) |
| | Live Server Troubleshooting | Bash script for CPU, FD leaks & zombie check | [`live-troubleshoot.sh`](src/scripts/live-troubleshoot.sh) |
| **2. APIs, Security & DBs** | RESTful Standards & Pagination | Keyset Cursor vs Offset benchmark | [`rest-controller.ts`](src/02-api-security-db/rest-standards/rest-controller.ts) |
| | Payment Idempotency Engine | Atomic locking & response cache replay | [`idempotency.ts`](src/02-api-security-db/rest-standards/idempotency.ts) |
| | GraphQL N+1 Problem & DataLoader | 9 DB queries reduced to 2 batched queries | [`graphql-engine.ts`](src/02-api-security-db/graphql-grpc/graphql-engine.ts) |
| | gRPC & Protocol Buffers | Binary wire encoding vs JSON benchmark | [`grpc-service.ts`](src/02-api-security-db/graphql-grpc/grpc-service.ts) |
| | Auth: Sessions vs JWT Rotation | Replay attack compromise detection | [`auth-service.ts`](src/02-api-security-db/auth-security/auth-service.ts) |
| | Authorization: RBAC vs ABAC | Contextual policy evaluation engine | [`access-control.ts`](src/02-api-security-db/auth-security/access-control.ts) |
| | OWASP Top 10 Mitigations | SQLi, NoSQLi, SSRF, IDOR, AES-GCM, bcrypt | [`owasp-lab.ts`](src/02-api-security-db/owasp-security/owasp-lab.ts) |
| | ACID Properties & Isolation Anomalies | Dirty, Non-repeatable & Phantom reads | [`acid-transactions.ts`](src/02-api-security-db/rdbms-acid/acid-transactions.ts) |
| | Concurrency Race Conditions | No Lock (Lost Update) vs Pessimistic vs Optimistic | [`locking-strategies.ts`](src/02-api-security-db/rdbms-acid/locking-strategies.ts) |
| | Database Performance Tuning | B-Tree/GIN indexes & HikariCP pool formula | [`index-tuning.ts`](src/02-api-security-db/db-tuning/index-tuning.ts) |
| | Polyglot Persistence & Dual-Mode Adapters | Live PostgreSQL (`pg`) & Redis (`ioredis`) + in-memory fallback | [`polyglot-manager.ts`](src/02-api-security-db/polyglot-storage/polyglot-manager.ts), [`dual-mode-adapters.ts`](src/02-api-security-db/adapters/dual-mode-adapters.ts) |
| **3. Architecture & Distributed** | Clean / Hexagonal Architecture & DDD | Aggregates, Value Objects, Ports & DI | [`clean-architecture.ts`](src/03-architecture-distributed/clean-architecture/clean-architecture.ts) |
| | System Patterns Trade-Offs | Monolith vs Modular Monolith vs Microservices | [`architecture-comparison.ts`](src/03-architecture-distributed/system-patterns/architecture-comparison.ts) |
| | Event-Driven Message Broker | ACK/NACK, retry queues, DLQ & Dedup | [`message-broker.ts`](src/03-architecture-distributed/event-driven-broker/message-broker.ts) |
| | Transactional Outbox Pattern | Atomic DB write + event relay (Dual-write fix) | [`outbox-pattern.ts`](src/03-architecture-distributed/distributed-tx/outbox-pattern.ts) |
| | Saga Pattern Orchestrator | Forward execution & reverse compensation | [`saga-pattern.ts`](src/03-architecture-distributed/distributed-tx/saga-pattern.ts) |
| | Cache Stampede (Thundering Herd) | Singleflight Mutex vs Uncontrolled Stampede | [`caching-engine.ts`](src/03-architecture-distributed/caching-strategies/caching-engine.ts) |
| | CAP Theorem Split-Brain Simulation | CP (Consistency Quorum) vs AP (Divergence) | [`cap-theorem.ts`](src/03-architecture-distributed/distributed-theory/cap-theorem.ts) |
| | Eventual Consistency | Vector Clocks causality & PN-Counter CRDT | [`eventual-consistency.ts`](src/03-architecture-distributed/distributed-theory/eventual-consistency.ts) |
| | Consistent Hashing Ring | Virtual Nodes ring vs Modulo reshuffling | [`consistent-hashing.ts`](src/03-architecture-distributed/distributed-theory/consistent-hashing.ts) |
| **4. DevOps & Observability** | Rate Limiting Algorithms | Token Bucket burst vs Sliding Window Counter | [`rate-limiter.ts`](src/04-devops-reliability/resilience/rate-limiter.ts) |
| | Circuit Breaker & Fallbacks | State Machine (CLOSED -> OPEN -> HALF_OPEN) | [`circuit-breaker.ts`](src/04-devops-reliability/resilience/circuit-breaker.ts) |
| | Retries with Full Jitter | Eliminating synchronized retry storms | [`retry-backoff.ts`](src/04-devops-reliability/resilience/retry-backoff.ts) |
| | Graceful Shutdown Coordinator | SIGTERM draining & teardown hooks | [`graceful-shutdown.ts`](src/04-devops-reliability/resilience/graceful-shutdown.ts) |
| | Structured JSON Logging | Pino logger with Correlation ID propagation | [`logger.ts`](src/04-devops-reliability/observability/logger.ts) |
| | Prometheus RED Metrics | Counter, Histogram (p95/p99) & `/metrics` | [`metrics.ts`](src/04-devops-reliability/observability/metrics.ts) |
| | Distributed Tracing (OTel / Jaeger) | W3C `traceparent` & waterfall span spans | [`tracer.ts`](src/04-devops-reliability/observability/tracer.ts) |
| | Contract Testing & Load Stressing | Consumer-driven verification & Autocannon load | [`contract-testing.ts`](src/04-devops-reliability/testing/contract-testing.ts) |
| | Containerization & K8s | Multi-stage Dockerfile, Compose & K8s HPA | [`Dockerfile`](Dockerfile), [`k8s/`](k8s/) |
| | CI/CD Progressive Delivery | 10% canary in disposable kind, evaluated with Prometheus | [`kind.yml`](.github/workflows/kind.yml) |
| **5. Advanced Systems** | Consensus, Quorum Loss & Log Repair | Partition an old leader, elect a majority, repair the log | [`consensus.ts`](src/05-advanced-systems/consensus.ts) |
| | Lease Expiry & Fencing Tokens | Reject a paused stale owner at the protected resource | [`fencing.ts`](src/05-advanced-systems/fencing.ts) |
| | Event Sourcing & CQRS | Version conflicts, projection lag, replay & deduplication | [`event-sourcing.ts`](src/05-advanced-systems/event-sourcing.ts) |
| | MVCC & Snapshot Write Skew | Cross-row invariant violation vs read-set validation | [`snapshot-isolation.ts`](src/05-advanced-systems/snapshot-isolation.ts) |
| | Backpressure & Load Shedding | Compare unbounded, cooperative, and rejecting queues | [`backpressure.ts`](src/05-advanced-systems/backpressure.ts) |
| | SLO Error Budgets & Burn Rates | Evaluate both 1-hour and 5-minute fast-burn windows | [`slo-burn.ts`](src/05-advanced-systems/slo-burn.ts) |
| | Replication Quorums & Read Repair | Trade read/write availability against quorum overlap and stale observations | [`replication-quorums.ts`](src/05-advanced-systems/replication-quorums.ts) |
| | LSM Trees, Tombstones & Compaction | Trace flushes, versioned lookups, deletion markers, and compaction work | [`lsm-compaction.ts`](src/05-advanced-systems/lsm-compaction.ts) |
| | Two-Phase Commit & Recovery | Inspect prepared participants, coordinator crashes, and durable decision replay | [`two-phase-commit.ts`](src/05-advanced-systems/two-phase-commit.ts) |
| | WAL Durability & Group Commit | Per-write fsync vs group commit vs asynchronous commit: throughput, latency, lost writes | [`wal-durability.ts`](src/05-advanced-systems/wal-durability.ts) |
| | Cache Eviction Under Skew | LRU, LFU and FIFO hit rates on a Zipf workload across cache sizes | [`cache-eviction.ts`](src/05-advanced-systems/cache-eviction.ts) |
| | Queueing & Connection Pool Sizing | Little's law and Erlang C: utilization, waiting probability, and pool size | [`pool-queueing.ts`](src/05-advanced-systems/pool-queueing.ts) |
| | Tail Latency & Hedged Requests | Delayed duplicates cut p99 at the cost of extra load | [`hedged-requests.ts`](src/05-advanced-systems/hedged-requests.ts) |
| | TCP Congestion Control | Slow start, additive increase, and fast recovery versus timeout after one loss | [`tcp-congestion.ts`](src/05-advanced-systems/tcp-congestion.ts) |
| | Merkle Trees & Anti-Entropy | Locate divergent key ranges with hash comparisons and repair missed writes | [`merkle-anti-entropy.ts`](src/05-advanced-systems/merkle-anti-entropy.ts) |
| | Event-Time Windows & Watermarks | Follow out-of-order events, late updates, cleanup, and side output | [`stream-watermarks.ts`](src/05-advanced-systems/stream-watermarks.ts) |

---

## ⚡ Quick Start

### 1. Launch the Interactive Web Dashboard
Install dependencies with Node.js 22.12+, 24, or 26+ (Node.js 22 LTS recommended), then start the dashboard:
```bash
npm ci
npm start
```
Then visit: **`http://localhost:4000`**. No external services are required: the lab uses in-memory adapters when database URLs are absent.

When all experiment slots are busy the dashboard queues the run automatically. Reload the same tab to resume waiting. Cancel run requests cancellation and awards no progress. Only the pending job ID and topic are saved in session storage.

The dashboard lists every runnable topic; see [how to add a lab](docs/adding-a-lab.md). Search by concept (for example, `raft`, `write skew`, or `watermarks`), filter by difficulty or completion, or choose a guided path: **Backend foundations**, **Distributed correctness**, **Production reliability**, or **Advanced data systems**. Every topic includes a learning objective, prerequisites, mechanics, production considerations, and a practice prompt. The advanced topics also include adjustable parameters, summary metrics, execution traces, and primary references.

The four new data-systems labs include **scenario presets** that populate the controls and explain what to look for before you run. Run an advanced lab twice to compare the previous and current parameters and metrics. Comparisons keep successful runs for each topic in memory during the current page session; reloading clears them.

Use **Cancel run** to stop waiting for an experiment. Requests also time out after 30 seconds, restoring the Run button. Canceled, timed-out, and failed requests never earn progress; the server may still be finishing a canceled experiment. Errors appear directly in the results area so you can retry when ready.

Use **Mark complete** to track learning explicitly, **Next topic** to follow the chosen path, and **Copy topic link** to share a URL such as `http://localhost:4000/#consensus-quorum`. Completion, the selected path, and the last viewed topic are saved in browser local storage; a valid URL fragment takes precedence on load. Storage failures fall back to session-only progress. No learning history is sent to the server.

Open **Learning journey** in the header (or `/#journey`) for:

- **XP and levels:** 20 XP for the first successful run of each lab and 50 XP per marked completion, with a new level every 250 XP. Undoing completion removes its XP; toggles and repeated runs cannot duplicate rewards.
- **Daily quests:** choose a goal of 1, 3, or 5 distinct successful labs. Repeating the same lab on the same day counts once; revisiting it on another day counts toward that day's goal.
- **Streaks and activity:** switch between 7-day and 28-day activity views, see daily distinct-lab totals and personal bests (longest streak, active days, busiest day), plus a consecutive active-day count using the device's local calendar. Yesterday's streak remains available until the end of today. Failed or canceled runs do not count.
- **Path quests:** see all four guided paths, continue at the first unfinished lab, or revisit a completed path. Starting a quest clears conflicting search and difficulty filters.
- **Weekly missions:** run five distinct labs (+60 XP), practice on three distinct days (+80 XP), or run a lab at each difficulty level (+100 XP). Claim each eligible reward once during its local Monday–Sunday week. Progress resets on Monday; claimed bonuses remain earned. Missions suggest a relevant lab, and the habit mission tells you when to return tomorrow.
- **Scenario challenges:** accept one of three three-lab scenarios: **Weather the traffic spike**, **Protect the order**, or **Guard the API**. Successful runs after acceptance advance the active challenge in any order; repeated steps count once. Switch or pause without losing steps, resume at the next unfinished lab, and claim **120 XP once per challenge**. A tracker follows you into the lab. Revisit finished challenges without duplicating rewards.
- **Practice review:** revisit labs after **3, 7, or 14 local calendar days** since their last successful run. The queue shows the five oldest due labs and the total due count; finishing a review reschedules that lab. Reviews support daily goals and streaks without duplicating first-run XP. Earlier completions or runs without a recorded date are not scheduled.
- **Achievement showcase:** feature any earned badge at the top of your journey, replace it, or unpin it. Your selection survives reloads. If you undo the completion needed for that badge, it stays hidden until earned again. Section shortcuts let you jump to challenges, review, weekly missions, and achievements while keeping the journey URL.
- **Skill tracks:** see explored and completed counts for foundations, applied engineering, and advanced systems. Continue at the first unfinished lab, with conflicting filters cleared, or revisit a completed track.
- **Achievements:** ten milestones with earned/locked filters and visible requirements. New milestones reward a three-day best streak, a weekly claim, exploring all difficulty levels, and five advanced completions. Completion-based badges reflect current progress, including undo; historical streak and claim badges remain earned.
- **Quest hub:** six tabs add [56 documented gamification features](docs/GAMIFICATION.md), with 13 campaigns, one knowledge check per lab, daily featured labs, focus sprints, eight claimable milestones, and seven cosmetic rewards. Personalize a profile, earn coins, organize favorites and a practice queue, rate confidence, write searchable reflections, and inspect mastery, weekly goals, and monthly activity. The lab toolbar opens the current topic's notebook and shows active campaign/sprint progress. Successful runs advance the queue; failed or abandoned requests never advance quests.

**Copy settings link** shares the selected lab’s numeric controls in the URL fragment. For example, `/#lsm-compaction?memtableLimit=2&compaction=0` opens with compaction disabled. Recipients can review settings before selecting Run. Invalid or repeated settings restore the lab defaults. **Copy topic link** always opens the default example.

Journey and quest progress share the existing browser-local learning record. Earlier completions automatically count toward XP; historical runs and dates are not invented. The original journey stores topic IDs, activity dates, preferences, and reward claims. Quest data also includes your optional alias, notes, confidence, queue, and cosmetics. No learning history or reflections are sent to a server. The separate Study studio stores successful experiment results locally when history capture is enabled. A blocked or full local store falls back to session-only progress. Date-based goals refresh when the tab regains focus and once a minute while visible.

Use **Quest hub → Progress** to download a JSON backup or merge a supported backup of up to 200 KB. Backups include both journey progress and private reflections; keep them somewhere you trust. Resetting the quest hub requires a second confirmation and clears its profile, notes, and rewards while retaining the original journey's runs, completions, and bonuses. Rewards are derived from distinct learning actions and cannot be duplicated by repeat clicks or importing the same backup twice. These are personal learning records, not verified proficiency scores or a competitive leaderboard.

### Study studio — 120 additional MVP capabilities

Open **Study studio** in the header or visit `/studio.html`. The workspace adds persistent experiment history and comparisons, reusable scenarios, an evidence notebook, scheduled flashcards, dated learning plans, resumable practice exams, a searchable reference library, a code shelf, structured architecture decisions, and local analytics and preferences. See the [120-capability acceptance inventory](docs/study-studio-features.md) for the exact scope and test coverage.

In **Practice exams**, choose **Submit exam** to review unanswered and flagged questions before confirming. Select a question to go back to it, or clear an answer to leave it unanswered. Timed exams keep counting down during review.

Every page follows the system's light or dark setting. The **Theme** menu overrides it on all pages, and is the same setting as in Studio → Settings. Colors live only in `public/theme.css`; `tests/theme.test.ts` fails if another style sheet contains one.

Successful runs are captured locally by default. Studio → Settings lets you disable capture or choose 25, 50, or 100 retained runs, including pins. Saved scenarios load settings into the original lab for review and never auto-run. Full backups and collection exports are available; imports show a preview and offer merge or replacement. Studio data uses its own browser-local record and never leaves the browser. Resetting it retains the original learning journey and quest progress.

The studio browser suite runs on desktop and mobile: `npm run test:e2e -- tests/e2e/studio.spec.js`. Its logic and DOM checks are included in `npm run check`.

The server binds to `127.0.0.1` by default. Set `HOST=0.0.0.0` explicitly for containers or access from another device. `PORT` defaults to `4000`. The Docker image sets `HOST` automatically.

This is a local teaching lab with intentionally vulnerable examples and expensive experiments, without application authentication. Use a trusted development environment. Sessions, run history and simulations live in process memory, so replicas do not share them. Orders are shared only with `DATABASE_URL`, and jobs, live events and cached results only with `REDIS_URL`.

For a compiled production-dependency smoke run:
```bash
npm run build
npm run start:prod
```
`npm start` uses the development TypeScript runner; `start:prod` uses compiled JavaScript. HTTP load testing is optional and its tool is loaded only by `npm run bench:load`, so it is not required by the production server.

### 2. Interactive Terminal CLI Runner
You can run any experiment or benchmark headless directly from your terminal:
```bash
# Interactive menu:
npm run lab

# List every registered lab, then run by ID with validated controls.
npm run lab -- --list
npm run lab -- --list --track 5 --search quorum
npm run lab -- replication-quorums --help
# Validate supplied parameters without running a lab or connecting to its services.
npm run --silent lab -- replication-quorums --param readQuorum=2 --check --json
npm run --silent lab -- replication-quorums --param readQuorum=2 --json

# Original menu numbers remain available:
npm run lab 6    # Concurrency Race Condition (No Lock vs Pessimistic vs Optimistic)
npm run lab 9    # Cache Stampede Singleflight Benchmark
npm run lab 10   # Saga Distributed Transaction Rollback Simulation
npm run lab 11   # Consistent Hashing vs Modulo Reshuffle
npm run lab 12   # In-Process Stress Test (RPS & p95/p99 Latency)
npm run lab 13   # OpenTelemetry Distributed Trace Generation
npm run lab 14   # Consensus, Quorum Loss & Log Repair
npm run lab 15   # Lease Expiry & Fencing Tokens
npm run lab 16   # Event Sourcing, CQRS & Projection Replay
npm run lab 17   # Snapshot Isolation & Write Skew
npm run lab 18   # Backpressure & Load Shedding
npm run lab 19   # SLO Error Budgets & Multiwindow Burn Rates
npm run lab 20   # Replication Quorums & Read Repair
npm run lab 21   # LSM Trees, Tombstones & Compaction
npm run lab 22   # Two-Phase Commit & Coordinator Recovery
npm run lab 23   # Event-Time Windows, Watermarks & Late Data
npm run lab 24   # Merkle Tree Anti-Entropy Repair
npm run lab 25   # TCP Congestion Control: Slow Start & AIMD
npm run lab 26   # Tail Latency & Hedged Requests
npm run lab 27   # Queueing & Connection Pool Sizing
npm run lab 28   # Cache Eviction Under Skew (LRU, LFU, FIFO)
npm run lab 29   # Write-Ahead Log Durability & Group Commit
npm run lab merkle-anti-entropy   # Dashboard lab ids work too (case-insensitive)
```

Use repeated `--param name=value` arguments. Pass structured contexts as quoted JSON. Use `--silent` with npm to leave stdout clean for JSON consumers. Invalid input exits with code 2 and a failed experiment with code 1. As with the dashboard, storage labs can write data when database URLs are configured. Use disposable services or unset both URLs for in-memory runs.

### 3. Run the Automated Test Suite
Run the complete local validation gate (typecheck, unit/integration tests, and build):
```bash
npm run check
```

`npm run lint` runs [Oxlint](https://oxc.rs) with rules that find bugs, such as a forgotten `await` or HTML built from unescaped values. It does not check formatting. A justified exception needs a comment with the reason: `// oxlint-disable-next-line <rule> -- <reason>`.

`npm run test:coverage` measures coverage and fails when a folder drops below its number in `vitest.config.ts`. Those numbers assume that `TEST_DATABASE_URL` and `TEST_REDIS_URL` are set. `node scripts/coverage-report.mjs` then lists the least covered files.
The HTTP integration suite starts an ephemeral local server and runs every dashboard module, custom advanced scenarios, order creation/replay, input rejection, metrics, readiness, and WebSocket echo. The local DOM suite tests search, combined filters, paths, completion persistence, deep links, prerequisite navigation, keyboard tabs, result rendering, stale responses, and storage failure using Happy DOM with external resources and network requests disabled/mocked. These DOM tests do not replace visual checks in a real browser. The memory-leak module intentionally emits a `MaxListenersExceededWarning` before cleaning up its listeners.

Run the real browser E2E suite after installing Chromium once:
```bash
npx playwright install chromium
npm run test:e2e
```
Playwright builds and starts an isolated compiled server on `127.0.0.1:4179`, then exercises every lab and every scenario preset through their UI and real HTTP API. Desktop and mobile flows cover filters, keyboard navigation, completion persistence, campaign and sprint rewards, quizzes, private notes, backup download/import, failure recovery, and narrow layouts. A browser WebSocket test checks the `/ws` upgrade, welcome message, JSON acknowledgement, and connection cleanup. Cancellation and timeout tests deliberately delay a response to verify that abandoned runs earn no progress and can be retried. External font requests are blocked so unavailable font services cannot break local tests. Each test gets fresh browser storage; database URLs are cleared for these simulator-based tests. The live PostgreSQL and Redis tests below validate real storage separately.

The browser suite also scans every page, dialog and lab result with [axe](https://github.com/dequelabs/axe-core), at desktop and mobile widths. A serious or critical finding fails the test. Accept one only by adding it to `EXCEPTIONS` in [`accessibility.js`](tests/e2e/accessibility.js) with a reason.

Use `PLAYWRIGHT_CHANNEL=chrome npm run test:e2e` to test with installed Google Chrome, or `E2E_PORT=4180 npm run test:e2e` if the default port is occupied. The runner refuses to reuse an existing server. Run `npm run check && npm run test:e2e` for both validation gates. Inspect the HTML report with `npm run test:e2e:report`; failing tests retain screenshots and traces under `test-results/`. CI runs the same desktop/mobile Chromium suite and uploads its report.

To run the same suite against a deployed teaching lab, provide its HTTPS origin:
```bash
E2E_BASE_URL=https://modern-backend-lab.vercel.app PLAYWRIGHT_CHANNEL=chrome npm run test:e2e
```
Remote mode does not build or start a local server. Before running any experiments, it checks `/api/v1/ready` and requires both adapters to use ready in-memory simulators; it refuses deployments connected to real PostgreSQL or Redis stores. The suite runs experiments serially and uses fresh browser contexts, but it can change the deployment's transient simulator state. Use only a teaching deployment you own. The URL must contain no credentials, path, query, or fragment. Remote reports are written to `playwright-report-live/` and traces to `test-results-live/`; view the report with `npx playwright show-report playwright-report-live`. Local runs use separate artifact directories.

Run the same live suite in local Docker without installing browsers on the host:
```bash
npm run test:e2e:live:docker
```
This builds `Dockerfile.e2e` with the locked Playwright version and defaults to the public production alias. Set `E2E_BASE_URL` to override it. Only the two report directories are mounted; dependencies and test files live in the image.

Production verification runs automatically from Vercel's `vercel.deployment.promoted` repository dispatch event, covering automatic releases, redeployments, and manual promotions. The [production workflow](.github/workflows/production-e2e.yml) validates the project, production environment, immutable deployment URL, and commit ancestry on `main` before dispatching browser tests to the dedicated **local Docker ARM64 runner**. Each promotion queues its own run; newer deployments do not cancel older verification. The runner checks out the deployed SHA and tests its immutable URL, so moving the public alias cannot change which release is tested. Readiness exposes only the deployment ID and commit SHA, which the suite verifies before and after testing.

The GitHub `production-e2e` environment allows only `main` and stores `VERCEL_AUTOMATION_BYPASS_SECRET` as an encrypted environment secret. It grants access to this Vercel project's protected deployments, and is passed only to the browser-test step. Each browser context receives a scoped bypass cookie through one request that cannot follow redirects; credentials are never added to third-party requests. Traces are disabled for protected runs because they can contain authentication data; HTML reports and failure screenshots remain available as Actions artifacts for 14 days. Deployment Protection stays enabled. The existing public-alias command needs no credential.

Failed production E2E runs trigger a separate GitHub-hosted notification workflow. It creates a GitHub issue that includes the failed attempt and its downloadable HTML report/screenshots. If setup or runner failure prevents a report, the issue explains that and links the logs. Notifications are deduplicated per run attempt, including closed issues. The issues do not assign or mention anyone, so check the open issues for failures. Watch the repository's issues on GitHub to be notified of new ones.

A [watchdog](.github/workflows/production-e2e-watch.yml) runs twice an hour on a GitHub-hosted runner and covers checks that never ran. It opens one issue per outage when a run has waited more than 30 minutes, when a run was cancelled with no later pass, or when the newest commit on `main` has started no run after an hour. When the newest run passes, it closes that issue and any older failure issues. GitHub disables scheduled workflows in public repositories after 60 days without activity; re-enable it from the Actions tab.

See [local runner operations](ops/local-runner/README.md) to start, inspect, stop, remove, or rebuild the runner. **Docker Desktop and this computer must stay running for production checks to execute**; otherwise GitHub queues them. A manual rerun is available in Actions → Production deployment E2E with the immutable URL, deployment ID, and full commit SHA. Vercel's Git provider setting `disableRepositoryDispatchEvents` must remain `false`. When updating Playwright, update and rebuild both Docker images to match the lockfile before new checks run.

To include real PostgreSQL rollback, missing-account, and concurrent-transfer tests, provide a **disposable** test database (the tests reset the two seeded lab accounts):
```bash
TEST_DATABASE_URL=postgresql://lab_user:lab_password@localhost:5432/mastery_db npm test
```
PostgreSQL tests are skipped when `TEST_DATABASE_URL` is absent. Live Redis tests are optional too:
```bash
TEST_REDIS_URL=redis://127.0.0.1:6379 npm test
```
Use a disposable Redis instance; tests create uniquely prefixed short-lived values, locks, and a leaderboard. Both test URLs can be set together. Configured PostgreSQL and Redis failure paths also have isolated adapter tests.

CI supplies disposable PostgreSQL and Redis service containers and sets both test URLs, including the HTTP-to-live-storage readiness and recovery checks. Its dependency audit fails on high-severity findings.

To load-test an already-running local server:
```bash
npm run bench:load -- http://127.0.0.1:4000/api/v1/health
```
The external load report labels its available tail percentile as `latencyP97_5`; the in-process benchmark reports p95 and p99 from its own samples.

### 4. Run the Go Companion Concurrency Suite
Measure spawn time and stack memory with 100,000 goroutines alive at once. OS threads are discussed as context; the program does not create or measure 100,000 OS threads:
```bash
npm run bench:go
npm run compare:go
(cd src/companion-go && go vet ./... && go test -race ./... && go test -bench=. ./compare)
```

The comparison checks each prime and every token decision against the Node labs using a fixed clock. It prints machine details and one timing sample per implementation. Go uses two workers and Node runs sequentially. These timings exclude startup and compilation and cannot rank the runtimes.

### 5. Live Production Server Troubleshooting Script
Run the automated diagnostic tool to inspect CPU steal, memory pressure, open file descriptors, and socket states:
```bash
npm run troubleshoot
```

### 6. Full Container Stack (PostgreSQL, Redis, Prometheus, Grafana, Jaeger)

**Upgrading from PostgreSQL 16?** [Export and restore your data](docs/runbooks/postgres-upgrade.md) before starting this stack. PostgreSQL 19 uses a new volume. The old volume remains intact.

```bash
docker compose up -d
```
- **Web App:** `http://localhost:4000`
- **Prometheus:** `http://localhost:9090`
- **Grafana:** `http://localhost:3001` (user: `admin`, pass: `admin`)
- **Jaeger UI:** `http://localhost:16686` (receives a span for every request and experiment; the waterfall inside the observability lab is simulated)

Compose ports are published on loopback only. Compose credentials are local examples. `/api/v1/ready` reports each adapter's mode and returns 503 when PostgreSQL is configured but unreachable. Redis is optional: without it the status is `DEGRADED` with 200, rate limits apply per process, and only the live Redis labs fail. Probes within one second share a check, and a check that takes longer than a second counts as a failure. PostgreSQL migrations run before the server accepts requests. Redis connects before live operations; visiting readiness first is unnecessary.

The schema lives in [`src/storage/migrations.ts`](src/storage/migrations.ts). To change it, add a migration at the end; never edit one that has been released. Every replica runs the pending ones at startup, one replica at a time and all in one transaction, and records them in `schema_migrations`. The server refuses to start if a migration that already ran was changed or removed. To migrate before a deployment, run `DATABASE_URL=… npm run migrate`, or `node dist/storage/migrate-cli.js` in the container image.

After three failed connections in a row, PostgreSQL calls fail at once for a second, then one call tests the database again. Rejected statements and statement timeouts do not count, because they show that the database is answering. A lost Redis connection is restored in the background, at most two seconds between attempts. Until then Redis commands fail at once. A command that was cut off is not sent again, because the server may already have run it.

With no URL, each adapter uses the simulator. With `DATABASE_URL` or `REDIS_URL` configured, failed live operations return errors instead of switching to an unrelated in-memory store. PostgreSQL transfers lock both existing accounts in stable order, validate funds, and roll back simulated failures in the live transaction.

Optional environment variables:
- `DATABASE_URL`: PostgreSQL connection string; omitted for the ACID simulator.
- `REDIS_URL`: Redis connection string; omitted for the Redis simulator.
- `JWT_SECRET`: the token lab derives its ES256 signing key from this. If omitted, each run uses a new random key.
- `LOG_LEVEL`: Pino verbosity, default `info`.
- `HOST`, `PORT`: listening address and port.

Copy `.env.example` if helpful. The app does not load `.env` automatically; export variables in your shell or use `node --env-file=.env dist/server.js` after building.

Kubernetes manifests require a built image, real service addresses, generated secrets, an ingress controller, and certificate setup. The [canary checks](k8s/README.md) promote or reject the candidate inside an isolated kind cluster. Production deployment is separate.

---

## 🏛️ In-Depth Architectural Highlights

### 1. Concurrency Control: No Lock vs Pessimistic vs Optimistic
In [`locking-strategies.ts`](src/02-api-security-db/rdbms-acid/locking-strategies.ts), we simulate 30 concurrent withdrawals of $10 from an initial $1000 balance:
- **No Lock (Lost Update Anomaly):** Concurrent `Read-Modify-Write` cycles read the same initial balance and overwrite each other, causing the final balance to end at $990 instead of $700 ($290 lost!).
- **Pessimistic Locking (`SELECT ... FOR UPDATE`):** Acquires an exclusive row lock. Operations execute sequentially with 0 lost updates.
- **Optimistic Locking (`version` column):** Updates conditionally `WHERE id = ? AND version = ?`. If another transaction changed the version, it retries with exponential backoff. Provides maximum read concurrency with 0 lost updates.

### 2. Cache Stampede (Thundering Herd) & Singleflight Mutex
In [`caching-engine.ts`](src/03-architecture-distributed/caching-strategies/caching-engine.ts), when a hot cache key expires under 50 simultaneous requests:
- **Without Mutex:** All 50 requests experience a cache miss and execute 50 identical heavy database queries simultaneously.
- **With Singleflight Mutex:** The first request initiates the DB query; all other 49 concurrent requests attach to the in-flight promise, reducing database load from 50 queries down to **exactly 1 query (98% reduction)**.

### 3. Distributed Transactions: Outbox & Saga Patterns
- **Transactional Outbox ([`outbox-pattern.ts`](src/03-architecture-distributed/distributed-tx/outbox-pattern.ts)):** Solves the dual-write problem by saving the business record and the outbox event in the same atomic database transaction. Even if the message broker is temporarily offline, pending events remain available for the next relay call in this in-memory simulation. Process restarts still lose simulation state.
- **Saga Orchestrator ([`saga-pattern.ts`](src/03-architecture-distributed/distributed-tx/saga-pattern.ts)):** Manages multi-service workflows without 2-Phase Commit (2PC). When an downstream step fails (e.g., inventory reservation), the orchestrator automatically executes reverse compensating transactions (refunding payment and cancelling the order).

### 4. Distributed Systems Theory: CAP & Consistent Hashing
- **CAP Theorem ([`cap-theorem.ts`](src/03-architecture-distributed/distributed-theory/cap-theorem.ts)):** Simulates network partitions between cluster nodes. In **CP mode**, writes on partitioned nodes are rejected with 503 to maintain strong consistency. In **AP mode**, writes are accepted locally on both sides, causing divergence that requires reconciliation.
- **Consistent Hashing ([`consistent-hashing.ts`](src/03-architecture-distributed/distributed-theory/consistent-hashing.ts)):** Compares key migration when adding a node. Modulo hashing `hash(k) % N` reshuffles ~82% of all keys, whereas the Consistent Hashing Ring with 60 virtual nodes relocates only ~23% of keys (~1/N).

---

## 🛠️ Tech Stack & Prerequisites
- **Runtime:** Node.js v22 (native ESM, worker threads, asyncLocalStorage, crypto)
- **Language:** TypeScript 7.1.2 with NodeNext module resolution
- **Testing:** Vitest
- **Telemetry:** Prometheus (`prom-client`), Pino structured JSON logger, OpenTelemetry W3C tracing
- **Companion:** Go 1.22+ (Goroutines vs OS threads benchmark)
- **Containerization:** Multi-stage Dockerfile, Docker Compose, Kubernetes manifests


## API behavior and teaching boundaries

- Open **Live operations** at [operations.html](public/operations.html) to see current load, SLO windows, recent runs and live events. The page keeps the last snapshot visible during outages and refreshes on reconnect. Experiment responses still return after completion.
- `GET /api/experiments/controls` lists every numeric experiment control as `{ type: 'integer', min, max }`, generated from the table the run endpoint validates against.
- `POST /api/experiments/run` requires an `experimentId` string and optional object `params`. Numeric controls are checked on the server (up to 80,000 primes, 100 concurrent tasks, 5,000 requests/keys, or 100,000 serialization iterations). At most two experiments run concurrently; additional runs receive 429 and `Retry-After`.
- Unknown fields in order requests, history queries and experiment runs return 400 with the field name and accepted names. Experiment parameters are checked against the selected lab. A control from a different lab cannot silently change the meaning of a run.
- With `DATABASE_URL`, orders and their idempotency keys live in PostgreSQL. All replicas share them, and they survive a restart. A key and its order are saved together, and the key is kept for `IDEMPOTENCY_TTL_HOURS`. If another request with the same key is still running, a duplicate waits up to a second and then gets 409. Without a reachable database the API answers 503.
- With both `DATABASE_URL` and `REDIS_URL`, every order change also writes a message to the `outbox` table in the same transaction. A relay in each replica publishes messages to the Redis stream `outbox:orders`, in order for each order. A crash can cause a second delivery, so consumers must ignore message IDs they have handled. The included consumer does this and keeps totals per currency in `order_totals`. Watch `outbox_lag_seconds`, `outbox_pending_messages` and `outbox_published_total` at `/metrics`.
- Without `DATABASE_URL`, each process holds up to `ORDERS_MAX_STORED` orders and 10,000 idempotency records, and forgets a key after a minute. New writes requiring space in a full store receive 507. Reads, status updates and existing key replays remain available. Monitor `orders_stored` and `order_idempotency_records` at `/metrics`.
- To update an order, read `GET /api/v1/orders/:id` and send its strong ETag as `If-Match` with `PATCH /api/v1/orders/:id` and a body like `{"status":"PROCESSING"}`. Pending orders can start processing or be cancelled. Processing orders can complete or be cancelled. Other transitions return 409. A missing validator returns 428 and a stale one returns 412. Replaying a creation key still returns the original snapshot.
- `GET /api/v1/orders` accepts `limit` 1–100, a nonnegative `offset`, a valid `status`, or a base64 order-ID `cursor`. Cursor pages seek the first greater key even when filtering excludes the cursor row. The final page returns `hasMore: false` and `nextCursor: null`. Each insert appends a reference to a sorted status index, avoiding a full scan on filtered reads. Individual order lookups use the contiguous order number and verify the exact ID.
- `POST /api/v1/orders` requires a nonempty `customerName` (maximum 200 characters) and a positive integer `amountMinor` up to 999,999,999,999,999. Choose USD (default), EUR, GBP or SGD for cents, JPY or VND for whole units, or KWD for thousandths. Legacy clients may send `amount` instead, with no extra decimals. Both fields appear on reads. Use `amountMinor` for arithmetic within one currency. An optional `Idempotency-Key` replays the original response for the same payload; changed payloads receive 422. The in-memory key cache expires after 60 seconds and does not coordinate replicas.
- Request bodies and WebSocket payloads are limited to 64 KiB. API errors use JSON, correlation IDs are bounded, and unknown paths share a single Prometheus route label.
- SIGINT/SIGTERM start bounded draining, reject new HTTP work with 503, close WebSockets, and release database connections. Cleanup failures produce a nonzero exit.
- The SSRF lab performs static URL/IP checks only. A real HTTP client must validate DNS results, redirects, and the destination at connection time. The token lab revokes refresh-token families on replay; already-issued access JWTs retain their signed lifetime.
- The outbox lab simulates the pattern, and also runs it live when both PostgreSQL and Redis are configured. The broker, CAP, GraphQL batching, and tracing examples are teaching simulations. The broker requeues retries immediately; the retry-backoff module demonstrates delay calculations separately. Redis locking uses one Redis instance with ownership tokens, not the multi-node Redlock algorithm.
- Serialization compares JSON-to-UTF-8 encoding with a minimal protobuf wire encoder; it does not run a gRPC server. Worker lag is measured from timer delays and varies by hardware and scheduler.

### Advanced model boundaries and suggested experiments

The advanced labs are deterministic in-memory models with logical schedules; they do not start a consensus cluster, persist an event store, run PostgreSQL SSI, or execute real streams. The `acid-transactions` lab does run on PostgreSQL when `DATABASE_URL` is set, and the live alert rules are in [`infra/prometheus/alerts.yml`](infra/prometheus/alerts.yml). Each result includes its model boundary next to the trace.

- **Consensus:** With 5 members, change reachable voters from 2 to 3. A majority is based on fixed membership even when nodes are unavailable. This scripted Raft-inspired scenario begins with equal committed logs; it does not implement arbitrary leader elections, durable votes, or membership changes. See the [Raft paper](https://raft.github.io/raft.pdf).
- **Fencing:** Compare worker pauses of 999 and 1000 ms against a 1000 ms lease. A newer accepted token fences the stale owner; checking the token must be atomic with the resource write. See [Martin Kleppmann on distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html).
- **Event sourcing:** Query after 0–3 projected events, then inspect catch-up and duplicate replay. Checkpoints assume one ordered aggregate stream. Projection writes and checkpoints require atomic persistence in production. See [Microsoft's Event Sourcing pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing).
- **Snapshot isolation:** Compare 2 and 3 on-call doctors. Stable snapshots can still permit write skew across different rows. The comparison validates the complete read set conservatively and retries with fresh state; it is not PostgreSQL's SSI algorithm. See [PostgreSQL transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html).
- **Backpressure:** Change offered jobs, service capacity, and queue size. Admission precedes service on each of 12 ticks. Deferred demand stays upstream rather than entering a second local queue. See [Node.js stream backpressure](https://nodejs.org/en/learn/modules/backpressuring-in-streams).
- **SLOs:** With a 99.9% SLO, 2% errors produce 20× burn. Set the short-window errors to zero to suppress the fast-burn page while the long window stays elevated. The 14.4× threshold applies to a 1-hour/5-minute pair and a 30-day request-based SLO; the budget-spend estimate assumes constant request volume. Slower-burn policies remain necessary. See the [Google SRE Workbook](https://sre.google/workbook/alerting-on-slos/).
- **Replication quorums:** Compare R=1/W=1 with R=2/W=2 across three fixed replicas. Reads deliberately select stale replicas first; overlapping successful quorums reveal the latest acknowledged write in this single-writer schedule. Read repair updates only responding replicas. An unavailable write is rejected before dispatch in this model; real timed-out writes may partially apply. Quorum overlap alone does not establish linearizability under concurrency. See [Cassandra's Dynamo architecture](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html).
- **LSM compaction:** Toggle compaction and vary the memtable threshold to compare sorted runs, lookup probes, and logical write work. Deletion markers must survive partial compaction when older data remains outside the merge. The full merge can discard them only after covering all runs with no pending memtable. This model has no disk, WAL, snapshots, compression, or background scheduler, so its counters are not storage benchmarks. See the [RocksDB overview](https://github.com/facebook/rocksdb/wiki/RocksDB-Overview) and [compaction documentation](https://github.com/facebook/rocksdb/wiki/Compaction).
- **Two-phase commit:** Crash the coordinator after prepare, then after its durable commit record. Prepared participants retain locks while the coordinator is unavailable. On recovery, an absent decision aborts in this presumed-abort model, while a recorded decision is replayed idempotently. A no vote prevents commit. The journal is represented in memory; no process or database actually crashes. See [PostgreSQL prepared transactions](https://www.postgresql.org/docs/16/sql-prepare-transaction.html).
- **Stream watermarks:** Compare zero lateness with retained windows that accept late updates. Events enter 10-second half-open windows; the monotonic watermark follows the maximum observed event time minus the lag. Admission uses the previous watermark, emission occurs at the window end, and cleanup occurs at end plus allowed lateness. Updates replace the prior window aggregate rather than adding a second result. A final drain closes remaining windows. This single-input model omits partition coordination, idle sources, checkpoints, and delivery guarantees. See [Flink's window lifecycle](https://nightlies.apache.org/flink/flink-docs-master/docs/dev/datastream/operators/windows/).

Advanced HTTP controls are bounded integers: odd `clusterSize` 3–9, `availableNodes` 1–8 and smaller than the cluster, `pauseMs` 0–20,000, `projectionBatch` 0–3, `onCallDoctors` 2–10, queue rates/capacity 1–100, `sloBasisPoints` 9,000–9,999, and error ratios 0–10,000 basis points (100 bp = 1%). API defaults match the dashboard defaults. Each run constructs fresh state.

Data-systems controls are also bounded integers: `readQuorum`/`writeQuorum` 1–3, `failedReplicas` 0–2, `memtableLimit` 2–6, `compaction` 0–1, `crashPoint` 0–2, `rejectVote` 0–1, and `watermarkLag`/`allowedLateness` 0–20 seconds. Zero values select valid scenarios and are preserved by the API. CLI entries 20–23 use the dashboard defaults.


Event-loop ordering notes follow the [Node.js process documentation](https://nodejs.org/api/process.html#when-to-use-queuemicrotask-vs-processnexttick) and [event-loop guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick). The I/O comparison describes ready-event delivery, as documented by [epoll(7)](https://man7.org/linux/man-pages/man7/epoll.7.html) and [epoll_wait(2)](https://man7.org/linux/man-pages/man2/epoll_wait.2.html), without claiming that event copies use mmap or shared memory.

The Docker health probe uses IPv4 loopback to match the container listener. Grafana queries use the exported `backend_lab_` Node.js metric prefix, aggregate histogram buckets before quantiles, and calculate error percentages against total request rates.
