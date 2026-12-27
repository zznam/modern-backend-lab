#!/usr/bin/env bash
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
app=modern-backend-lab
client() { kubectl -n monitoring exec client -- "$@"; }
client rm -f /tmp/test-started /tmp/end-test
ips=$(kubectl get pods -l app=$app -o jsonpath='{.items[*].status.podIP}')
# Send from one client directly to each IP so connection reuse cannot conceal local buckets.
kubectl -n monitoring exec -i client -- node --input-type=module - $ips < k8s/test/traffic.mjs &
traffic=$!
trap 'client touch /tmp/end-test || true' EXIT
for _ in {1..20}; do
  kill -0 "$traffic"
  if client test -f /tmp/test-started 2>/dev/null; then break; fi
  sleep 1
done
client test -f /tmp/test-started
kubectl rollout restart deployment/$app
kubectl rollout status deployment/$app --timeout=150s
node="$1-worker2"
kubectl get pod -l app=$app --field-selector spec.nodeName="$node" -o name | grep -q pod/
kubectl drain "$node" --ignore-daemonsets --delete-emptydir-data --timeout=100s
kubectl rollout status deployment/$app --timeout=90s
client touch /tmp/end-test
wait "$traffic"
kubectl uncordon "$node"
