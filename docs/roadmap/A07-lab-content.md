# A07: Lab content

The dashboard's 52 labs. This area makes labs cheaper to add, corrects outdated text, and adds nine experiments, some new and some replacing a static description.

**Watch out:** tracks 1 to 4 are labs that do real work, and track 5 is deterministic models. A track 5 lab returns `LabResult`, is seeded, and is safe to cache. Every lab needs a guide with an objective, prerequisites, production notes, a challenge and a primary reference. Say in `model` what the lab leaves out.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A07-01](#a07-01) | Register a lab in one place | M | None | review [#73](https://github.com/zznam/modern-backend-lab/pull/73) |
| [A07-02](#a07-02) | Correct outdated lab text | S | [PR 37](https://github.com/zznam/modern-backend-lab/pull/37) | review [#76](https://github.com/zznam/modern-backend-lab/pull/76) |
| [A07-03](#a07-03) | Show isolation anomalies on real PostgreSQL | M | None | review [#76](https://github.com/zznam/modern-backend-lab/pull/76) |
| [A07-04](#a07-04) | Add a Raft lab with elections and message loss | L | None | review [#75](https://github.com/zznam/modern-backend-lab/pull/75) |
| [A07-05](#a07-05) | Compare B-trees with LSM trees | M | None | review [#75](https://github.com/zznam/modern-backend-lab/pull/75) |
| [A07-06](#a07-06) | Add a failure detection lab | M | None | review [#75](https://github.com/zznam/modern-backend-lab/pull/75) |
| [A07-07](#a07-07) | Add a retry storm lab | M | None | review [#74](https://github.com/zznam/modern-backend-lab/pull/74) |
| [A07-08](#a07-08) | Measure HTTP/1.1 against HTTP/2 | M | None | review [#76](https://github.com/zznam/modern-backend-lab/pull/76) |
| [A07-09](#a07-09) | Add a hybrid logical clock lab | M | None | review [#74](https://github.com/zznam/modern-backend-lab/pull/74) |
| [A07-10](#a07-10) | Add a hot shard lab | M | None | review [#74](https://github.com/zznam/modern-backend-lab/pull/74) |

### A07-01

**Register a lab in one place**

- **Now:** Adding the WAL lab changed 17 files. The navigation is hand-written in `index.html`, and the total "52" is repeated in the page, the README and tests.
- **Change:** Build the navigation, totals and progress maximum from the curriculum data. Add a test that compares the curriculum with `EXPERIMENTS`, and replace the fixed totals in tests with counts from the registry. Add `docs/adding-a-lab.md`. This item may edit the navigation in `index.html` and `app.js`; A09 leaves that part alone until it merges.
- **Done when:** A sample lab needs only its module, its test, a registry entry, its control bounds and its curriculum entry. A lab missing from either side fails a test with its ID.

### A07-02

**Correct outdated lab text**

- **Now:** The `devops-k8s` result, the `observability` guide and the README's Jaeger note say the server does not export OTLP. The SLO guide says no live alert rules are installed. PR 37 adds both.
- **Change:** Describe the real exporter, `/api/v1/slo` and `infra/prometheus/alerts.yml`, and link to them. Make the `observability` lab return the request's real trace ID beside its simulated trace, with the two clearly labeled.
- **Done when:** A test runs `observability` and finds the same trace ID in the `traceparent` response header. No text claims that a shipped feature is missing.

### A07-03

**Show isolation anomalies on real PostgreSQL**

- **Now:** The `acid-transactions` lab simulates its anomalies in memory, even when `DATABASE_URL` is set.
- **Change:** In live mode, run interleaved transactions on two connections at Read Committed, Repeatable Read and Serializable, and show which anomalies occur at each level. Use a temporary table per run. PostgreSQL never allows dirty reads, so show that instead of simulating one.
- **Done when:** Live test: write skew commits at Repeatable Read and fails with `40001` at Serializable, and a retry then succeeds. In-memory mode still works and is labeled as simulated.

### A07-04

**Add a Raft lab with elections and message loss**

- **Now:** `consensus-quorum` is a scripted sequence. Its own description says it has no timers and no arbitrary failures.
- **Change:** Add `raft-simulation`: a seeded, tick-based model with randomized election timeouts, heartbeats, log replication, and loss and partition controls. Show the term, role and log of each node over time.
- **Done when:** Over 1,000 seeds, there is never more than one leader in a term, and no committed entry is lost or changed. Split votes are resolved.

### A07-05

**Compare B-trees with LSM trees**

- **Now:** `lsm-compaction` shows one side of the storage trade-off. No lab shows the other.
- **Change:** Add `btree-vs-lsm`: run one seeded workload against a small page-based B-tree and an LSM model. Report write, read and space amplification, with controls for the write share, key order and cache size.
- **Done when:** Both structures return the same answer for every read. Random writes favor the LSM on write amplification, and point reads favor the B-tree on read amplification.

### A07-06

**Add a failure detection lab**

- **Now:** Labs assume a node is known to be up or down. None covers how a cluster finds out.
- **Change:** Add `gossip-membership`: a SWIM-style model with direct probes, indirect probes, suspicion and refutation. Controls are cluster size, packet loss and suspicion timeout. Compare detection time and false positives with plain heartbeats.
- **Done when:** With no loss, a crashed node is found by all members and no healthy node is declared dead. Indirect probes lower false positives at 20% loss, averaged over fixed seeds.

### A07-07

**Add a retry storm lab**

- **Now:** `retry-backoff` prints delays for one attempt. It does not show how retries keep a service down after the original fault has gone.
- **Change:** Add `retry-storm`: a queueing model with a brief fault and clients that use no retries, immediate retries, jittered backoff, or a retry budget. Plot offered load, useful work and recovery time.
- **Done when:** With the default controls, immediate retries stay overloaded after the fault clears, and a 10% retry budget recovers. A test fixes both outcomes.

### A07-08

**Measure HTTP/1.1 against HTTP/2**

- **Now:** The `protocols` lab returns a static comparison table. Nothing is measured.
- **Change:** Run a loopback server with `node:http` and `node:http2`. Send the same set of fast and slow responses over one connection of each kind and over six HTTP/1.1 connections. Report completion times and connection counts beside the table. Close both servers even when the lab fails.
- **Done when:** One slow response delays later ones on a single HTTP/1.1 connection but not on HTTP/2. The test leaves no open handles.

### A07-09

**Add a hybrid logical clock lab**

- **Now:** `eventual-consistency` covers vector clocks. No lab shows what clock skew does to timestamps, or how databases order events in spite of it.
- **Change:** Add `hybrid-clocks`: nodes with adjustable skew exchange messages. Compare wall-clock, Lamport and hybrid logical timestamps, and show last-write-wins losing the newer write.
- **Done when:** Over random schedules, hybrid timestamps never put an effect before its cause, and stay within the configured skew of real time. The default run shows one write lost with wall clocks only.

### A07-10

**Add a hot shard lab**

- **Now:** `consistent-hashing` measures how many keys move. It ignores skewed traffic, the usual reason to split a shard.
- **Change:** Add `hot-shards`: a Zipf-distributed workload over hash and range shards. Compare splitting a shard, salting a hot key and caching it. Report the load on each shard and the cost of reads that must visit several shards.
- **Done when:** Splitting a range does not help when one key is hot, and salting does, at a read cost the lab reports. Tests check that no key is lost while a shard splits.
