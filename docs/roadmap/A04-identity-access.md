# A04: Identity and access

No endpoint identifies its caller today. That suits a local lab. A hosted copy needs a way to tell clients apart, limit them and hide operational detail.

**Watch out:** the lab must stay usable without an account. Authentication is off unless it is configured. Use only generated test keys, and never log or commit one.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A04-01](#a04-01) | Optional API key authentication (needs owner) | M | [A02-01](A02-http-api.md#a02-01) | done [#114](https://github.com/zznam/modern-backend-lab/pull/114) |
| [A04-02](#a04-02) | Give keys scopes | M | [A04-01](#a04-01) | done [#114](https://github.com/zznam/modern-backend-lab/pull/114) |
| [A04-03](#a04-03) | Stop publishing operational detail (needs owner) | S | [A02-01](A02-http-api.md#a02-01) | done [#115](https://github.com/zznam/modern-backend-lab/pull/115) |
| [A04-04](#a04-04) | Limit by key instead of address | S | [A04-01](#a04-01) | done [#115](https://github.com/zznam/modern-backend-lab/pull/115) |
| [A04-05](#a04-05) | Verify tokens, and rotate signing keys | M | None | done [#116](https://github.com/zznam/modern-backend-lab/pull/116) |
| [A04-06](#a04-06) | Store sessions and refresh tokens properly | M | [A03-10](A03-durable-state.md#a03-10) | done [#116](https://github.com/zznam/modern-backend-lab/pull/116) |
| [A04-07](#a04-07) | Limit connections per client | S | [A02-01](A02-http-api.md#a02-01) | done [#115](https://github.com/zznam/modern-backend-lab/pull/115) |
| [A04-08](#a04-08) | Keep an audit log of security events | M | [A04-02](#a04-02) | done [#118](https://github.com/zznam/modern-backend-lab/pull/118) |
| [A04-09](#a04-09) | Report policy violations, and how to report bugs (needs owner) | S | [A02-01](A02-http-api.md#a02-01) | done [#119](https://github.com/zznam/modern-backend-lab/pull/119) [#145](https://github.com/zznam/modern-backend-lab/pull/145) |
| [A04-10](#a04-10) | Write a threat model and test it | M | [A04-07](#a04-07) | done [#119](https://github.com/zznam/modern-backend-lab/pull/119) |

### A04-01

**Optional API key authentication** (needs owner)

- **Now:** Every endpoint accepts anonymous requests.
- **Change:** Add `AUTH_MODE=off|optional|required` (default `off`) and middleware that reads `Authorization: Bearer`. Store only SHA-256 hashes of random 256-bit keys, compare them in constant time, and load them from a file or environment variable. Add `npm run keys -- create <name>`, which prints a key once. Return 401 with `WWW-Authenticate`.
- **Done when:** Tests cover all three modes, a revoked key and a malformed header. A search of captured logs finds no key.

### A04-02

**Give keys scopes**

- **Now:** Reading the catalog, running a CPU-heavy lab and reading operational data need the same access: none.
- **Change:** Define `read`, `run` and `operate` scopes. Declare the scope beside each route, and refuse to start if a route has none. Return 403 naming the missing scope. Describe the scopes in the OpenAPI document.
- **Done when:** A table-driven test checks every route against every scope. Adding a route without a scope fails the test.

### A04-03

**Stop publishing operational detail** (needs owner)

- **Now:** Anyone can read `/metrics`. `/api/v1/ready` shows the database host and name, and `/api/v1/health` shows heap internals.
- **Change:** Reduce the public responses to status, adapter `mode` and `status`, load, and deployment ID. Keep full detail for the `operate` scope, or for `METRICS_TOKEN` when keys are off. The dashboard links to `/metrics`, so keep it open in development.
- **Done when:** In production mode an anonymous caller sees no host, database name or heap data. `tests/e2e/remote-target.ts` still verifies a deployment, and Prometheus can scrape with a token.

### A04-04

**Limit by key instead of address**

- **Now:** The rate limiter knows only the client address. Everyone behind one office network shares a budget.
- **Change:** Use the key ID as the bucket key when a caller is authenticated, with an optional budget per key. Add a cost per route, so a lab run takes more tokens than a catalog read. Keep the Redis script atomic.
- **Done when:** Two keys from one address have separate budgets, anonymous callers keep the address limit, and the `RateLimit` headers show the budget in force.

### A04-05

**Verify tokens, and rotate signing keys**

- **Now:** `AuthService` signs access tokens but has no method to verify one. Tokens have no issuer, audience or key ID, and one shared secret signs them all.
- **Change:** Add `verifyAccessToken` with a fixed algorithm list and checks for issuer, audience and expiry. Sign with asymmetric keys, publish them as a JWKS and support overlapping keys. Extend the `auth-jwt-rotation` lab to show a rejected `alg: none` token and a rejected algorithm swap.
- **Done when:** Tests reject the wrong issuer, wrong audience, an expired token, `alg: none` and an HS256 token signed with the public key. A token signed by the previous key still verifies during rotation.

### A04-06

**Store sessions and refresh tokens properly**

- **Now:** Sessions and refresh tokens are kept in plain text in `Map`s. An expired one is removed only if someone presents it, so the maps grow.
- **Change:** Store SHA-256 hashes. Remove expired entries on a schedule and cap the total. Add a Redis version that rotates a refresh token atomically, so two simultaneous uses cannot both succeed.
- **Done when:** Of 20 simultaneous rotations of one token, one succeeds and the family is revoked. No raw token appears in the store.

### A04-07

**Limit connections per client**

- **Now:** The 500 WebSocket and 100 event-stream slots are shared by everyone, so one client can take them all. `/ws` accepts connections from any website.
- **Change:** Add per-client limits (defaults: 10 WebSockets and 5 streams), keyed like the rate limiter. Check `Origin` on the upgrade against the server's own origin and an allowlist. Accept a missing `Origin`, because command-line clients send none.
- **Done when:** An eleventh socket from one address is refused while another address connects. A foreign `Origin` gets 403 before the upgrade.

### A04-08

**Keep an audit log of security events**

- **Now:** Failed logins, rate limiting and refused connections appear only as counters or ordinary request logs.
- **Change:** Write security events to their own log stream with a fixed schema: time, event, key ID, address, route, outcome and correlation ID. Chain entries with a hash so a removed line is detectable. Add `npm run audit:verify`.
- **Done when:** Tests produce each event type once. Deleting or editing a line makes `audit:verify` name the first bad entry.

### A04-09

**Report policy violations, and how to report bugs** (needs owner)

- **Now:** A Content Security Policy violation in a visitor's browser goes unseen. The repository has no `SECURITY.md`, and the site has no `security.txt`.
- **Change:** Add a rate-limited endpoint for CSP reports, which counts them by directive and drops URLs' query strings. Add `SECURITY.md` and `/.well-known/security.txt`. The owner must choose the contact address.
- **Done when:** A browser test that injects a blocked script sees the counter rise. `security.txt` has the required `Contact` and `Expires` fields.

### A04-10

**Write a threat model and test it**

- **Now:** Defenses exist, but nothing lists the threats they answer or the gaps left open.
- **Change:** Add `docs/threat-model.md` covering the HTTP API, WebSocket, event stream, file imports in the browser tools, CI and the self-hosted runner. Give each threat a status and link it to a test or an open item. Add missing abuse tests, such as header floods, deeply nested JSON and slow request bodies.
- **Done when:** Every threat marked "handled" links to a passing test.
