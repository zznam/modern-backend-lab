# A05: Observability

The server emits logs, metrics and traces. This area makes them accurate, connects them, and gives whoever is on call something to act on.

**Watch out:** keep label values bounded, because every new label value is a new time series. CI runs `promtool test rules` on the alerts.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A05-01](#a05-01) | Feed or delete the unused metrics | S | [A02-01](A02-http-api.md#a02-01) | done [#72](https://github.com/zznam/modern-backend-lab/pull/72) |
| [A05-02](#a05-02) | Respect the caller's sampling decision | M | None | done [#87](https://github.com/zznam/modern-backend-lab/pull/87) |
| [A05-03](#a05-03) | Trace PostgreSQL and Redis calls | M | [A05-02](#a05-02) | done [#126](https://github.com/zznam/modern-backend-lab/pull/126), [#127](https://github.com/zznam/modern-backend-lab/pull/127) [#146](https://github.com/zznam/modern-backend-lab/pull/146) |
| [A05-04](#a05-04) | Put the trace ID on every log line | S | [A02-01](A02-http-api.md#a02-01) | done [#72](https://github.com/zznam/modern-backend-lab/pull/72) |
| [A05-05](#a05-05) | Extend the Grafana dashboard | S | [A05-01](#a05-01) | done [#72](https://github.com/zznam/modern-backend-lab/pull/72) |
| [A05-06](#a05-06) | Measure slow requests correctly | S | None | done [#72](https://github.com/zznam/modern-backend-lab/pull/72), [#85](https://github.com/zznam/modern-backend-lab/pull/85) |
| [A05-07](#a05-07) | Add a latency objective | M | [A05-06](#a05-06) | done [#89](https://github.com/zznam/modern-backend-lab/pull/89) |
| [A05-08](#a05-08) | Test every alert | S | None | done [#72](https://github.com/zznam/modern-backend-lab/pull/72) |
| [A05-09](#a05-09) | Deliver alerts, and say what to do | M | [A05-08](#a05-08) | done [#137](https://github.com/zznam/modern-backend-lab/pull/137) |
| [A05-10](#a05-10) | Capture a CPU profile from a running server | M | None | done [#99](https://github.com/zznam/modern-backend-lab/pull/99) |

### A05-01

**Feed or delete the unused metrics**

- **Now:** `db_connection_pool_active` always reads 0, and `cache_events_total` never has a sample. Nothing in `src/` updates either one.
- **Change:** Set pool gauges (active, idle, waiting) from the PostgreSQL pool when metrics are read. Count hits and misses in the experiment result cache with a `cache` label. Export neither pool gauge in in-memory mode.
- **Done when:** A test fails when a registered metric is never referenced outside `metrics.ts`. A live test sees the active gauge rise during a slow query.

### A05-02

**Respect the caller's sampling decision**

- **Now:** `parseTraceparent` drops the sampled flag, `createTraceparent` always sets it, and every span is exported. `tracestate` is lost.
- **Change:** Add a parent-based sampler with `OTEL_TRACES_SAMPLER_ARG` for new traces. Pass `tracestate` through. Always keep traces with errors that start here, by deciding when the request ends.
- **Done when:** A request with flag `00` exports nothing and returns `00`. At a ratio of 0.1, 10,000 fixed trace IDs export 9% to 11%, and the same ones every time.

### A05-03

**Trace PostgreSQL and Redis calls**

- **Now:** A trace shows the request and the experiment, but not the database time inside them.
- **Change:** Add client spans in the adapters with OpenTelemetry semantic names. Record the operation and table, never parameter values. Carry the active span through `AsyncLocalStorage`.
- **Done when:** A live `acid-transactions` run exports a request span, an experiment span and its SQL spans with correct parents. A test proves account names do not appear in any attribute.

### A05-04

**Put the trace ID on every log line**

- **Now:** `ContextLogger` adds only the correlation ID. When a caller sends its own `X-Correlation-ID`, application logs cannot be matched to the trace.
- **Change:** Store `traceId` and `spanId` in the request context and add them through a Pino mixin, so direct `baseLogger` calls get them too.
- **Done when:** With a caller-supplied correlation ID, the log lines of a failing experiment carry the same trace ID as the exported span.

### A05-05

**Extend the Grafana dashboard**

- **Now:** The dashboard has five panels: rate, errors, duration, handles and heap. None shows rejections, experiments, jobs, WebSockets, event-loop delay or the SLO.
- **Change:** Add rows for the SLO, admission control, experiments and jobs, realtime connections, and dependencies. Add `instance` and `route` filters. Link error panels to Jaeger.
- **Done when:** A test parses each query and fails if it names a metric the server does not export, as `tests/alert-rules.test.ts` does for alerts.

### A05-06

**Measure slow requests correctly**

- **Now:** `http_request_duration_seconds` buckets stop at 2.5 s, but an experiment may run for 30 s. Any slower percentile is reported as 2.5 s.
- **Change:** Add buckets up to 30 s. Leave event streams out, because their duration is only the length of the connection. Attach trace IDs as exemplars when OpenMetrics is requested.
- **Done when:** Observing a 12-second request gives a p99 between 10 and 15 s. Closing a ten-minute event stream adds no sample.

### A05-07

**Add a latency objective**

- **Now:** The SLO covers availability only. A server that answers everything slowly has a perfect score. History is also lost on restart, so `/api/v1/slo` starts again with a full error budget.
- **Change:** Track the share of requests under a target (default 300 ms, not counting experiment runs), with the same windows and burn rates. Add the matching recording rules. Report `observedSince`, so a reader can tell a short history from a clean one.
- **Done when:** With an injected clock, 5% slow requests trip the fast-burn condition while availability stays at 100%. The alert rule agrees in a `promtool` test.

### A05-08

**Test every alert**

- **Now:** The README says every alert has a unit test. Four of ten have none: slow burn, rate-limit surge, experiment timeouts and job backlog. The trace-export alert is only tested for staying quiet.
- **Change:** Add firing and quiet cases for all ten. Extend `tests/alert-rules.test.ts` to fail when an alert in `alerts.yml` lacks either case.
- **Done when:** Raising any alert's threshold tenfold makes a test fail.

### A05-09

**Deliver alerts, and say what to do**

- **Now:** Prometheus evaluates alerts, but no Alertmanager runs, so nobody receives them. No alert links to instructions.
- **Change:** Add Alertmanager to `docker-compose.yml`, with pages and tickets routed separately to a local webhook receiver and dependent alerts suppressed while the service is down. Write one runbook per alert in `docs/runbooks/` and link each with `runbook_url`.
- **Done when:** `amtool check-config` passes in CI. Stopping the app container delivers one page and no duplicates. A test checks that every `runbook_url` points to an existing file.

### A05-10

**Capture a CPU profile from a running server**

- **Now:** When event-loop delay rises, nothing shows which code is responsible.
- **Change:** On `SIGUSR2`, record a 10-second CPU profile with `node:inspector` and write it to `PROFILE_DIR` (default `/tmp`, the only writable path in the pod). Allow one at a time and keep the latest three. Optionally trigger it when the load shedder first activates. Explain in a runbook how to copy and open it.
- **Done when:** A test that spins a named function finds that function in the profile. A second signal during a capture is ignored.
