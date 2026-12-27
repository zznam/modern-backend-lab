#!/usr/bin/env bash
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
app=modern-backend-lab
kubectl -n kube-system rollout status deployment/metrics-server --timeout=120s
kubectl wait --for=condition=ScalingActive hpa/$app-hpa --timeout=150s
sample() {
  # A metrics-server scrape may miss a kubelet under load. Require a complete
  # sample and keep checking the replica count during the retry window.
  for _ in {1..8}; do
    test "$(kubectl get deploy "$app" -o jsonpath='{.spec.replicas}/{.status.readyReplicas}')" = 3/3
    if rows=$(kubectl top pod -l app=$app --no-headers) && [[ $(echo "$rows" | grep -c "^$app-") == 3 ]]; then
      echo "$rows"
      return
    fi
    sleep 5
  done
  return 1
}
start=$SECONDS
while true; do
  sample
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
