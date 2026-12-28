import { afterEach, expect, it, vi } from 'vitest';
import { followJob, JobDisconnected, jobStatus } from '../public/dashboard/queued-run.js';

const id = '12345678-1234-1234-1234-abcdef012345';
const key = 'snapshot-isolation';
const receipt = { id, experimentId: key, params: { onCallDoctors: 4 }, status: 'queued', position: 1 };

function setup() {
  vi.useFakeTimers();
  const controller = new AbortController();
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  const callbacks = { onReceipt: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn() };
  const start = (resume = false) => followJob({ id: resume ? id : undefined, key, params: {}, signal: controller.signal, ...callbacks });
  return { controller, request, start, ...callbacks };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('shows measured progress, retries, and a missing queue position honestly', () => {
  expect(jobStatus(receipt)).toMatchObject({ title: 'Queue position 1' });
  expect(jobStatus({ ...receipt, position: null })).toMatchObject({ title: 'Queued' });
  expect(jobStatus({ ...receipt, position: null, nextAttemptAt: '2026-12-25T12:00:00Z', attempts: 2 }))
    .toMatchObject({ title: 'Waiting to retry', detail: expect.stringContaining('Attempt 3') });
  const progress = { done: 3, total: 8, label: 'Reading batches' };
  expect(jobStatus({ status: 'running', progress })).toMatchObject({ title: 'Running · 3 of 8', progress });
  expect(jobStatus({ status: 'running', progress: { ...progress, done: 9 } }).progress).toBeUndefined();
});

it('honors server polling and reconnect delays, then returns a matching result once', async () => {
  const { start, request, onReceipt, onSettings, onStatus } = setup();
  const result = { experimentId: key, data: { observed: true }, executionDurationMs: 3 };
  request.mockResolvedValueOnce(Response.json({ job: receipt }, { headers: { 'Retry-After': '2' } }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '4' } }))
    .mockResolvedValueOnce(Response.json({ job: { ...receipt, status: 'succeeded', result } }));
  const pending = start();
  await vi.advanceTimersByTimeAsync(1999);
  expect(onReceipt).toHaveBeenCalledWith(id);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reconnecting…' }));
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toEqual(result);
  expect(onSettings).not.toHaveBeenCalled();
});

it('cancels a job if its receipt arrives after leaving the lab', async () => {
  const { start, request, controller, onReceipt, onStatus } = setup();
  request.mockResolvedValueOnce(Response.json({ job: receipt })).mockResolvedValueOnce(new Response());
  const pending = start();
  controller.abort();
  await pending;
  expect(request).toHaveBeenLastCalledWith('/api/experiments/jobs/' + id, expect.objectContaining({ method: 'DELETE' }));
  expect(onReceipt).not.toHaveBeenCalled();
  expect(onStatus).not.toHaveBeenCalled();
});

it('restores the settings only once and cancels a long polling delay immediately', async () => {
  const { start, request, controller, onSettings } = setup();
  request.mockImplementation(async () => Response.json({ job: receipt }));
  const pending = start(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(onSettings).toHaveBeenCalledExactlyOnceWith(receipt.params);
  controller.abort();
  await pending;
  expect(vi.getTimerCount()).toBe(0);
  expect(request).toHaveBeenCalledTimes(2);
});

it('rejects mismatched receipts and results before the dashboard can award progress', async () => {
  const { start, request, onReceipt } = setup();
  request.mockResolvedValueOnce(Response.json({ job: { ...receipt, experimentId: 'other' } }));
  await expect(start()).rejects.toThrow('Invalid job receipt');
  expect(onReceipt).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json({ job: { ...receipt, status: 'succeeded', result: { experimentId: 'other' } } }));
  await expect(start(true)).rejects.toThrow('Unexpected job result');
});

it('retains one receipt through an outage and resumes by reading the same job', async () => {
  const { start, request, onReceipt, onSettings } = setup();
  request.mockResolvedValueOnce(Response.json({ job: receipt }))
    .mockRejectedValue(new Error('offline'));
  const disconnected = expect(start()).rejects.toBeInstanceOf(JobDisconnected);
  await vi.advanceTimersByTimeAsync(16000);
  await disconnected;
  expect(onReceipt).toHaveBeenCalledExactlyOnceWith(id);
  expect(request).toHaveBeenCalledTimes(7);
  const result = { experimentId: key, data: {}, executionDurationMs: 2 };
  request.mockResolvedValueOnce(Response.json({ job: { ...receipt, status: 'succeeded', result } }));
  await expect(start(true)).resolves.toEqual(result);
  expect(onSettings).toHaveBeenCalledExactlyOnceWith(receipt.params);
  expect(request.mock.calls.slice(1).every(([url, options]) =>
    url === '/api/experiments/jobs/' + id && !options.method)).toBe(true);
});
