# Contributing to Modern Backend Lab

## Run the project locally

Install Git and Node.js 22.12 or newer in the 22.x series with npm. CI runs the live PostgreSQL and Redis tests on Node 22 and the unit suite on Node 24 and 26 as well. If you use nvm, run `nvm install` inside the clone to select [the same major version](.nvmrc).

```sh
git clone https://github.com/zznam/modern-backend-lab.git
cd modern-backend-lab
npm ci
npm run check
```

The check runs Oxlint, TypeScript, Vitest and the production build. Keep database and Redis URLs unset for a standalone run. Live tests skip when their test URLs are missing. For storage changes use disposable instances with `TEST_DATABASE_URL` and `TEST_REDIS_URL`. Tests reset data.

Run `npm run dev:memory` to try the dashboard. Stop it with Ctrl+C. For browser changes install Chromium with `npx playwright install chromium`, then run `npm run test:e2e`. Playwright builds the site and starts a local server. Set `E2E_PORT` to a free port if 4179 is occupied.

## Submit a change

Read the [roadmap](docs/roadmap/README.md), choose an available area and follow its claim instructions. For a new experiment see [Adding a lab](docs/adding-a-lab.md). Reproduce the problem, add a regression test and keep the lab usable without external services.

Push a feature branch and open a pull request against `main`. Include the roadmap ID, evidence, skipped checks, dependencies and rollback instructions. Resolve all review threads. A merge can trigger a deployment.
