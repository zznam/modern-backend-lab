# BackendLabJobQueueBacklog

## Diagnose

Compare pending jobs with completions and inspect worker leases and retries.

## Mitigate

Restore lost workers or queue connectivity. Pause nonessential producers until completion exceeds arrival rate.

## Verify recovery

The oldest queued job advances and the queue stays below its alert threshold.
