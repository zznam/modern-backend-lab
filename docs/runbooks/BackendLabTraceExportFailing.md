# BackendLabTraceExportFailing

## Diagnose

Inspect exporter queue drops and collector readiness. Compare the configured OTLP endpoint and network policy with the collector listener.

## Mitigate

Restore the collector route or scale the collector. Keep queue sizes bounded during recovery.

## Verify recovery

New traces arrive in the backend and the drop and rejection counters stop growing.
