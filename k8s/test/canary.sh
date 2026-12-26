#!/usr/bin/env bash
# Deploy a separate replica. Only switch stable traffic after the measured gate passes.
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
image=${2:?candidate image}
app=modern-backend-lab
name=trial-$(openssl rand -hex 5)
previous=$(kubectl get deployment "$app" -o jsonpath='{.spec.template.spec.containers[0].image}')
cleanup() {
  kubectl delete configmap "$name" --ignore-not-found
  kubectl delete deployment,service "$name" --ignore-not-found --wait=false
}
trap cleanup EXIT
if [[ ${3:-} == --negative-control ]]; then
  kubectl create configmap "$name" --from-file=k8s/test/five-percent.mjs
fi
kubectl get deployment "$app" -o json | node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const { spec } = JSON.parse(readFileSync(0));
  const [name,image] = process.argv.slice(1);
  const labels = {app:name};
  spec.replicas = 1;
  spec.selector.matchLabels = labels;
  spec.template.metadata = {labels};
  delete spec.template.spec.topologySpreadConstraints;
  spec.template.spec.containers[0].image = image;
  if (process.argv[3] === "--negative-control") {
    const pod = spec.template.spec;
    pod.volumes.push({name:"fixture",configMap:{name}});
    pod.containers[0].volumeMounts.push({name:"fixture",mountPath:"/fixture",readOnly:true});
    pod.containers[0].env = [{name:"NODE_OPTIONS",value:"--import=/fixture/five-percent.mjs"}];
  }
  console.log(JSON.stringify({apiVersion:"apps/v1",kind:"Deployment",metadata:{name},spec}));
' "$name" "$image" "${3:-}" | kubectl create -f -
kubectl expose deployment "$name" --name="$name" --port=80 --target-port=4000
# Discovery labels are independent of the selector. Stable never routes to trial pods.
kubectl patch service "$name" --type=json -p='[{"op":"add","path":"/spec/ports/0/name","value":"http"}]'
kubectl label service "$name" app=modern-backend-lab metrics-job="$name" --overwrite
kubectl rollout status deployment/"$name" --timeout=120s
status=0
kubectl -n monitoring exec -i client -- node --input-type=module - "$name" < k8s/test/canary-traffic.mjs || status=$?
if [[ $status != 0 ]]; then
  test "$(kubectl get deployment "$app" -o jsonpath='{.spec.template.spec.containers[0].image}')" = "$previous"
  echo "Rejected candidate. Restoring all traffic to $previous."
  exit "$status"
fi
if [[ ${3:-} == --negative-control ]]; then
  echo "Negative control unexpectedly passed" >&2
  exit 1
fi
kubectl set image deployment/$app app="$image"
if ! kubectl rollout status deployment/$app --timeout=120s; then
  kubectl set image deployment/$app app="$previous"
  kubectl rollout status deployment/$app --timeout=120s
  exit 1
fi
echo "Promoted $image"
