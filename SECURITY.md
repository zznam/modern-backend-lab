# Security

## Report a problem

Please report security problems privately, through [GitHub's private reporting form](https://github.com/zznam/modern-backend-lab/security/advisories/new). Do not open a public issue for them.

Say which version or commit you used, what an attacker could do, and how to reproduce it. Use only your own copy of the lab, or test data that you created.

## What counts

This is a teaching project. Some labs show insecure code on purpose, such as SQL injection against an in-memory table. These problems are in scope:

- Anything that gets past the API's own protections: API keys and scopes, rate limits, input checks, or the Content Security Policy.
- A lab that runs attacker-supplied code on the server, reads its files or environment, or reaches other hosts.
- Problems in the build, the container image or the GitHub workflows.

## Supported versions

Only the current `main` branch gets fixes.
