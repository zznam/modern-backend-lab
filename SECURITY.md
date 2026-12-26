# Security

## Report a problem

Keep security details private. Check [these reporting instructions](https://github.com/zznam/modern-backend-lab/blob/main/SECURITY.md#report-a-problem) for the current channel. If GitHub offers **Report a vulnerability** on the repository Security tab, use that private form. If no private form is available, [ask for a private contact](https://github.com/zznam/modern-backend-lab/issues/new) with a message such as “Please provide a private security contact.” Do not include any findings, affected versions, logs, credentials or attachments in a public issue.

Once you have a private channel, share the affected version and impact privately. Use only your own copy of the lab and data you created.

## What counts

This is a teaching project. Some labs show insecure code on purpose, such as SQL injection against an in-memory table. These problems are in scope:

- Anything that gets past the API's own protections: API keys and scopes, rate limits, input checks, or the Content Security Policy.
- A lab that runs attacker-supplied code on the server, reads its files or environment, or reaches other hosts.
- Problems in the build, the container image or the GitHub workflows.

## Supported versions

Only the current `main` branch gets fixes.
