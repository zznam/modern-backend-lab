# BackendLabRateLimitStoreUnavailable

## Diagnose

Check the Redis service endpoints, connection errors and secret references. Each replica may be allowing an independent burst.

## Mitigate

Restore Redis connectivity and apply temporary upstream throttling while clients reconnect.

## Verify recovery

The fallback counter stops growing and requests across replicas share one limit.
