# Roadmap: the next 100 updates

100 updates in 10 areas of 10. One agent claims one area and works through its items. The areas are split by the files they own, so agents in different areas can work at the same time.

Every "Now" statement was checked against the code on 2026-12-25, at commit `ef610f3` of `feat/operations-platform`. Check it again before you start an item: the code may have moved.

## Areas

| Area | Goal | Owns | Start |
| --- | --- | --- | --- |
| [A01 Experiment runtime](A01-experiment-runtime.md) | Labs cannot stall the server, and jobs are controllable | `src/experiments/`, `src/01-runtime-systems/worker-threads/` | Now |
| [A02 HTTP API and realtime](A02-http-api.md) | A strict, documented API contract | `src/server.ts`, `src/http-validation.ts`, `src/02-api-security-db/rest-standards/`, and in `src/platform/`: `openapi.ts`, `problem-details.ts`, `event-stream.ts`, `websocket-guard.ts`, `compression.ts` | Now |
| [A03 Durable state](A03-durable-state.md) | State survives restarts and is shared by replicas | `src/storage/`, `src/02-api-security-db/adapters/`, `src/platform/redis-bucket-store.ts` | Now |
| [A04 Identity and access](A04-identity-access.md) | Callers are identified, limited and audited | `src/platform/auth/`, `src/02-api-security-db/auth-security/`, `src/platform/rate-limit.ts`, `src/platform/security-headers.ts`, `SECURITY.md` | Now |
| [A05 Observability](A05-observability.md) | Signals that are correct, joined and actionable | `src/04-devops-reliability/observability/`, `infra/`, and in `src/platform/`: `slo-tracker.ts`, `otlp-exporter.ts`, `trace-context.ts` | Now |
| [A06 Delivery](A06-delivery.md) | Deployments that are reproducible and tested | `Dockerfile*`, `docker-compose.yml`, `k8s/`, `.github/`, `ops/`, `scripts/` | Now |
| [A07 Lab content](A07-lab-content.md) | New labs, and older labs that run the real thing | `src/05-advanced-systems/`, the other lab folders in `src/01-*` to `src/04-*`, `public/curriculum.js` | Now |
| [A08 Playground and workbench](A08-playground-workbench.md) | Deeper simulators and calculators | `src/playground/`, `src/workbench/`, `public/playground.*`, `public/workbench*` | Now |
| [A09 Web client](A09-web-client.md) | A faster, accessible dashboard that shows live server state | The rest of `public/`, `tests/e2e/` | Now |
| [A10 Toolkit, CLI and quality](A10-toolkit-cli-quality.md) | Quality gates, contributor docs, CLI and toolkit | `public/artifact-tools/`, `public/artifacts.*`, `src/cli*.ts`, `src/scripts/`, `src/companion-go/`, root config files | Now |

Branch from the latest `main`. The HTTP route split has landed. Check the area table for each item’s dependencies and linked pull requests.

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
| `src/server.ts` | A02 | Register a router or hook |
| `src/platform/config.ts` | A02 | Add a config group |
| `src/platform/openapi.ts` | A02 | Add paths for their own endpoints |
| `src/04-devops-reliability/observability/metrics.ts` | A05 | Add a metric |
| `src/02-api-security-db/rest-standards/rest-controller.ts` | A02 | A03 moves the store behind an interface, in A03-02 only |
| `src/experiments/registry.ts`, `src/experiments/worker-models.ts` | A01 | A07 adds and edits lab entries |
| `src/http-validation.ts` | A02 | A07 adds control bounds |
| `public/index.html`, `public/app.js` | A09 | A07 edits the topic navigation, in A07-01 only |
| `src/cli.ts`, `src/cli-labs.ts` | A10 | Coordinate changes to lab command handling with A10 |
| `.github/workflows/ci-cd.yml` | A06 | Add a job or step |
| `package.json`, `package-lock.json` | A10 | Add a script or dependency. Regenerate the lockfile with `npm install`; never merge it by hand |
| `README.md` | A10 | Edit the section on their own feature |

## Integration status

The area tables track all 100 items. **96 are complete and four need owner decisions.** The “Now” sections describe the original baseline. Each linked PR records the change or the part that has landed.

### Outstanding decisions

| Item | Verified work | Remaining decision |
| --- | --- | --- |
| [A04-09](A04-identity-access.md#a04-09) | CSP reports and `security.txt` are tested. The default contact links to [reporting instructions](../../SECURITY.md). | Select a private reporting address or enable the GitHub private reporting form before changing `SECURITY_CONTACT`. |
| [A06-05](A06-delivery.md#a06-05) | The [release workflow](../signed-images.md) built and tested both architectures in read-only mode. | Approve GHCR publication and public signing records. Verify the first published digest and signing identity before deployment. |
| [A06-08](A06-delivery.md#a06-08) | The aggregate CI job requires successful tests on Node 22, 24 and 26. | Approve enforcing the gate in repository settings. The current workflow skips documentation-only PRs, so provide a reporting path for those before requiring the check globally. |
| [A10-10](A10-toolkit-cli-quality.md#a10-10) | [Contributor guidance](../../CONTRIBUTING.md), [agent instructions](../../AGENTS.md), the PR template and Node version are present. | Confirm the license and exact copyright line. The package declares MIT. |

### Verification notes

- The tree merged at [be14864](https://github.com/zznam/modern-backend-lab/commit/be148649d19f8b40c4db516d3974ed5f89d00253) passed `npm run check` with live PostgreSQL and Redis. All 2,248 tests in 113 files passed, along with lint, type checking and the production build.
- [Kubernetes checks](https://github.com/zznam/modern-backend-lab/actions/runs/51885426268) allowed 30 requests out of 60 across three replicas. All 564 readiness requests during rollout and drain succeeded. The job completed in 2 minutes 17 seconds. A separate local kind test held three ready replicas for 15 minutes, sampled 41–65 MiB per pod and completed the memory lab without a restart.
- [The canary run](https://github.com/zznam/modern-backend-lab/actions/runs/51886804047) rejected the candidate with two failures out of 40 trial requests, promoted the healthy candidate, and observed one firing down alert at zero replicas. [Local alert delivery](../runbooks/README.md) produced one firing page and one recovery after the Compose API restarted.
- [Route comparisons](../performance-comparison.md) raised no alarms in ten unchanged runs. Adding 5 ms to the orders handler triggered the confirmation check twice.
- In PRs #122, #125, #127, #128, #129, #130, #137 and #139, the Node 24 and 26 jobs both finished before the live Node 22 job. The aggregate check finished 7–12 seconds after Node 22. This measures the additional wait for the gate. Overall runner queue and browser times vary independently.
