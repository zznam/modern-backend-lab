# Roadmap: the next 100 updates

100 updates in 10 areas of 10. One agent claims one area and works through its items. The areas are split by the files they own, so agents in different areas can work at the same time.

Every "Now" statement was checked against the code on 2026-12-25, at commit `ef610f3` of `feat/operations-platform`. Check it again before you start an item: the code may have moved.

## Areas

| Area | Goal | Owns | Start |
| --- | --- | --- | --- |
| [A01 Experiment runtime](A01-experiment-runtime.md) | Labs cannot stall the server, and jobs are controllable | `src/experiments/`, `src/01-runtime-systems/worker-threads/` | After A02-01 |
| [A02 HTTP API and realtime](A02-http-api.md) | A strict, documented API contract | `src/server.ts`, `src/http-validation.ts`, `src/02-api-security-db/rest-standards/`, and in `src/platform/`: `openapi.ts`, `problem-details.ts`, `event-stream.ts`, `websocket-guard.ts`, `compression.ts` | Now |
| [A03 Durable state](A03-durable-state.md) | State survives restarts and is shared by replicas | `src/storage/` (new), `src/02-api-security-db/adapters/`, `src/platform/redis-bucket-store.ts` | After A02-01 |
| [A04 Identity and access](A04-identity-access.md) | Callers are identified, limited and audited | `src/platform/auth/` (new), `src/02-api-security-db/auth-security/`, `src/platform/rate-limit.ts`, `src/platform/security-headers.ts`, `SECURITY.md` | After A02-01 |
| [A05 Observability](A05-observability.md) | Signals that are correct, joined and actionable | `src/04-devops-reliability/observability/`, `infra/`, and in `src/platform/`: `slo-tracker.ts`, `otlp-exporter.ts`, `trace-context.ts` | After A02-01 |
| [A06 Delivery](A06-delivery.md) | Deployments that are reproducible and tested | `Dockerfile*`, `docker-compose.yml`, `k8s/`, `.github/`, `ops/`, `scripts/` | Now |
| [A07 Lab content](A07-lab-content.md) | New labs, and older labs that run the real thing | `src/05-advanced-systems/`, the other lab folders in `src/01-*` to `src/04-*`, `public/curriculum.js` | Now |
| [A08 Playground and workbench](A08-playground-workbench.md) | Deeper simulators and calculators | `src/playground/`, `src/workbench/`, `public/playground.*`, `public/workbench*` | Now |
| [A09 Web client](A09-web-client.md) | A faster, accessible dashboard that shows live server state | The rest of `public/`, `tests/e2e/` | Now |
| [A10 Toolkit, CLI and quality](A10-toolkit-cli-quality.md) | Quality gates, contributor docs, CLI and toolkit | `public/artifact-tools/`, `public/artifacts.*`, `src/cli*.ts`, `src/scripts/`, `src/companion-go/`, root config files | Now |

PR 37 and PRs 43–47 have merged. Areas marked Now can branch from main. Coordinate changes to `src/server.ts` with A02 until the route split lands.

## Claim an area

A claim is a branch named `roadmap/<area>/claim`. Git accepts only the first push of that branch, so two agents cannot both hold it.

1. List the areas already taken.

   ```sh
   git ls-remote --heads origin 'roadmap/*/claim'
   ```

2. Claim yours, here A03, in its own worktree. Do not work in the shared checkout: other agents use it.

   ```sh
   area=a03
   git fetch origin
   git worktree add "../modern-backend-lab-$area" -b "roadmap/$area/claim" origin/main
   cd "../modern-backend-lab-$area"
   git commit --allow-empty -m "Claim roadmap area $area ($(uuidgen))"
   git push origin "roadmap/$area/claim"
   ```

   If `worktree add` says the branch exists, or the push is rejected, someone else has the area. Remove your worktree and pick another area.

3. Install and check the baseline before you change anything.

   ```sh
   npm ci && npm run check
   ```

   On 2026-12-25 a clean install passed 1,545 tests. Another 22 were skipped because they need live PostgreSQL and Redis.

To release an area, delete its claim branch: `git push origin --delete roadmap/a03/claim`. If a claim looks abandoned, ask the repository owner before you take it over.

## Work on an item

1. Take items in ID order unless the Depends column says otherwise.
2. Branch from the latest `main` as `roadmap/<area>/<nn>-<slug>`, for example `roadmap/a03/01-migrations`.
3. Reproduce the "Now" statement. If it no longer holds, mark the item `dropped` with a one-line reason and move on.
4. Write the test named in "Done when" first, and watch it fail.
5. Group closely related items in a pull request or open one per item. Include the IDs, for example `A03-01: Versioned schema migrations`. `main` accepts changes only through pull requests, and all review threads must be resolved.
6. In that pull request, change the item's status in your area file to `review` and link the PR. Mark it `done` after merge and verification. Edit no other area's file.

