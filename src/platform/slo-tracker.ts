/**
 * Live availability SLO for this server, with multiwindow burn-rate alerting.
 *
 * Request outcomes are counted in one-minute buckets covering six hours. For each window the
 * tracker reports availability and burn rate: how many times faster than allowed the error budget
 * is being spent (1 means exactly on budget). It applies the same paging rules as the
 * `slo-burn-rate` lab and Google's SRE workbook:
 *   - fast burn: the 1-hour and 5-minute windows both burn faster than 14.4 (2% of a 30-day budget per hour)
 *   - slow burn: the 6-hour and 30-minute windows both burn faster than 6
 * Requiring the short window too means an alert clears soon after the errors stop.
 *
 * Server errors (5xx, including shed and timed-out requests) spend the budget; 4xx responses,
 * including 429 rate limiting, are the client's and do not.
 */
export interface SloWindow {
  window: string;
  requests: number;
  errors: number;
  availability: number | null;
  burnRate: number;
}

export interface SloSnapshot {
  objective: number;
  windows: SloWindow[];
  alerts: { fastBurn: boolean; slowBurn: boolean };
  /** Share of the 6-hour window's error budget still unspent, from 1 down to 0. */
  errorBudgetRemaining: number;
}

const MINUTE = 60_000;
const BUCKETS = 360;
const WINDOWS: Array<[string, number]> = [['5m', 5], ['30m', 30], ['1h', 60], ['6h', 360]];

class RollingBudget {
  private readonly totals = new Float64Array(BUCKETS);
  private readonly errors = new Float64Array(BUCKETS);
  private readonly minuteOf = new Float64Array(BUCKETS).fill(-1);

  constructor(private readonly objective: number, private readonly clock: () => number = Date.now) {
    if (!(objective > 0 && objective < 1)) throw new Error('SLO objective must be between 0 and 1');
  }

  record(missed: boolean): void {
    const minute = Math.floor(this.clock() / MINUTE);
    const slot = minute % BUCKETS;
    if (this.minuteOf[slot] !== minute) {
      this.minuteOf[slot] = minute;
      this.totals[slot] = 0;
      this.errors[slot] = 0;
    }
    this.totals[slot]++;
    if (missed) this.errors[slot]++;
  }

  private sum(minutes: number): { requests: number; errors: number } {
    const current = Math.floor(this.clock() / MINUTE);
    let requests = 0;
    let errors = 0;
    for (let minute = current - minutes + 1; minute <= current; minute++) {
      const slot = ((minute % BUCKETS) + BUCKETS) % BUCKETS;
      if (this.minuteOf[slot] !== minute) continue;
      requests += this.totals[slot];
      errors += this.errors[slot];
    }
    return { requests, errors };
  }

  snapshot(): SloSnapshot {
    const budget = 1 - this.objective;
    const windows = WINDOWS.map(([window, minutes]): SloWindow => {
      const { requests, errors } = this.sum(minutes);
      const errorRate = requests === 0 ? 0 : errors / requests;
      return {
        window, requests, errors,
        availability: requests === 0 ? null : round(1 - errorRate, 6),
        burnRate: round(errorRate / budget, 3),
      };
    });
    const burn = Object.fromEntries(windows.map(w => [w.window, w.burnRate]));
    const sixHours = windows[3];
    return {
      objective: this.objective,
      windows,
      alerts: {
        fastBurn: burn['1h'] > 14.4 && burn['5m'] > 14.4,
        slowBurn: burn['6h'] > 6 && burn['30m'] > 6,
      },
      errorBudgetRemaining: sixHours.requests === 0 ? 1 : round(Math.max(0, 1 - sixHours.burnRate), 4),
    };
  }
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export class SloTracker {
  private readonly observedSince: string;
  private readonly availability: RollingBudget;
  private readonly latency: RollingBudget;

  constructor(objective: number, clock: () => number = Date.now, private readonly targetMs = 300) {
    this.observedSince = new Date(clock()).toISOString();
    this.availability = new RollingBudget(objective, clock);
    this.latency = new RollingBudget(0.999, clock);
  }

  /** Omit duration for experiment execution, persistent streams and untimed observations. */
  record(statusCode: number, durationMs?: number): 'fast' | 'slow' | undefined {
    this.availability.record(statusCode >= 500);
    if (durationMs === undefined) return;
    const slow = durationMs >= this.targetMs;
    this.latency.record(slow);
    return slow ? 'slow' : 'fast';
  }

  snapshot() {
    const { windows, ...budget } = this.latency.snapshot();
    return {
      ...this.availability.snapshot(),
      observedSince: this.observedSince,
      latency: {
        ...budget, targetMs: this.targetMs,
        windows: windows.map(({ window, requests, errors, availability, burnRate }) =>
          ({ window, requests, slow: errors, fractionUnderTarget: availability, burnRate })),
      },
    };
  }
}
