# BackendLabRateLimitSurge

## Diagnose

Identify affected routes and compare caller volumes against their documented budgets. Check Redis availability.

## Mitigate

Restore shared limits if degraded. Ask noisy clients to honor Retry-After before considering any budget adjustment.

## Verify recovery

Rejections subside and normal callers can complete requests.
