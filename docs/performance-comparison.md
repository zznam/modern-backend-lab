# Compare route latency

Build both checkouts with the same Node version and lockfile installation process. From the candidate run `npm run bench:compare -- ../base`. Set `PERF_REPORT` to save JSON. CI compares the proposed merge with the PR base on one machine.

Two isolated processes use ephemeral loopback ports and in-memory state. For each route the driver warms both processes, checks successful responses and verifies cache hits and Brotli where expected. Each trial takes 31 paired samples, alternating which process goes first. Output includes both medians in milliseconds and percentage change.

A loss above 25% is confirmed only if at least 22 pairs also exceed that threshold and an independent second trial agrees. Single-trial outliers stay in the report. Invalid responses and setup failures always fail the comparison.
