# BackendLabLatencyFastBurn

## Diagnose

Inspect the latency histogram by route and correlate the sudden increase with queue depth and event-loop delay.

## Mitigate

Pause the rollout and reduce incoming concurrency while restoring capacity on the saturated tier.

## Verify recovery

Both fast latency burn windows recover and request deadlines stop expiring.
