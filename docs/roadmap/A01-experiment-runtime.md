# A01: Experiment runtime

Labs run through `ExperimentRunner` and `ExperimentJobQueue`. This area isolates them from the server, and lets callers stop, list and repeat them.

**Watch out:** `src/server.ts` is also the deployment entry point, and `tests/platform.test.ts` and `tests/platform-operations.test.ts` cover the runner and queue. Keep the runner's constructor options injectable, because the tests replace the clock and limits.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A01-01](#a01-01) | Run CPU-bound labs in worker threads | L | [A02-01](A02-http-api.md#a02-01) | review [#105](https://github.com/zznam/modern-backend-lab/pull/105) |
| [A01-02](#a01-02) | Cancel work through an abort signal | M | None | review [#103](https://github.com/zznam/modern-backend-lab/pull/103) |
| [A01-03](#a01-03) | Cancel a job | S | [A01-02](#a01-02) | review [#103](https://github.com/zznam/modern-backend-lab/pull/103) |
| [A01-04](#a01-04) | List jobs | S | None | review [#101](https://github.com/zznam/modern-backend-lab/pull/101) |
| [A01-05](#a01-05) | Report job progress | M | [A01-01](#a01-01) | review [#104](https://github.com/zznam/modern-backend-lab/pull/104) |
| [A01-06](#a01-06) | Share the job queue fairly between clients | S | None | review [#101](https://github.com/zznam/modern-backend-lab/pull/101) |
| [A01-07](#a01-07) | Retry jobs that fail for temporary reasons | M | None | review [#104](https://github.com/zznam/modern-backend-lab/pull/104) |
| [A01-08](#a01-08) | Combine identical runs in progress | S | None | done [#52](https://github.com/zznam/modern-backend-lab/pull/52) |
| [A01-09](#a01-09) | Sweep a control across a range | M | [A01-01](#a01-01) | review [#107](https://github.com/zznam/modern-backend-lab/pull/107) |
| [A01-10](#a01-10) | Keep measurements from disturbing each other | S | None | review [#106](https://github.com/zznam/modern-backend-lab/pull/106) |

### A01-01

**Run CPU-bound labs in worker threads**

- **Now:** `ExperimentRunner.run` calls `definition.run` on the main thread. A synchronous lab blocks every request, and its deadline is only noticed after the work ends. On a laptop, `/api/v1/health` took 248 ms while `worker-threads` ran with `limit=80000`.
- **Change:** Add an `isolation: 'main' | 'worker'` field to `ExperimentDefinition` and a bounded worker pool. Run the 16 deterministic models and `grpc-protobuf` in workers. Terminate a worker that passes its deadline, replace it, and free its slot. Workers must start under both `tsx` and compiled `dist/`; `worker-pool.ts` already does this. Labs that use the shared adapters or measure this process stay on the main thread.
- **Done when:** A test lab that spins forever returns 504 at its deadline, its slot is free again within a second, and `/api/v1/health` answers in under 50 ms while it spins.

### A01-02

**Cancel work through an abort signal**

- **Now:** `ExperimentContext` carries only a correlation ID. When a caller disconnects or a run times out, asynchronous labs keep running and keep their slot.
- **Change:** Add `signal: AbortSignal` to the context. Abort it on deadline and on client disconnect. Honor it in the labs that wait on timers, sockets or databases, starting with `cache-stampede`, `raw-tcp-udp`, `dns-resolution` and `locking-benchmark`.
- **Done when:** Closing the connection during a slow asynchronous lab frees its slot within 100 ms. The run history records the outcome `cancelled`.

### A01-03

**Cancel a job**

- **Now:** A submitted job cannot be stopped. There is no `DELETE` on `/api/experiments/jobs/:id`.
- **Change:** Add the endpoint and a `cancelled` status. A queued job leaves the queue. A running job is aborted. Canceling a finished job returns 409. Publish the change on the event stream.
- **Done when:** Tests cover canceling queued, running, finished and unknown jobs, and the queue positions of the jobs behind a canceled one.

### A01-04

**List jobs**

- **Now:** A job can be read only by ID. A client that loses the ID cannot find it again.
- **Change:** Add `GET /api/experiments/jobs` with `status` and `experimentId` filters, newest first, with a cursor and a limit of 100. Leave out `result`, as the event stream does.
- **Done when:** Paging through 250 jobs returns each one exactly once, even when a job finishes between pages.

### A01-05

**Report job progress**

- **Now:** Job events cover state changes only. A 30-second run looks the same at 1 second and at 29.
- **Change:** Let labs call `context.progress(done, total, label)`. Store the latest value on the job and publish at most four `progress` events per second per job.
- **Done when:** A lab that reports 1,000 steps in one second sends no more than five events, and the last one is always the final step.

### A01-06

**Share the job queue fairly between clients**

- **Now:** `submit` has no notion of a client, so one caller can fill all 20 queue slots and everyone else gets 429.
- **Change:** Pass a client key into `submit`, using the same key as the rate limiter. Cap waiting jobs per client (default 5) and take from clients in turn instead of strict FIFO.
- **Done when:** With one client holding five waiting jobs, a second client's first job starts before the first client's second. The API answers 429 with a message that names the per-client limit.

### A01-07

**Retry jobs that fail for temporary reasons**

- **Now:** A job that hits a brief database outage is `failed` for good.
- **Change:** Classify errors as temporary (connection refused, timeouts, PostgreSQL codes `40001` and `40P01`) or permanent. Retry temporary ones up to three times with full jitter from `RetryStrategies`. Show `attempts` and `nextAttemptAt` on the job. Never retry a timeout.
- **Done when:** With an injected clock, a job that fails twice and then succeeds ends as `succeeded` with `attempts: 3`. A validation error is tried once.

### A01-08

**Combine identical runs in progress**

- **Now:** The result cache is checked only before a run starts. Two identical deterministic requests that arrive together both compute and together use both slots.
- **Change:** Keep a map of running deterministic computations by cache key. Later identical requests wait for the first one and report `X-Cache: COALESCED`. Each waiter keeps its own deadline.
- **Done when:** Fifty simultaneous identical requests run the model once and use one slot. If it throws, all fifty see the error and nothing is cached.

### A01-09

**Sweep a control across a range**

- **Now:** Seeing how a result changes with one control means running the lab by hand for each value.
- **Change:** Add `POST /api/experiments/sweeps` for deterministic labs: one control, a start, an end and a step, at most 50 points. Return each point's metrics as a series. Reuse the result cache, and use one slot for the whole sweep.
- **Done when:** Sweeping `poolSize` from 1 to 50 in `pool-queueing` returns 50 points equal to 50 separate runs. A sweep of 51 points returns 400.

### A01-10

**Keep measurements from disturbing each other**

- **Now:** Two labs can run at once, so benchmarks measure each other's load. `memory-leak` also keeps its leaks in module-level variables, so two runs at once clear each other's data and report the wrong growth.
- **Change:** Add `exclusive: true` to `ExperimentDefinition` for `memory-leak`, `worker-threads`, `event-loop`, `grpc-protobuf` and `load-stress-benchmark`. An exclusive run waits for an empty server and lets nothing else start until it ends. Move the leak state into an object created for each run.
- **Done when:** Two concurrent `memory-leak` jobs run one after the other, and each reports positive heap growth.
