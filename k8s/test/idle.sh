#!/usr/bin/env bash
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
app=modern-backend-lab
kubectl -n kube-system rollout status deployment/metrics-server --timeout=120s
kubectl wait --for=condition=ScalingActive hpa/$app-hpa --timeout=150s
start=$SECONDS
while true; do
  kubectl top pod -l app=$app
  test "$(kubectl get deploy "$app" -o jsonpath='{.spec.replicas}/{.status.readyReplicas}')" = 3/3
  test "$(kubectl get hpa "$app-hpa" -o jsonpath='{.status.desiredReplicas}')" = 3
  if ((SECONDS-start >= 900)); then break; fi
  sleep 30
done
kubectl -n monitoring exec client -- node -e '
fetch("http://modern-backend-lab-svc.default/api/experiments/run",{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({experimentId:"memory-leak"})
}).then(async r=>{if(!r.ok)throw Error(await r.text()); console.log("memory-leak",r.status)})'
sleep 10
test "$(kubectl get pods -l app=$app -o jsonpath='{.items[*].status.containerStatuses[0].restartCount}')" = "0 0 0"
kubectl top pod -l app=$app
