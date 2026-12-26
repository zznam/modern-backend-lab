#!/usr/bin/env bash
set -euo pipefail
[[ $(kubectl config current-context) == kind-"$1" ]]
query() {
  kubectl -n monitoring exec client -- node -e '
    const u = new URL("http://prometheus-operated:9090/api/v1/query");
    u.searchParams.set("query",process.argv[1]);
    fetch(u,{signal:AbortSignal.timeout(3000)}).then(r=>r.json()).then(({data})=>{
      const value=data.result[0]?.value[1];
      console.log(process.argv[1],value);
      if(value!==process.argv[2])process.exitCode=1;
    })' "$1" "$2"
}
wait_for() {
  for _ in {1..36}; do
    if query "$@"; then return; fi
    sleep 5
  done
  return 1
}
wait_for 'count(up{job="backend-lab"} == 1)' 3
if [[ ${2:-} == --outage ]]; then
  # With a positive HPA minimum, scaling to zero temporarily deactivates autoscaling.
  trap 'kubectl scale deployment/modern-backend-lab --replicas=3' EXIT
  kubectl scale deployment/modern-backend-lab --replicas=0
  wait_for 'count(ALERTS{alertname="BackendLabDown",alertstate="firing",instance="all replicas"})' 1
fi
