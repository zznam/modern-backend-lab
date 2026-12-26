# A10: Toolkit, CLI and quality

Quality gates, contributor documents, the command line, the Go companion and the 213 artifact tools.

**Watch out:** a new gate must pass on today's code. Fix what it finds in the same pull request, or record the current number and fail only when it gets worse. Avoid reformatting files that other areas are editing.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A10-01](#a10-01) | Add a linter | M | None | done [#124](https://github.com/zznam/modern-backend-lab/pull/124) |
| [A10-02](#a10-02) | Track test coverage | S | None | done [#124](https://github.com/zznam/modern-backend-lab/pull/124) |
| [A10-03](#a10-03) | Type-check the browser code | L | None | done [#94](https://github.com/zznam/modern-backend-lab/pull/94) |
| [A10-04](#a10-04) | Run every lab from the command line | M | None | done [#83](https://github.com/zznam/modern-backend-lab/pull/83) |
| [A10-05](#a10-05) | Add property-based tests | M | None | done [#97](https://github.com/zznam/modern-backend-lab/pull/97) |
| [A10-06](#a10-06) | Test in Firefox and Safari's engine | M | None | done [#95](https://github.com/zznam/modern-backend-lab/pull/95) |
| [A10-07](#a10-07) | Catch performance regressions | M | None | done [#139](https://github.com/zznam/modern-backend-lab/pull/139) |
| [A10-08](#a10-08) | Give the Go companion a real comparison | M | None | done [#88](https://github.com/zznam/modern-backend-lab/pull/88) |
| [A10-09](#a10-09) | Add a Terraform plan collection | M | None | done [#138](https://github.com/zznam/modern-backend-lab/pull/138) |
| [A10-10](#a10-10) | Write the contributor documents (needs owner) | S | None | review [#96](https://github.com/zznam/modern-backend-lab/pull/96) [#147](https://github.com/zznam/modern-backend-lab/pull/147) |

### A10-01

**Add a linter**

- **Now:** The first CI stage is described as lint, but no linter is installed.
- **Change:** Add ESLint with type-aware rules for `src/`, and browser rules for `public/`. Start with rules that find bugs: floating promises, unused variables, and unsafe HTML insertion. Add `npm run lint` to `check` and CI. Do not add a formatter or reformat existing code.
- **Done when:** The linter passes on `main`. An unawaited promise in `src/` fails CI.

### A10-02

**Track test coverage**

- **Now:** Coverage is not measured, so nobody knows which code the 1,545 tests miss.
- **Change:** Add V8 coverage for `src/` and `public/`, and publish the LCOV file from CI. Set thresholds just below today's numbers, per folder. The repository's own LCOV tools can report uncovered lines.
- **Done when:** Deleting a test file for a platform module fails CI. The report names the five least covered files, with a sentence on each.

### A10-03

**Type-check the browser code**

- **Now:** The JavaScript in `public/` is outside the TypeScript project. A renamed field in an API response breaks a page without any warning.
- **Change:** Turn on `checkJs` through a second `tsconfig` with DOM types. Add JSDoc types file by file, starting with `artifact-tools/model.js` and `workbench.js`. Keep a list of unchecked files that may only shrink.
- **Done when:** `npm run typecheck` covers both projects. Misspelling a catalog field in `workbench.js` fails it.

### A10-04

**Run every lab from the command line**

- **Now:** `npm run lab` lists 29 of 52 labs in a hand-written menu, repeats their imports, and accepts no inputs.
- **Change:** Generate the menu from `EXPERIMENTS`. Add `--param name=value`, `--json` and `--list`, and validate with `experimentInput`. Keep numbers 1 to 29 working. Exit with 2 for bad input and 1 for a failed lab.
- **Done when:** `npm run lab replication-quorums -- --param readQuorum=2 --json` prints valid JSON. A test runs every deterministic lab, and adding a registry entry needs no CLI change.

### A10-05

**Add property-based tests**

- **Now:** Core structures and parsers are tested with chosen examples only.
- **Change:** Add `fast-check`. Cover the LRU cache, ring buffer and heap against simple reference models, `negotiateEncoding`, `parseTraceparent`, `canonicalJson`, cursor paging, and the CSV and Prometheus readers in the toolkit. Fix the seed in CI and print it on failure.
- **Done when:** Each property runs at least 200 cases, and the suite adds less than 10 seconds. Breaking LRU eviction order makes one fail.

### A10-06

**Test in Firefox and Safari's engine**

- **Now:** Browser tests run in Chromium only. The validation notes say Firefox and WebKit were not run.
- **Change:** Add Playwright projects for both, running one journey per page: a lab, a playground timeline, a calculator, an artifact tool and a Study Studio backup. Run them in a separate CI job. Fix the differences you find.
- **Done when:** The job passes on both engines in under five minutes, and stays out of the production run in `production-e2e.yml`.

### A10-07

**Catch performance regressions**

- **Now:** `bench:load` measures `/api/v1/health` only, and nobody compares results over time.
- **Change:** Benchmark a cached result, an order page, a playground replay and the compressed toolkit catalog. Run the base commit and the change on the same machine, alternating, and compare medians. Report first; fail only on a confirmed loss above 25%.
- **Done when:** Ten runs on unchanged code raise no alarm. An added 5 ms busy loop in the orders route is reported.

### A10-08

**Give the Go companion a real comparison**

- **Now:** The Go program parks 100,000 goroutines and prints memory use. It has no tests, and no Node result to compare with.
- **Change:** Implement the worker-pool prime count and the token bucket in Go, with table tests and benchmarks. Add a script that runs both languages with the same inputs and prints results with machine details. Run `go vet` and `go test -race` in CI.
- **Done when:** Both languages return the same primes and the same allow or deny sequence for a fixed clock. The output says what the comparison does not measure.

### A10-09

**Add a Terraform plan collection**

- **Now:** The toolkit reads lockfiles, Kubernetes manifests and query plans, but no infrastructure plan.
- **Change:** Add 18 tools for `terraform show -json` output, following the structure of `kubernetes.js` and its reader. Cover replaced resources and the reason for each, destroyed data stores, unknown values, changes by module, drift, and comparing two plans. Mask values that the plan marks as sensitive.
- **Done when:** Every tool has an example and a test, sensitive values never appear in any output, and the catalog, command line and README show the new collection.

### A10-10

**Write the contributor documents** (needs owner)

- **Now:** There is no `CONTRIBUTING.md`, `AGENTS.md`, pull request template, `CODEOWNERS` or `.nvmrc`. `package.json` declares the MIT license, but there is no `LICENSE` file.
- **Change:** Write a short `CONTRIBUTING.md` and an `AGENTS.md` that point to this roadmap. Add a pull request template with the definition of done, and pin the Node version that CI uses. The owner must confirm the license and its copyright line.
- **Done when:** A new contributor can go from clone to a passing `npm run check` using only `CONTRIBUTING.md`. Every link and command in the documents works.
