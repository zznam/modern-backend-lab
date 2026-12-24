import { describe, expect, it, vi } from 'vitest';
import type { AdapterHealthStatus } from '../src/02-api-security-db/adapters/dual-mode-adapters.js';
import { DependencyMonitor } from '../src/platform/readiness.js';

const health = (status: AdapterHealthStatus['status']): AdapterHealthStatus => ({ service: 'Redis', mode: 'LIVE_DATABASE', status });

describe('dependency readiness', () => {
  it.each([
    ['CONNECTED', 'CONNECTED', true, false],
    ['CONNECTED', 'DISCONNECTED', true, true],
    ['DISCONNECTED', 'CONNECTED', false, true],
    ['FALLBACK_READY', 'FALLBACK_READY', true, false],
  ] as const)('with required %s and optional %s: serving %s, degraded %s', async (required, optional, serving, degraded) => {
    const monitor = new DependencyMonitor({
      database: { service: 'PostgreSQL', required: true, check: async () => health(required) },
      cache: { service: 'Redis', required: false, check: async () => health(optional) },
    });
    expect(await monitor.report()).toEqual({ serving, degraded, dependencies: {
      database: { ...health(required), required: true }, cache: { ...health(optional), required: false },
    } });
  });

  it('shares one check between probes until the reuse period ends', async () => {
    let time = 0;
    const check = vi.fn(async () => health('CONNECTED'));
    const monitor = new DependencyMonitor({ database: { service: 'PostgreSQL', required: true, check } }, { now: () => time });
    await Promise.all([monitor.report(), monitor.report()]);
    time = 999; await monitor.report();
    expect(check).toHaveBeenCalledTimes(1);
    time = 1000; await monitor.report();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('reports a hung or throwing check as disconnected without exposing its error', async () => {
    const monitor = new DependencyMonitor({
      database: { service: 'PostgreSQL', required: true, check: () => new Promise(() => {}) },
      cache: { service: 'Redis', required: false, check: async () => { throw new Error('redis://user:secret@host'); } },
    }, { timeoutMs: 20 });
    const report = await monitor.report();
    expect(report).toMatchObject({ serving: false, dependencies: {
      database: { status: 'DISCONNECTED', error: 'Health check timed out' }, cache: { status: 'DISCONNECTED' } } });
    expect(JSON.stringify(report)).not.toContain('secret');
  });
});
