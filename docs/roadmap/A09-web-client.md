# A09: Web client

The dashboard, quests and Study Studio: plain JavaScript in `public/`, with no build step.

**Watch out:** progress is stored in the visitor's browser, so never change a storage key or format without a migration. PRs [46](https://github.com/zznam/modern-backend-lab/pull/46) and [47](https://github.com/zznam/modern-backend-lab/pull/47) are changing the dashboard and Study Studio. A07-01 owns the topic navigation until it merges.

Read the [roadmap index](README.md) first. It explains how to claim this area, which files it owns, and what "done" means.

| ID | Update | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [A09-01](#a09-01) | Split the dashboard renderers | M | None | done [#79](https://github.com/zznam/modern-backend-lab/pull/79) |
| [A09-02](#a09-02) | Let browsers cache the assets | M | [A09-01](#a09-01) | done [#80](https://github.com/zznam/modern-backend-lab/pull/80) |
| [A09-03](#a09-03) | Host the fonts locally | S | None | done [#79](https://github.com/zznam/modern-backend-lab/pull/79) |
| [A09-04](#a09-04) | Remove inline styles | M | [A09-01](#a09-01) | done [#79](https://github.com/zznam/modern-backend-lab/pull/79) |
| [A09-05](#a09-05) | Add a light theme to every page | M | [A09-04](#a09-04), [A09-06](#a09-06) | review [#122](https://github.com/zznam/modern-backend-lab/pull/122) |
| [A09-06](#a09-06) | Test accessibility automatically | S | None | done [#113](https://github.com/zznam/modern-backend-lab/pull/113) |
| [A09-07](#a09-07) | Add a live operations page | M | [A02-08](A02-http-api.md#a02-08) | done [#93](https://github.com/zznam/modern-backend-lab/pull/93) |
| [A09-08](#a09-08) | Queue a run when the server is busy | M | [A01-03](A01-experiment-runtime.md#a01-03) | done [#109](https://github.com/zznam/modern-backend-lab/pull/109) |
| [A09-09](#a09-09) | Write knowledge checks for the other 40 labs | L | None | done [#84](https://github.com/zznam/modern-backend-lab/pull/84) |
| [A09-10](#a09-10) | Work offline | M | [A09-02](#a09-02), [A09-03](#a09-03) | done [#82](https://github.com/zznam/modern-backend-lab/pull/82) |

### A09-01

**Split the dashboard renderers**

- **Now:** `app.js` has 1,077 lines, and one `switch` of about 270 lines draws every result. The scripts share global variables, so load order matters.
- **Change:** Move each lab's renderer into its own ES module behind a `render(data)` interface, and load the modules on demand. Keep the shared escaping helper as the only way to insert values.
- **Done when:** The browser tests pass unchanged. A unit test renders every lab from a recorded result with hostile strings in it, and finds no unescaped markup.

### A09-02

**Let browsers cache the assets**

- **Now:** Scripts and styles are served with `max-age=0`, so every visit revalidates each file.
- **Change:** Add content hashes to asset URLs in a small build step, and serve those files with `max-age=31536000, immutable`. Leave HTML uncached. `npm run dev` must still work without a build. Check that the container and the hosted deployment serve the hashed files.
- **Done when:** A second page load makes no request for a script or style. Changing one file changes only its URL. An old page keeps working during a deployment.

### A09-03

**Host the fonts locally**

- **Now:** Pages load two font families from Google, which sends every visitor's IP address to a third party. Offline, the pages fall back to system fonts.
- **Change:** Add the WOFF2 subsets with their license files and use `font-display: swap`. Remove both Google origins from the Content Security Policy in `security-headers.ts`.
- **Done when:** A browser test sees no request to another origin on any page. Vietnamese text in the HTTP cache simulator renders in the bundled font.

### A09-04

**Remove inline styles**

- **Now:** `app.js` has 44 inline `style` attributes and `studio-ui.js` has 2. They force the policy to allow `'unsafe-inline'` styles.
- **Change:** Replace them with classes, or with CSS custom properties set from script. Then remove `'unsafe-inline'` from `style-src`.
- **Done when:** All browser tests pass under the stricter policy with no violation in the console. Screenshots before and after match.

### A09-05

**Add a light theme to every page**

- **Now:** Only Study Studio has a light theme and follows the system setting. The other pages are always dark.
- **Change:** Move colors into shared tokens for all pages. Follow the system setting, allow an override, and share the choice with Study Studio.
- **Done when:** Text contrast is at least 4.5:1 in both themes, checked by A09-06. The page does not flash the wrong theme while loading.

### A09-06

**Test accessibility automatically**

- **Now:** The browser tests cover keyboard use in places, but nothing checks contrast, names or roles.
- **Change:** Add `@axe-core/playwright` and scan every page, dialog and result view on desktop and mobile. Fix serious and critical findings. List any exception with a reason.
- **Done when:** CI fails on a new serious finding. Removing a label from the search box makes the test fail.

### A09-07

**Add a live operations page**

- **Now:** The server offers live events, an SLO snapshot, run history and jobs. No page uses them.
- **Change:** Add `/operations.html` with current load, SLO windows, recent runs and a live feed from `/api/experiments/events`. Reconnect on its own and say when data is stale. Announce changes to screen readers without repeating every event.
- **Done when:** Browser test: running a lab in one tab shows it in another within a second. Stopping the server shows a stale notice, and the page recovers when it returns.

### A09-08

**Queue a run when the server is busy**

- **Now:** When both slots are taken, **Run** shows an error and the learner must try again.
- **Change:** On a 429 for concurrency, submit a job and show its place in the queue. **Cancel run** cancels the job. Resume waiting after a reload. Record progress once, only for a successful result.
- **Done when:** With both slots held, a browser test sees the queue position, then the result, and one progress entry. Canceling leaves none.

### A09-09

**Write knowledge checks for the other 40 labs**

- **Now:** 12 of 52 labs have a knowledge check, so 40 labs cannot earn that part of the mastery signal.
- **Change:** Write one question per remaining lab: four options, one correct answer, and an explanation tied to the lab's own output. Ask about consequences, not definitions. Keep existing question IDs, because saved progress uses them.
- **Done when:** Every lab has a check. Where the answer can be computed, a test compares it with the lab's result, as `tests/quest-catalog.test.ts` does today. Old progress still loads.

### A09-10

**Work offline**

- **Now:** The artifact toolkit and Study Studio run entirely in the browser, but neither opens without a connection.
- **Change:** Add a manifest and a service worker that caches the hashed assets and catalogs. Never cache API results that have side effects. Offer an update when a new version is ready instead of reloading a page with unsaved work.
- **Done when:** Browser test: with the network off, the toolkit runs a tool and Study Studio opens a note. After a deployment, the learner sees an update prompt and no draft is lost.
