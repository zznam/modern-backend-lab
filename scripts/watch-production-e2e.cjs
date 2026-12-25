// Detects production checks that never ran. Failed runs belong to notify-production-e2e.cjs.
const STALL_MARKER = '<!-- production-e2e-stalled -->';
const FAILURE_MARKER = /<!-- production-e2e-failure:(\d+):\d+ -->/;
const WAITING = ['queued', 'waiting', 'pending', 'requested'];
const WAIT_LIMIT_MS = 30 * 60_000;
// Vercel builds and promotes after the merge, so a missing run is only suspicious later.
const START_LIMIT_MS = 60 * 60_000;

/** `runs` is newest first. `mainUpdatedAt` is when the newest commit reached main. */
function assess(runs, mainUpdatedAt, now) {
  const age = time => now - Date.parse(time);
  const newest = runs[0];
  const passed = runs.find(run => run.conclusion === 'success');
  const waiting = runs.filter(run => WAITING.includes(run.status) && age(run.created_at) > WAIT_LIMIT_MS);
  const cancelled = runs.slice(0, passed ? runs.indexOf(passed) : runs.length)
    .filter(run => run.conclusion === 'cancelled');
  const missing = age(mainUpdatedAt) > START_LIMIT_MS
    && (!newest || Date.parse(newest.created_at) < Date.parse(mainUpdatedAt));
  const stalled = waiting.length > 0 || cancelled.length > 0 || missing;
  return { waiting, cancelled, missing, stalled, passed,
    recovered: !stalled && newest !== undefined && newest === passed };
}

async function watch({ github, context, core, now = Date.now() }) {
  const { owner, repo } = context.repo;
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: 'production-e2e.yml', branch: 'main', per_page: 100,
  });
  const runs = data.workflow_runs.filter(run => run.conclusion !== 'skipped'
    && run.head_repository?.full_name === `${owner}/${repo}`
    && ['repository_dispatch', 'workflow_dispatch'].includes(run.event));
  const main = await github.rest.repos.getCommit({ owner, repo, ref: 'main' });
  const state = assess(runs, main.data.commit.committer.date, now);
  if (!state.stalled && !state.recovered) {
    core.info('Nothing to report: the newest check is still running, or its failure has its own issue.');
    return;
  }

  const issues = (await github.paginate(github.rest.issues.listForRepo, {
    owner, repo, state: 'all', creator: 'github-actions[bot]', per_page: 100,
  })).filter(issue => !issue.pull_request);
  const runURL = run => `${context.serverUrl}/${owner}/${repo}/actions/runs/${run.id}`;

  if (state.recovered) {
    const solved = issues.filter(issue => issue.state === 'open' && (issue.body?.includes(STALL_MARKER)
      || Number(issue.body?.match(FAILURE_MARKER)?.[1] ?? Infinity) <= state.passed.id));
    for (const issue of solved) {
      await github.rest.issues.createComment({ owner, repo, issue_number: issue.number,
        body: `A later production check passed: ${runURL(state.passed)}` });
      await github.rest.issues.update({ owner, repo, issue_number: issue.number,
        state: 'closed', state_reason: 'completed' });
    }
    core.info(`Production checks pass. Closed ${solved.length} issue(s).`);
    return;
  }

  // One issue per outage. Closing it by hand also counts, until a check passes again.
  const outageStart = Date.parse(state.passed?.updated_at ?? runs.at(-1)?.created_at ?? 0);
  if (issues.some(issue => issue.body?.includes(STALL_MARKER)
    && (issue.state === 'open' || Date.parse(issue.created_at) > outageStart))) {
    core.info('This outage already has an issue.');
    return;
  }
  const list = (label, found) => found.map(run => `- ${label}: [run ${run.id}](${runURL(run)}), created ${run.created_at}`);
  const issue = await github.rest.issues.create({
    owner, repo, assignees: ['zznam'], title: 'Production checks are not running',
    body: [STALL_MARKER, '@zznam Recent production deployments have **not been verified**.', '',
      ...list('Waiting for a runner', state.waiting), ...list('Cancelled', state.cancelled),
      ...(state.missing ? ['- No check has started for the newest commit on `main`. Check the Vercel repository dispatch events.'] : []),
      '', state.passed ? `Last passing check: ${runURL(state.passed)}` : 'No recent check has passed.', '',
      `[How to restart the runner](${context.serverUrl}/${owner}/${repo}/blob/main/ops/local-runner/README.md#recover-stalled-checks). `
        + 'This issue closes when a check passes.'].join('\n'),
  });
  core.info(`Stalled checks reported: ${issue.data.html_url}`);
}

module.exports = { assess, watch };
