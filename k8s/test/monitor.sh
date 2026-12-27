#!/usr/bin/env bash
# Install the operator only on a disposable kind cluster provisioned by setup.sh.
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
bundle=$(mktemp)
trap 'rm -f "$bundle"' EXIT
curl -fsSL --retry 3 https://github.com/prometheus-operator/prometheus-operator/releases/download/v0.85.0/bundle.yaml -o "$bundle"
echo "602f3a0c4f91952cfbbaedeed6542a8231134537191965275b9e2c2e05aeab72  $bundle" | shasum -a 256 -c -
kubectl apply --server-side -f "$bundle"
kubectl rollout status deployment/prometheus-operator --timeout=180s
kubectl label service modern-backend-lab-svc metrics-job=backend-lab --overwrite
kubectl apply -f k8s/components/monitoring/monitor.yaml -f k8s/components/monitoring/rules.yaml -f k8s/test/prometheus.yaml
kubectl -n monitoring wait --for=create pod/prometheus-lab-0 --timeout=90s
kubectl -n monitoring wait --for=condition=Ready pod/prometheus-lab-0 --timeout=240s
