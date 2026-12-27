# Local alert delivery

Run `docker compose up -d --build`. The Compose network contains Alertmanager and a webhook receiver with no published ports. Inspect `docker compose logs -f alert-inbox` for firing and resolved messages. Page alerts use `/pages`, tickets use `/tickets`. Notifications group by alert name, wait ten seconds and repeat at most once every four hours while unchanged. A firing BackendLabDown inhibits other lab notifications in this single-service stack.

On a disposable stack, confirm the API target is up, stop only `backend-lab`, and allow two minutes for scrape failure, evaluation and delivery. Expect one firing page. Start the service again and wait for recovery. The sink records the route, status, names and count. It sends no external messages.

Each alert links to its own guide here. When editing annotations, update the promtool expectations and regenerate the Kubernetes rule with `node scripts/generate-prometheus-rule.mjs`.
