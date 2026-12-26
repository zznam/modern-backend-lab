#!/usr/bin/env bash
# Disposable kind cluster only. Never use the developer's current context.
set -euo pipefail
cluster=${1:?kind cluster name}
image=${2:?tested Docker image}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export KUBECONFIG="$work/config"
kind get kubeconfig --name "$cluster" > "$KUBECONFIG"
test "$(kubectl config current-context)" = "kind-$cluster"
primary="$cluster-worker"
# Use the same pinned database images as the Compose deployment.
compose_image() {
  docker compose config --format json | node -e '
    const ref = JSON.parse(require("fs").readFileSync(0)).services[process.argv[1]].image;
    if (!/@sha256:[a-f0-9]{64}$/.test(ref)) throw Error("missing digest");
    console.log(ref)' "$1"
}
postgres=$(compose_image postgres)
redis=$(compose_image redis)
# Docker Desktop can retain a multi-platform index without its other architectures.
# Export just the architecture that kind is running.
arch=$(docker image inspect "$image" --format '{{.Architecture}}')
docker save --platform "linux/$arch" -o "$work/images.tar" "$image"
kind load image-archive --nodes "$cluster-worker,$cluster-worker2" --name "$cluster" "$work/images.tar"
password=$(openssl rand -hex 20)
kubectl create namespace monitoring
kubectl run postgres --image="$postgres" --env="POSTGRES_PASSWORD=$password" --overrides="{\"spec\":{\"nodeName\":\"$primary\"}}"
kubectl run redis --image="$redis" --overrides="{\"spec\":{\"nodeName\":\"$primary\"}}"
kubectl expose pod postgres --port=5432
kubectl expose pod redis --port=6379
kubectl wait --for=condition=Ready pod/postgres pod/redis --timeout=90s
kubectl create secret generic backend-lab-secrets \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=DATABASE_URL="postgresql://postgres:$password@postgres:5432/postgres" \
  --from-literal=REDIS_URL=redis://redis:6379 \
  --from-literal=METRICS_TOKEN="$(openssl rand -hex 32)"
cp -R k8s "$work/"
cd "$work/k8s/overlays/local"
sed '/^  - secret.yaml/d' kustomization.yaml > overlay
mv overlay kustomization.yaml
sed "s|modern-backend-lab:local|$image|" ../../base/deployment.yaml > deploy
mv deploy ../../base/deployment.yaml
printf '  RATE_LIMIT_BURST: "30"\n  RATE_LIMIT_REFILL_PER_SECOND: "1"\n' >> ../../base/services.yaml
kubectl apply -k .
kubectl -n monitoring run client --image="$image" --overrides="{\"spec\":{\"nodeName\":\"$primary\"}}" --command -- sleep 3600
kubectl -n monitoring wait --for=condition=Ready pod/client --timeout=60s
kubectl rollout status deployment/modern-backend-lab --timeout=120s
