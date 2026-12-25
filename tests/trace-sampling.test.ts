import { expect, it, vi } from 'vitest';
import { loadRuntimeConfig } from '../src/platform/config.js';
import { sampleRoot } from '../src/platform/trace-context.js';
import { OtlpTraceExporter } from '../src/platform/otlp-exporter.js';
import { CachingEngineLab } from '../src/03-architecture-distributed/caching-strategies/caching-engine.js';
import { globalShutdownCoordinator } from '../src/04-devops-reliability/resilience/graceful-shutdown.js';

it('samples the same roots at a stable ratio across sequential trace IDs', () => {
  const ids = Array.from({ length: 10000 }, (_, i) => (i + 1).toString(16).padStart(32, '0'));
  const selected = () => ids.filter(id => sampleRoot(id, 0.1));
  const first = selected();
  expect(first.length).toBeGreaterThanOrEqual(900);
  expect(first.length).toBeLessThanOrEqual(1100);
  expect(selected()).toEqual(first);
  for (const value of ['-1', '1.1', 'NaN']) {
    expect(() => loadRuntimeConfig({ OTEL_TRACES_SAMPLER_ARG: value })).toThrow(/OTEL_TRACES_SAMPLER_ARG/);
  }
});

it('honors the parent decision for both spans and retains local server errors at ratio zero', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'http://127.0.0.1:4318/v1/traces');
  vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', '0');
  const record = vi.spyOn(OtlpTraceExporter.prototype, 'record').mockImplementation(() => {});
  try {
    const { server, startServer } = await import('../src/server.js');
    await startServer(0);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const run = async (flag?: string, experimentId = 'snapshot-isolation') => {
      const headers = new Headers({ 'content-type': 'application/json', tracestate: 'lab=abc' });
      if (flag) headers.set('traceparent', `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-${flag}`);
      const res = await fetch(`http://127.0.0.1:${address.port}/api/experiments/run`, {
        method: 'POST', headers, body: JSON.stringify({ experimentId }),
      });
      await res.arrayBuffer();
      expect(res.headers.get('tracestate')).toBe(flag ? 'lab=abc' : null);
      expect(res.headers.get('traceparent')?.split('-')[3]).toBe(flag ?? (res.status === 500 ? '01' : '00'));
      return res.status;
    };
    expect(await run()).toBe(200);
    expect(await run('00')).toBe(200);
    expect(record).not.toHaveBeenCalled();
    expect(await run('01')).toBe(200);
    expect(record).toHaveBeenCalledTimes(2);
    for (const [span] of record.mock.calls) expect(span.traceState).toBe('lab=abc');
    record.mockClear();
    vi.spyOn(CachingEngineLab.prototype, 'simulateStampedeWithoutMutex').mockRejectedValue(new Error('planned failure'));
    expect(await run('00', 'cache-stampede')).toBe(500);
    expect(record).not.toHaveBeenCalled();
    expect(await run(undefined, 'cache-stampede')).toBe(500);
    expect(record).toHaveBeenCalledTimes(2);
  } finally {
    await globalShutdownCoordinator.triggerShutdown('MANUAL');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 30000);
