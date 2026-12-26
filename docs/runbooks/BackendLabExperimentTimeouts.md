# BackendLabExperimentTimeouts

## Diagnose

Compare experiment duration by identifier with its deadline and queue wait. Check for stalled workers.

## Mitigate

Reduce expensive submissions and drain or replace the stalled worker. Preserve the configured deadline.

## Verify recovery

Representative runs finish within budget without new timeout events.
