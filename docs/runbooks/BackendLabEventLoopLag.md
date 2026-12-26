# BackendLabEventLoopLag

## Diagnose

Compare event-loop p99 delay to CPU throttling and profiles from the affected replica.

## Mitigate

Move blocking work to bounded workers or revert the synchronous path. Restrict access to diagnostic profiles.

## Verify recovery

Event-loop delay stays below the rule threshold through a comparable load period.
