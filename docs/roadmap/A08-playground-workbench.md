# A08: Playground and workbench

Simulators with nine operations each, and 159 calculators. All state is in memory and deterministic.

**Watch out:** `defineLab` in `src/playground/model.ts` is the shared base. Keep saved timelines working: exported files must still import after your change.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A08-01](#a08-01) | Cache the catalogs and use standard errors | S | None | review [#50](https://github.com/zznam/modern-backend-lab/pull/50) |
| [A08-02](#a08-02) | Test simulators with random commands | M | None | review [#51](https://github.com/zznam/modern-backend-lab/pull/51) |
| [A08-03](#a08-03) | Check invariants at every step | M | [A08-02](#a08-02) | review [#55](https://github.com/zznam/modern-backend-lab/pull/55) |
| [A08-04](#a08-04) | Share a timeline as a link | S | None | review [#58](https://github.com/zznam/modern-backend-lab/pull/58) |
| [A08-05](#a08-05) | Compare two decisions side by side | M | [PR 44](https://github.com/zznam/modern-backend-lab/pull/44) | review [#59](https://github.com/zznam/modern-backend-lab/pull/59) |
| [A08-06](#a08-06) | Add challenges with a goal | L | [A08-03](#a08-03) | review [#77](https://github.com/zznam/modern-backend-lab/pull/77) |
| [A08-07](#a08-07) | Add a replicated log simulator | L | [A08-03](#a08-03) | review [#77](https://github.com/zznam/modern-backend-lab/pull/77) |
| [A08-08](#a08-08) | Add an API gateway simulator | M | [A08-03](#a08-03), [PR 43](https://github.com/zznam/modern-backend-lab/pull/43) | review [#77](https://github.com/zznam/modern-backend-lab/pull/77) |
| [A08-09](#a08-09) | Plot how an input changes a result | M | [PR 45](https://github.com/zznam/modern-backend-lab/pull/45) | review [#78](https://github.com/zznam/modern-backend-lab/pull/78) |
| [A08-10](#a08-10) | Feed one calculator into another | M | None | review [#78](https://github.com/zznam/modern-backend-lab/pull/78) |

### A08-01

**Cache the catalogs and use standard errors**

- **Now:** `GET /api/playground` sends about 75 KB with no `Cache-Control`, while the workbench catalog is cached for five minutes. Both routers answer an unknown ID with a plain `{ error }` body, even when the client asks for `application/problem+json`.
- **Change:** Set `public, max-age=300` on the playground catalog. Use `sendProblem` for both 404s.
- **Done when:** HTTP tests check the header and both error formats for each router.

### A08-02

**Test simulators with random commands**

- **Now:** Simulators are tested with hand-written sequences. Unusual orders of operations are untested.
- **Change:** Generate seeded random command sequences from each operation's field definitions, and replay them against every simulator. Print the seed and the shortest failing sequence. Fix what this finds, one simulator per commit.
- **Done when:** 500 sequences per simulator finish in CI in under 30 seconds. Every rejection is an `InputError`; none is an unexpected exception. The same seed always gives the same final state.

### A08-03

**Check invariants at every step**

- **Now:** A simulator shows state, but does not say which rules must always hold.
- **Change:** Let `defineLab` accept named invariants, for example "money is conserved" or "a job has at most one lease holder". Return any violation with the step and show it in the timeline. Write at least two for each simulator.
- **Done when:** The random tests from A08-02 check every invariant. A deliberately broken operation in a test simulator is reported by name.

### A08-04

**Share a timeline as a link**

- **Now:** The workbench can share a scenario by link. A playground timeline can be shared only as a file.
- **Change:** Encode the command list, compressed, after the simulator's ID in the URL fragment. The server never sees the fragment. When a timeline is too long for a link, offer the file export.
- **Done when:** A browser test opens a link in a new context and sees the same final state. Invalid links show a message and leave the current timeline unchanged.

### A08-05

**Compare two decisions side by side**

- **Now:** [PR 44](https://github.com/zznam/modern-backend-lab/pull/44) lets a learner undo a different decision, but the two outcomes still cannot be seen together.
- **Change:** Add **Branch from this step**, which keeps the original timeline. Show both side by side and highlight the parts of the state that differ. Allow two branches at a time.
- **Done when:** Browser tests on desktop and mobile branch a run, compare it, switch between branches and reload without losing either.

### A08-06

**Add challenges with a goal**

- **Now:** Learners can explore, but nothing asks them to solve anything.
- **Change:** Add challenges with a starting timeline, a goal checked against the state, a step limit and hints. Write one for each simulator, for example "lose no job although the worker crashes". Check the goal on the server through replay.
- **Done when:** A stored solution to every challenge passes in a test, and an empty timeline fails every one.

### A08-07

**Add a replicated log simulator**

- **Now:** No simulator lets a learner act as the network in a consensus protocol.
- **Change:** Add `replicated-log` with nine operations: propose, deliver, drop, time out, vote, crash, restart, partition and heal. Use three nodes and make every message a visible item that the learner delivers.
- **Done when:** Invariants: one leader per term, and committed entries never change. Random tests cover it. The guided example loses an uncommitted entry and keeps a committed one.

### A08-08

**Add an API gateway simulator**

- **Now:** Rate limits, retries and, with [PR 43](https://github.com/zznam/modern-backend-lab/pull/43), circuit breaker recovery are shown separately. Nothing shows how they interact.
- **Change:** Add `api-gateway` with nine operations over a logical clock, including sending a request, slowing or failing the upstream, and changing each policy. Show which policy decided each response.
- **Done when:** The guided example shows retries tripping the breaker. Invariants: attempts never exceed the retry limit, and an open breaker sends nothing upstream.

### A08-09

**Plot how an input changes a result**

- **Now:** [PR 45](https://github.com/zznam/modern-backend-lab/pull/45) compares 2 to 12 chosen values in a table. It does not show the shape of the curve, or where a result turns sharply.
- **Change:** Extend that comparison API to an even range of at most 100 points, and add a chart with a table alternative. Mark points that have no finite result.
- **Done when:** Sweep values equal single runs. The chart can be used from the keyboard, and its table gives screen readers the same data.

### A08-10

**Feed one calculator into another**

- **Now:** Sizing a system takes several calculators, and results are copied by hand.
- **Change:** Let an input take the output of another calculator with the same unit. Save a chain of up to eight steps in the shared link and recalculate it in order. Refuse cycles and unit mismatches.
- **Done when:** A test chains request rate, storage growth and restore time. Changing the first input updates the last result.
