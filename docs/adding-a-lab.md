# Add a lab

A deterministic model needs changes in five places. Tests fail with the lab's ID if you miss one of the first four.

| Step | File | What to add |
| --- | --- | --- |
| 1 | `src/05-advanced-systems/<name>.ts` | A function that returns `LabResult`. Validate each control with `boundedInteger`, and say in `model` what the lab leaves out. Use a seeded generator, never `Math.random()`. |
| 2 | `src/experiments/worker-models.ts` | One `model('<id>', 'Title', [controls], run)` entry. The API, OpenAPI document and result cache read it from there. |
| 3 | `src/http-validation.ts` | Bounds for each new control in `EXPERIMENT_PARAM_BOUNDS`. Control names are shared by all labs, so reuse a name only when the bounds match. |
| 4 | `public/curriculum.js` | A line in `TOPIC_SECTIONS` for the topic list, and an entry in `ADVANCED_TOPICS` with the guide: objective, prerequisites, controls, scenarios, architecture and production notes, a challenge and a primary reference. |
| 5 | `tests/<name>.test.ts` | The behavior the lab teaches, not only its output shape. |

The dashboard draws every `LabResult` the same way, so no renderer is needed. Totals and progress come from the topic list.

A lab in tracks 1 to 4 does real work. Register it with `live(...)`, add it to `TOPIC_GUIDES` instead of `ADVANCED_TOPICS`, and add a renderer to `public/app.js` if it does not return a `LabResult`.

Optional: a quest campaign or knowledge check in `public/quest-catalog.js`, and a menu entry in `src/cli.ts`.

Then run:

```bash
npm run check
```

```bash
npx playwright test tests/e2e/labs.spec.js
```
