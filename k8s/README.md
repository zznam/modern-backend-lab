# Kubernetes overlays

Run these commands from the repository root. Rendering only needs kubectl with Kustomize.

## Local

Build the image with `docker build -t modern-backend-lab:local .` and load it onto the local nodes. Run `kubectl kustomize k8s/overlays/local > local.yaml` outside any directory you plan to commit. The Secret in this output is a template. Supply disposable database URLs and a fresh JWT secret before applying it to your local cluster. Local traffic goes directly to the Service without an ingress proxy.

## Production

The checked-in overlay uses a deliberately unresolvable image and hostname and a zero digest for schema validation. Never deploy that fixture. Copy the tree to a temporary directory, set the approved image repository and actual SHA-256 registry digest in `overlays/production/kustomization.yaml`, and replace both occurrences of `lab.example.invalid` in `overlays/production/ingress.yaml` with the TLS hostname.

```sh
work=$(mktemp -d)
cp -R k8s "$work/"
# Edit the two production files under "$work/k8s" before rendering.
kubectl kustomize "$work/k8s/overlays/production" > "$work/production.yaml"
node k8s/check-production.mjs "$work/production.yaml"
```

Inspect the output, including the host, digest, ingress class and certificate issuer. The guard checks digest format and rejects mutable images, embedded Secrets and placeholder credentials. Verify the image exists separately.

Create `backend-lab-secrets` in the target namespace through your secret manager. For a protected environment file containing `JWT_SECRET`, `DATABASE_URL` and `REDIS_URL`, use `kubectl create secret generic backend-lab-secrets --from-env-file="$SECRET_FILE" --namespace="$NAMESPACE"`. Keep this file outside the repository. The production overlay never supplies or replaces that Secret.

## Disposable cluster checks

Use an empty kubeconfig and a unique cluster name. The setup creates throwaway credentials and loads the built API image onto two workers. Docker must support single-platform image export. The database pods use the pinned images in Compose. Run from the repository root.

```sh
export KUBECONFIG="$(mktemp)"
name=lab-check
kind create cluster --name "$name" --config k8s/test/kind.yaml --wait 120s
docker build -t modern-backend-lab:check .
bash k8s/test/setup.sh "$name" modern-backend-lab:check
bash k8s/test/metrics.sh "$name"
bash k8s/test/idle.sh "$name"
bash k8s/test/rollout.sh "$name"
kind delete cluster --name "$name"
```

CI runs the rollout check with an eight-minute limit. The separate 15-minute idle test samples three ready replicas and checks for restarts after the memory lab. The traffic client spends a single shared 30-token burst across the three pod IPs. It then opens a new connection to the Service for each readiness request during restart and drain. A failed request or an unreachable Service fails the check.

## Optional Prometheus Operator component

Include `../../components/monitoring` under `components` in an overlay when the Operator CRDs are installed. See [the discovery overlay](test/discovery/kustomization.yaml). Set `METRICS_TOKEN` in the existing external Secret. The ServiceMonitor reads that key in the application namespace. The Prometheus instance must select resources labelled `monitor: backend-lab` in that namespace and scrape from the `monitoring` namespace.

Edit `infra/prometheus/alerts.yml` and run `node scripts/generate-prometheus-rule.mjs` whenever the shared rules change. CI checks the generated file.

In a disposable kind cluster after setup, run `bash k8s/test/monitor.sh "$name"` and `bash k8s/test/check-monitor.sh "$name"`. Add `--outage` to the second command to scale the lab to zero, verify the missing-target alert and restore three replicas. Finish the idle test before simulating an outage.

## Measured canary

In a disposable kind cluster with monitoring installed, load a separately tagged image on both workers and run `bash k8s/test/canary.sh "$name" modern-backend-lab:candidate`. The client sends 360 HEAD requests to the stable service and 40 to the trial service. Prometheus must report all 40 trial requests, an error rate at most 1% and p99 latency at most 500 ms. The trial service is removed on exit. Missing measurements fail closed. If promotion stalls the previous image is restored.

CI first runs a negative control that changes every twentieth candidate HEAD response to 503. The gate must return 42 with the measured 5% error rate before CI can exercise normal promotion. All changes stay in the temporary cluster.
