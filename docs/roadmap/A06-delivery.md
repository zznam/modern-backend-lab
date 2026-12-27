# A06: Delivery

Images, Kubernetes, CI and the production checks.

**Watch out:** do not run anything against a real cluster or registry without the owner's agreement. Test the manifests in a local `kind` cluster. Pull requests must never run on the self-hosted runner.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A06-01](#a06-01) | Give the pods a shared Redis | S | [PR 37](https://github.com/zznam/modern-backend-lab/pull/37) | done [#71](https://github.com/zznam/modern-backend-lab/pull/71), [#129](https://github.com/zznam/modern-backend-lab/pull/129) |
| [A06-02](#a06-02) | Set memory requests from measurements | S | [PR 37](https://github.com/zznam/modern-backend-lab/pull/37) | done [#71](https://github.com/zznam/modern-backend-lab/pull/71), [#129](https://github.com/zznam/modern-backend-lab/pull/129) |
| [A06-03](#a06-03) | Test the manifests in a real cluster | M | [A06-01](#a06-01) | done [#129](https://github.com/zznam/modern-backend-lab/pull/129) |
| [A06-04](#a06-04) | Separate configuration for each environment | M | [A06-03](#a06-03) | done [#120](https://github.com/zznam/modern-backend-lab/pull/120) |
| [A06-05](#a06-05) | Publish signed images (needs owner) | M | None | done [#141](https://github.com/zznam/modern-backend-lab/pull/141) |
| [A06-06](#a06-06) | Make the canary stage real | M | [A06-03](#a06-03), [A05-06](A05-observability.md#a05-06) | done [#140](https://github.com/zznam/modern-backend-lab/pull/140) |
| [A06-07](#a06-07) | Pin every image and action | S | [PR 37](https://github.com/zznam/modern-backend-lab/pull/37) | done [#128](https://github.com/zznam/modern-backend-lab/pull/128) |
| [A06-08](#a06-08) | Test every Node version the project supports | S | None | done [#120](https://github.com/zznam/modern-backend-lab/pull/120) [#145](https://github.com/zznam/modern-backend-lab/pull/145) |
| [A06-09](#a06-09) | Monitor the pods in Kubernetes | S | [A06-03](#a06-03) | done [#130](https://github.com/zznam/modern-backend-lab/pull/130) |
| [A06-10](#a06-10) | Notice when production checks stop running | M | None | done [#49](https://github.com/zznam/modern-backend-lab/pull/49) |

### A06-01

**Give the pods a shared Redis**

- **Now:** `k8s/` never sets `REDIS_URL`. Each of the 3 to 10 pods keeps its own rate limits, so the real limit is multiplied by the number of pods. The network policy already allows port 6379.
- **Change:** Add `REDIS_URL` to the Secret template and the comment that explains how to create it. Make the server log its storage modes at startup, and warn in production when limits are per process.
- **Done when:** In a `kind` cluster with Redis and three pods, a client is limited after one shared burst, not three. A test checks that the Secret template sets every storage variable the config reads.

### A06-02

**Set memory requests from measurements**

- **Now:** The autoscaler targets 80% of a 128 MiB request, about 102 MiB. The macOS idle measurement did not predict container usage. On Linux the container used 37 MiB idle, 65 MiB after running all labs and 55 MiB under load. Keep the current request pending the cluster test.
- **Change:** Measure the container on Linux when idle, after every lab has run once, and under load. Set the request from the result, limit Node's old space below the memory limit, and scale on CPU only unless memory is shown to follow load.
- **Done when:** In a `kind` cluster with metrics-server, an idle Deployment stays at three replicas for 15 minutes, and `memory-leak` does not get a pod killed. The numbers are recorded beside the manifest.

### A06-03

**Test the manifests in a real cluster**

- **Now:** CI checks the manifests against schemas and runs the image with Docker. Nothing applies them to Kubernetes, so a wrong port, probe or policy would pass.
- **Change:** Add a CI job that creates a `kind` cluster, loads the image, installs PostgreSQL and Redis, and applies `k8s/`. Send steady traffic during a rolling restart and a node drain.
- **Done when:** The rollout loses no request. Changing the container port in the Service fails the job. It takes under eight minutes.

### A06-04

**Separate configuration for each environment**

- **Now:** There is one set of manifests, with the image `modern-backend-lab:latest`, a placeholder host and a placeholder Secret mixed in.
- **Change:** Split `k8s/` into a Kustomize base and `local` and `production` overlays. Refer to the image by digest in production. Leave the Secret out of production and document creating it separately.
- **Done when:** Both overlays render and pass `kubeconform`. A check fails if the production output contains `latest`, `REPLACE_ME` or a Secret.

### A06-05

**Publish signed images** (needs owner)

- **Now:** CI builds and scans an image, then discards it. The image that was tested cannot be deployed.
- **Change:** On `main`, push the tested image to GitHub Container Registry, for amd64 and arm64. Attach an SBOM and build provenance, and sign it with the workflow's identity. Only this job gets permission to write packages.
- **Done when:** The published digest is the one that was scanned. `cosign verify` succeeds for it and fails for an image built elsewhere.

### A06-06

**Make the canary stage real**

- **Now:** The canary job only prints messages. It reports "Canary health check PASSED. Zero errors detected." without checking anything.
- **Change:** Until this item is done, rename the job so that it says it is a simulation. Then run a real canary in the `kind` cluster: send 10% of traffic to the new version, query Prometheus for error rate and latency, and promote it or roll back.
- **Done when:** A good build is promoted. A build that returns 5% errors is rolled back automatically, and the job fails with the measured values.

### A06-07

**Pin every image and action**

- **Now:** Compose uses `latest` for Prometheus, Grafana and Jaeger. `ci-cd.yml` refers to actions by movable tags, while the production workflow pins them to commits.
- **Change:** Pin actions to commit hashes with version comments, and images to a version and digest. Base images in the Dockerfiles are included. Configure Dependabot so that it updates all of them.
- **Done when:** A CI check fails on an action without a commit hash or an image without a digest. `docker compose up` starts all six services.

### A06-08

**Test every Node version the project supports**

- **Now:** `package.json` allows Node 22, 24 and 26 or later. CI tests only 22.
- **Change:** Run the unit tests on 22, 24 and 26, with the live services on 22 only. Correct the supported range if a version fails.
- **Done when:** All three versions are required checks, and the total CI time grows by less than two minutes.

### A06-09

**Monitor the pods in Kubernetes**

- **Now:** Alert rules and scraping are set up only for Docker Compose. A cluster installed from `k8s/` has no monitoring.
- **Change:** Add a ServiceMonitor, and a PrometheusRule generated from `infra/prometheus/alerts.yml`, so there is one source. Keep them in an optional Kustomize component, because they need the Prometheus Operator.
- **Done when:** In `kind`, Prometheus finds all three pods, and `BackendLabDown` fires when the pods are scaled to zero. A check fails if the generated rules are out of date.

### A06-10

**Notice when production checks stop running**

- **Now:** On 2026-12-25 the self-hosted runner was offline with three production checks queued. The run from 2026-12-10 was cancelled after 24 hours, and the notifier ignores cancelled runs, so nobody was told. The last successful check was on 2026-12-02. [Issue 14](https://github.com/zznam/modern-backend-lab/issues/14) is still open.
- **Change:** Report runs that were cancelled or have waited more than 30 minutes. Add a daily check, on a GitHub-hosted runner, that the latest production deployment has a passing run. Close a failure issue when a later run passes. Document how to restart the runner.
- **Done when:** Tests of `notify-production-e2e.cjs` cover cancelled, queued and recovered runs. Stopping the runner creates one issue within an hour, not one per deployment.
