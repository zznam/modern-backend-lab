import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
const { watch } = createRequire(import.meta.url)('../scripts/watch-production-e2e.cjs');

const now = Date.parse('2026-12-24T20:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const run = (id: number, minutes: number, status: string, conclusion: string | null = null) => ({
  id, status, conclusion, created_at: ago(minutes), updated_at: ago(minutes - 10), event: 'repository_dispatch',
  head_repository: { full_name: 'zznam/modern-backend-lab' },
});
const stall = (state: string, minutes: number) => ({
  number: 7, state, created_at: ago(minutes), body: '<!-- production-e2e-stalled -->',
});

async function execute(runs: object[], { issues = [] as object[], mainAge = 5000 } = {}) {
  const create = vi.fn().mockResolvedValue({ data: { html_url: 'https://github.com/issue/1' } });
  const createComment = vi.fn(); const update = vi.fn();
  await watch({ now, core: { info: vi.fn() },
    context: { repo: { owner: 'zznam', repo: 'modern-backend-lab' }, serverUrl: 'https://github.com' },
    github: { paginate: vi.fn().mockResolvedValue(issues), rest: {
      actions: { listWorkflowRuns: vi.fn().mockResolvedValue({ data: { workflow_runs: runs } }) },
      repos: { getCommit: vi.fn().mockResolvedValue({ data: { commit: { committer: { date: ago(mainAge) } } } }) },
      issues: { listForRepo: vi.fn(), create, createComment, update },
    } } });
  return { create, createComment, update };
}

describe('production check watchdog', () => {
  it('reports several queued deployments and an earlier cancelled one in a single issue', async () => {
    const { create } = await execute([
      run(5, 45, 'queued'), run(4, 60, 'queued'), run(3, 900, 'completed', 'cancelled'),
      run(2, 2000, 'completed', 'success'), run(1, 3000, 'completed', 'cancelled'),
    ]);
    expect(create).toHaveBeenCalledOnce();
    const issue = create.mock.calls[0][0]; const { body } = issue;
    expect(issue).not.toHaveProperty('assignees');
    expect(body).not.toContain('@zznam');
    for (const id of [5, 4, 3]) expect(body).toContain(`[run ${id}]`);
    expect(body).not.toContain('[run 1]');
    expect(body).toContain('Last passing check: https://github.com/zznam/modern-backend-lab/actions/runs/2');
  });
  it('allows a run 30 minutes to start', async () => {
    const passed = run(1, 900, 'completed', 'success');
    expect((await execute([run(2, 30, 'queued'), passed])).create).not.toHaveBeenCalled();
    expect((await execute([run(2, 31, 'queued'), passed])).create).toHaveBeenCalledOnce();
  });
  it('reports a commit on main that never started a check', async () => {
    const runs = [run(1, 900, 'completed', 'success')];
    expect((await execute(runs, { mainAge: 50 })).create).not.toHaveBeenCalled();
    const { create } = await execute(runs, { mainAge: 70 });
    expect(create.mock.calls[0][0].body).toContain('No check has started');
    expect((await execute([], { mainAge: 70 })).create).toHaveBeenCalledOnce();
  });
  it.each(['open', 'closed'])('does not repeat an %s issue during the same outage', async state => {
    const { create } = await execute([run(2, 60, 'queued'), run(1, 900, 'completed', 'success')],
      { issues: [stall(state, 40)] });
    expect(create).not.toHaveBeenCalled();
  });
  it('reports a new outage after an earlier one was resolved', async () => {
    const { create } = await execute([run(2, 60, 'queued'), run(1, 900, 'completed', 'success')],
      { issues: [stall('closed', 2000)] });
    expect(create).toHaveBeenCalledOnce();
  });
  it('closes the outage and older failures once a check passes', async () => {
    const failure = (number: number, id: number, state = 'open') => ({
      number, state, created_at: ago(500), body: `<!-- production-e2e-failure:${id}:1 -->`,
    });
    const { create, createComment, update } = await execute([
      run(9, 20, 'completed', 'success'), run(8, 60, 'completed', 'cancelled'),
    ], { issues: [stall('open', 40), failure(14, 6), failure(15, 10), failure(16, 5, 'closed'),
      { number: 17, state: 'open', body: null }] });
    expect(create).not.toHaveBeenCalled();
    expect(update.mock.calls.map(([call]) => call.issue_number)).toEqual([7, 14]);
    expect(createComment).toHaveBeenCalledTimes(2);
  });
  it('leaves failures and running checks to the failure notifier', async () => {
    for (const newest of [run(2, 60, 'completed', 'failure'), run(2, 60, 'in_progress')]) {
      const { create, update } = await execute([newest, run(1, 900, 'completed', 'success')], { issues: [stall('open', 40)] });
      expect(create).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
    }
  });
  it('ignores runs from forks', async () => {
    const fork = { ...run(2, 60, 'queued'), head_repository: { full_name: 'other/repo' } };
    expect((await execute([fork, run(1, 900, 'completed', 'success')])).create).not.toHaveBeenCalled();
  });
});
