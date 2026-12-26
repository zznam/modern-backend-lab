# Security

## Report a problem

Use the [private vulnerability reporting form](https://github.com/zznam/modern-backend-lab/security/advisories/new). Include steps to reproduce the problem and the affected version. Remove credentials, personal data and unrelated logs. If the form is unavailable, ask for a private contact in an issue without disclosing the finding.

Once you have a private channel, share the affected version and impact privately. Use only your own copy of the lab and data you created.

## What counts

This is a teaching project. Some labs show insecure code on purpose, such as SQL injection against an in-memory table. These problems are in scope:

- Anything that gets past the API's own protections: API keys and scopes, rate limits, input checks, or the Content Security Policy.
- A lab that runs attacker-supplied code on the server, reads its files or environment, or reaches other hosts.
- Problems in the build, the container image or the GitHub workflows.

## Supported versions

Only the current `main` branch gets fixes.