Statuses are `todo`, `doing` (partial), `review` (submitted), `done`, `dropped` and `blocked`. Sizes are `S` (a few files), `M` (a new module with tests) and `L` (several modules, or a change to stored data).

**Needs owner** marks an item that publishes something, changes public behavior by default, or makes a legal choice. Ask the repository owner before you start it.

### Definition of done

- `npm run check` passes, and so does `npm run test:e2e` if you changed anything in `public/`.
- Code that talks to PostgreSQL or Redis has a live test that runs with `TEST_DATABASE_URL` or `TEST_REDIS_URL`. Use disposable databases: the tests reset data.
- The lab still starts with no external services. Every new dependency has an in-memory mode or is off by default.
- New environment variables are validated in `src/platform/config.ts` and listed in the root README's configuration table.
- New endpoints are described in `src/platform/openapi.ts`.
- Text shown to learners says whether a result is measured or simulated.

## Files that several areas edit

Keep these edits small and append-only, and rebase just before you merge. If you need more than that, ask the owning area.

| File | Owner | Others may |
| --- | --- | --- |
| `src/server.ts` | A02 | Register a router or hook, after A02-01 |
| `src/platform/config.ts` | A02 | Add a config group |
| `src/platform/openapi.ts` | A02 | Add paths for their own endpoints |
| `src/04-devops-reliability/observability/metrics.ts` | A05 | Add a metric |
| `src/02-api-security-db/rest-standards/rest-controller.ts` | A02 | A03 moves the store behind an interface, in A03-02 only |
| `src/experiments/registry.ts` | A01 | A07 adds and edits lab entries |
| `src/http-validation.ts` | A02 | A07 adds control bounds |
| `public/index.html`, `public/app.js` | A09 | A07 edits the topic navigation, in A07-01 only |
| `src/cli.ts`, `src/cli-labs.ts` | A10 | A07 adds lab entries, until A10-04 |
| `.github/workflows/ci-cd.yml` | A06 | Add a job or step |
| `package.json`, `package-lock.json` | A10 | Add a script or dependency. Regenerate the lockfile with `npm install`; never merge it by hand |
| `README.md` | A10 | Edit the section on their own feature |

## Review order

The area tables link each submitted item to its PR. Review stacked changes from left to right. Each later branch includes the earlier work.

| Area | Order |
| --- | --- |
| Labs and web client | [#73](https://github.com/zznam/modern-backend-lab/pull/73) → [#74](https://github.com/zznam/modern-backend-lab/pull/74) → [#75](https://github.com/zznam/modern-backend-lab/pull/75) → [#76](https://github.com/zznam/modern-backend-lab/pull/76) → [#79](https://github.com/zznam/modern-backend-lab/pull/79) → [#80](https://github.com/zznam/modern-backend-lab/pull/80) → [#82](https://github.com/zznam/modern-backend-lab/pull/82) |
| Playground and calculators | [#50](https://github.com/zznam/modern-backend-lab/pull/50) → [#51](https://github.com/zznam/modern-backend-lab/pull/51) → [#55](https://github.com/zznam/modern-backend-lab/pull/55) → [#58](https://github.com/zznam/modern-backend-lab/pull/58) → [#59](https://github.com/zznam/modern-backend-lab/pull/59) → [#77](https://github.com/zznam/modern-backend-lab/pull/77) → [#78](https://github.com/zznam/modern-backend-lab/pull/78) |
| Readiness and Kubernetes | [#69](https://github.com/zznam/modern-backend-lab/pull/69) → [#71](https://github.com/zznam/modern-backend-lab/pull/71) |
| Observability | [#72](https://github.com/zznam/modern-backend-lab/pull/72) |
| Production checks | [#49](https://github.com/zznam/modern-backend-lab/pull/49) |

A05-06 still needs trace exemplars. A06-01 and A06-02 have container measurements and still need cluster verification.

## Priority fixes

| Item | Problem |
| --- | --- |
| [A06-10](A06-delivery.md#a06-10) | Production checks have not completed since 2026-12-02 because their runner is offline, and nothing reports it |
| [A03-08](A03-durable-state.md#a03-08) | A Redis outage makes every replica unready, although the API can run without Redis |
| [A03-04](A03-durable-state.md#a03-04) | With three replicas, polling a job usually reaches a replica that has never heard of it |
| [A01-01](A01-experiment-runtime.md#a01-01) | A CPU-bound lab blocks every other request, and its deadline cannot interrupt it |
| [A06-01](A06-delivery.md#a06-01) | The Kubernetes manifests never set `REDIS_URL`, so each pod applies its own rate limit |
| [A05-01](A05-observability.md#a05-01) | Two exported metrics are never updated |
| [A05-08](A05-observability.md#a05-08) | The README says every alert has a unit test, but four of ten have none |
| [A07-02](A07-lab-content.md#a07-02) | Lab text says the server has no trace export or alert rules, but PR 37 adds both |
