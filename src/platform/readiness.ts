/**
 * Dependency checks behind the readiness probe.
 *
 * Every replica sees an outage of a shared dependency at once. If an optional one made them all
 * unready, a cache outage would become a full outage, so only a required dependency does.
 */
import type { AdapterHealthStatus } from '../02-api-security-db/adapters/dual-mode-adapters.js';

export interface Dependency { service: AdapterHealthStatus['service']; required: boolean; check: () => Promise<AdapterHealthStatus> }
export type DependencyHealth = AdapterHealthStatus & { required: boolean };

export interface DependencyReport<K extends string> {
  dependencies: Record<K, DependencyHealth>;
  /** Every required dependency is available. */
  serving: boolean;
  /** Some dependency, required or not, is unavailable. */
  degraded: boolean;
}

interface Options { reuseMs?: number; timeoutMs?: number; now?: () => number }

export class DependencyMonitor<K extends string> {
  private readonly last = new Map<K, { at: number; result: Promise<DependencyHealth> }>();
  private readonly reuseMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly dependencies: Record<K, Dependency>, options: Options = {}) {
    this.reuseMs = options.reuseMs ?? 1000;
    // Kubernetes gives the probe two seconds, so a silent dependency must be reported before that.
    this.timeoutMs = options.timeoutMs ?? 1000;
    this.now = options.now ?? (() => performance.now());
  }

  async report(): Promise<DependencyReport<K>> {
    const names = Object.keys(this.dependencies) as K[];
    const results = await Promise.all(names.map(name => this.recent(name)));
    const dependencies = Object.fromEntries(names.map((name, i) => [name, results[i]])) as Record<K, DependencyHealth>;
    const down = results.filter(result => result.status === 'DISCONNECTED');
    return { dependencies, serving: !down.some(result => result.required), degraded: down.length > 0 };
  }

  /** Probes that arrive together, or within the reuse period, share one check. */
  private recent(name: K): Promise<DependencyHealth> {
    const previous = this.last.get(name);
    if (previous && this.now() - previous.at < this.reuseMs) return previous.result;
    const result = this.check(name);
    this.last.set(name, { at: this.now(), result });
    return result;
  }

  private async check(name: K): Promise<DependencyHealth> {
    const { service, required, check } = this.dependencies[name];
    let timer: NodeJS.Timeout | undefined;
    const unavailable = (error: string): AdapterHealthStatus => (
      { service, mode: 'LIVE_DATABASE', status: 'DISCONNECTED', error });
    try {
      const health = await Promise.race([check(), new Promise<AdapterHealthStatus>(resolve => {
        timer = setTimeout(resolve, this.timeoutMs, unavailable('Health check timed out'));
      })]);
      return { ...health, required };
    } catch {
      return { ...unavailable('Health check failed'), required };
    } finally {
      clearTimeout(timer);
    }
  }
}
