# BackendLabDown

## Diagnose

Check /api/v1/ready, service endpoints and the Prometheus targets page. A 401 suggests a metrics credential mismatch. An empty target list suggests missing pods or labels.

## Mitigate

Restore the previous healthy deployment or correct the Service selector and metrics token reference. Never print the token.

## Verify recovery

Every expected target reports up for two consecutive scrapes.
