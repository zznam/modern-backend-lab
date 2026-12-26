# Threat model

This page lists what an attacker could try against the lab, and what answers it. Each row marked **handled** links to a test that proves it; `tests/threat-model.test.ts` fails if that test is renamed or removed. Rows marked **open** are known gaps. **Accepted** means that we chose to live with it, for the stated reason.

## What we protect

- **Availability.** One visitor must not stop the lab for the others.
- **The server.** No request may run other code, read files or environment variables, or reach other hosts.
- **Secrets.** API keys, the metrics token, database addresses and the CI credentials.
- **A visitor's browser.** Study notes and progress stay in the browser. No page may run someone else's script.

There are no user accounts, payments or personal records. Orders are made-up data that every visitor can see and change.

We assume that the operator, the repository's maintainers and GitHub are honest, and that a proxy in front of the server ends TLS.

## HTTP API

| Threat | Status | Evidence |
| --- | --- | --- |
| One client sends more requests than its share | handled | [platform.test.ts](../tests/platform.test.ts): `answers 429 with Retry-After and IETF RateLimit headers per client` |
| A client avoids the limit by writing the URL differently | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `charges more for running a lab than for reading` |
| A client avoids the limit with many addresses of its IPv6 network | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `treats an IPv6 network as one client` |
| A client fakes its address with `X-Forwarded-For` | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `believes only as many proxies as it is told to` |
| A CPU-heavy lab blocks every other request | handled | [lab-workers.test.ts](../tests/lab-workers.test.ts): `interrupts a spinning worker, answers health probes and replaces the worker` |
| One client fills the job queue | handled | [job-admission.test.ts](../tests/job-admission.test.ts): `names the per-client limit over HTTP while other clients can still queue` |
| Headers or bodies that arrive slowly hold connections open | handled | [abuse.test.ts](../tests/abuse.test.ts): `cuts off a client that sends its headers or body slowly` |
| A flood of headers | handled | [abuse.test.ts](../tests/abuse.test.ts): `refuses a flood of headers` |
| Deeply nested JSON exhausts the stack | handled | [abuse.test.ts](../tests/abuse.test.ts): `refuses deeply nested JSON at %s` |
| A small compressed body grows very large | handled | [abuse.test.ts](../tests/abuse.test.ts): `counts the size of a body after decompression, and of one without a length` |
| A proxy and the server disagree about where a request ends | handled | [abuse.test.ts](../tests/abuse.test.ts): `refuses a request with two lengths, which a proxy could read differently` |
| JSON keys change object prototypes | handled | [abuse.test.ts](../tests/abuse.test.ts): `does not let a request change object prototypes` |
| A path reaches files outside `public/` | handled | [abuse.test.ts](../tests/abuse.test.ts): `serves no file outside the public folder` |
| A stolen or guessed API key | handled | [api-keys.test.ts](../tests/api-keys.test.ts): `accepts a working key and refuses one that does not work (%s)` |
| A key does more than it should, or a new route is open by mistake | handled | [api-keys.test.ts](../tests/api-keys.test.ts): `refuses to register a route without a scope` |
| Keys or passwords reach the logs | handled | [api-keys.test.ts](../tests/api-keys.test.ts): `protects the WebSocket and writes no key to the logs` |
| Probes and metrics tell an attacker about the infrastructure | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `is hidden from anonymous callers and open to the metrics token` |
| Someone hides an attack by editing the audit log | handled | [audit-log.test.ts](../tests/audit-log.test.ts): `names the first entry after a deleted line, and an edited line itself` |
| Someone rewrites the whole audit log, or cuts off its end | open | Compare the last hash that `npm run audit:verify` prints with a copy kept elsewhere |
| Thousands of idle connections from many addresses | open | Limit connections in the proxy; the server sets no total limit |
| Anonymous visitors fill or change the shared orders | accepted | Orders are sample data with a fixed capacity. Set `AUTH_MODE=required` to close them |

