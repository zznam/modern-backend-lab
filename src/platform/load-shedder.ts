/**
 * Adaptive load shedding driven by event-loop delay.
 *
 * When the event loop falls behind, every queued request waits longer. Rejecting new work early with
 * 503 keeps latency bounded for the requests already accepted, and lets a load balancer retry
 * elsewhere. Health and metrics endpoints are exempt so probes keep reporting while shedding.
 */
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { Request, RequestHandler } from 'express';
import { sendProblem } from './problem-details.js';

export interface LagSampler {
  /** Recent event-loop delay in milliseconds. */
  lagMs(): number;
  stop(): void;
}

/**
 * Samples p99 event-loop delay over fixed windows. A single long task affects one window, so the
 * shedder reacts to sustained overload rather than one slow request.
 */
export function createEventLoopLagSampler(windowMs = 1000): LagSampler {
  const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let last = 0;
  const timer = setInterval(() => {
    last = histogram.count > 0 ? histogram.percentile(99) / 1e6 : 0;
    histogram.reset();
  }, windowMs);
  timer.unref();
  return {
    lagMs: () => last,
    stop: () => { clearInterval(timer); histogram.disable(); },
  };
}

export interface LoadShedderOptions {
  enabled: boolean;
  maxLagMs: number;
  sampler: Pick<LagSampler, 'lagMs'>;
  exempt?: (req: Request) => boolean;
  onShed?: (req: Request, lagMs: number) => void;
}

export function createLoadShedder(options: LoadShedderOptions): RequestHandler & { overloaded(): boolean; lagMs(): number } {
  const overloaded = () => options.enabled && options.sampler.lagMs() > options.maxLagMs;
  const handler: RequestHandler = (req, res, next) => {
    if (!overloaded() || options.exempt?.(req)) return next();
    const lag = Math.round(options.sampler.lagMs());
    options.onShed?.(req, lag);
    res.setHeader('Retry-After', '1');
    sendProblem(req, res, 503, 'overloaded', `Server is overloaded (event-loop delay ${lag} ms). Try again shortly.`);
  };
  return Object.assign(handler, { overloaded, lagMs: () => options.sampler.lagMs() });
}
