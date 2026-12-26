# BackendLabLoadShedding

## Diagnose

Inspect rejected request counts, event-loop lag, worker saturation and the recent mix of experiments.

## Mitigate

Throttle expensive workloads at ingress or scale out healthy pods. Keep load shedding enabled.

## Verify recovery

Rejections stop for five minutes while readiness stays healthy.