## WebSocket

| Threat | Status | Evidence |
| --- | --- | --- |
| Another website opens a socket from a visitor's browser | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `checks the origin, the key and the limit before the upgrade` |
| One client takes every slot | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `checks the origin, the key and the limit before the upgrade` |
| A client floods messages | handled | [platform.test.ts](../tests/platform.test.ts): `closes a client that exceeds its message rate with 1008` |
| One very large message | handled | [http.test.ts](../tests/http.test.ts): `closes an oversized WebSocket message without crashing HTTP` |
| A client stops reading while events pile up | handled | [event-delivery.test.ts](../tests/event-delivery.test.ts): `terminates a socket with a full outbound buffer and stops forwarding` |
| A site points its own domain at a lab on the visitor's machine (DNS rebinding) | open | Origin and host then match. The lab has no secrets for it to read, and a deployment behind a proxy can check the host name |

## Event stream

| Threat | Status | Evidence |
| --- | --- | --- |
| One client takes every slot | handled | [caller-limits.test.ts](../tests/caller-limits.test.ts): `caps the event streams of one client and frees the slot when a stream closes` |
| Many clients exceed what the server can hold | handled | [platform-operations.test.ts](../tests/platform-operations.test.ts): `refuses subscribers beyond the cap` |
| Any visitor sees the labs that others run | accepted | Runs hold numeric settings and a correlation ID, and no address or name |

## Browser tools and file imports

| Threat | Status | Evidence |
| --- | --- | --- |
| Text in a result or file runs as script | handled | [renderers.test.ts](../tests/renderers.test.ts): `escapes every value, keeps nested markup and leaves out missing values` |
| A page loads or runs content from another site | handled | [platform.test.ts](../tests/platform.test.ts): `sends a restrictive CSP and related headers, and HSTS only when enabled` |
| A blocked script goes unnoticed | handled | [policy-reports.spec.js](../tests/e2e/policy-reports.spec.js): `the browser reports a blocked script, and the server counts it` |
| A Study Studio backup damages stored data | handled | [studio-store.test.ts](../tests/studio-store.test.ts): `rejects unsupported/oversized backups and normalizes hostile records without prototype pollution` |
| A damaged quest backup changes progress | handled | [quest-engine.test.ts](../tests/quest-engine.test.ts): `does not mutate state on malformed, oversized or unsupported backup imports` |
| A shared timeline link expands to a huge payload | handled | [timeline-link.test.js](../tests/timeline-link.test.js): `rejects damaged, oversized and malformed payloads` |
| An error message repeats private parts of a network capture | handled | [artifact-har.test.js](../tests/artifact-har.test.js): `rejects malformed captures without echoing a private URL or JSON excerpt` |
| Someone forges quest progress or an exported file | accepted | Progress belongs to the visitor and gives access to nothing |

## CI and the self-hosted runner

The production browser tests run on a maintainer's own machine, in a container. This repository is public, so anyone can open a pull request.

| Threat | Status | Evidence |
| --- | --- | --- |
| The tests are pointed at another project's deployment | handled | [production-ci.test.ts](../tests/production-ci.test.ts): `rejects another project, unfinished deployments, and unsupported events` |
| A deployment event injects workflow commands | handled | [production-ci.test.ts](../tests/production-ci.test.ts): `rejects output injection and incomplete commit IDs` |
| The production tests change a live database | handled | [production-ci.test.ts](../tests/production-ci.test.ts): `refuses a live database before running experiments` |
| The pods run with more rights than they need | open | The manifests drop all capabilities, but no test runs them in a cluster |
| A changed pull request workflow uses the self-hosted runner | open | GitHub's setting for outside contributors must require approval for every run. A maintainer has to check it |
| A compromised npm package or GitHub Action | open | Versions are locked and the image is scanned, which finds known problems only |

## Keep it current

A change that adds an endpoint, a file import or a workflow should add a row here. Write the test first, then link it.
