import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

function percent(key: string, label: string, initial: number, min = 0, max = 100) {
  return field(key, label, '%', initial, min, max);
}

const reliability = section('Reliability');
const delivery = section('Delivery');
const observe = section('Observability');
const economics = section('Operations economics');

export const operationsCalculators: Calculator[] = [
  reliability('downtime-budget', 'Downtime budget', 'Find the outage time a time-based availability target allows in one reporting period.', [
    count('days', 'Reporting period', 'days', 30, 1, 366),
    percent('target', 'Availability target', 99.9),
  ], 'Allowed downtime', 'min', ({ days, target }) => days * 1440 * (100 - target) / 100,
  'Every minute carries equal weight, including nights and weekends.'),

  reliability('error-budget-burn', 'Error budget burn rate', 'Measure how quickly the current bad-request rate spends a request-based error budget.', [
    percent('bad', 'Observed bad requests', 0.5),
    percent('target', 'Successful request target', 99.9, 0, 99.99999),
  ], 'Burn rate', '×', ({ bad, target }) => bad / (100 - target),
  'A burn rate of 1 spends exactly one full budget over the objective window at steady traffic.'),

  reliability('serial-availability', 'Serial dependency path availability', 'Estimate the availability of a request path that needs two services to succeed.', [
    percent('first', 'First service availability', 99.95),
    percent('second', 'Second service availability', 99.9),
  ], 'Path availability', '%', ({ first, second }) => first * second / 100,
  'Both services must be up. Their failures occur independently.'),

  reliability('replica-availability', 'Redundant replica availability', 'Estimate service availability when any one replica can handle the request.', [
    percent('availability', 'Single replica availability', 99),
    count('replicas', 'Interchangeable replicas', 'replicas', 2, 1, 32),
  ], 'Service availability', '%', ({ availability, replicas }) =>
    -100 * Math.expm1(replicas * Math.log1p(-availability / 100)),
  'Replicas fail independently, and routing to a surviving replica succeeds immediately.'),

  reliability('repairable-availability', 'Availability from repair cycles', 'Estimate long-run service availability from uptime and repair duration.', [
    field('uptime', 'Mean uptime between outages', 'h', 720, 0.001, 1_000_000),
    field('repair', 'Mean repair time', 'h', 2, 0, 100_000),
  ], 'Long-run availability', '%', ({ uptime, repair }) => 100 * uptime / (uptime + repair),
  'The service alternates between an up period and a repair period. Mean uptime excludes repair.'),

  reliability('incident-free-window', 'Incident-free change window', 'Estimate the chance that ordinary incidents will leave a planned change window uninterrupted.', [
    field('frequency', 'Mean incident frequency', 'incidents/day', 0.2, 0, 10_000),
    field('hours', 'Change window', 'h', 8, 0, 8784),
  ], 'Chance of zero incidents', '%', ({ frequency, hours }) => 100 * Math.exp(-frequency * hours / 24),
  'Incident arrivals follow a Poisson process with a constant rate throughout the change window.'),

  reliability('recovery-margin', 'Recovery objective margin', 'Check how much of the recovery deadline remains after detection, restoration and verification.', [
    field('objective', 'Recovery time objective', 'min', 60, 0, 525_600),
    field('detect', 'Detection delay', 'min', 5, 0, 525_600),
    field('restore', 'Restoration time', 'min', 30, 0, 525_600),
    field('verify', 'Verification time', 'min', 10, 0, 525_600),
  ], 'Time remaining', 'min', ({ objective, detect, restore, verify }) => objective - detect - restore - verify,
  'The three stages run sequentially. A negative margin measures the missed deadline.'),

  reliability('customer-outage-impact', 'Customer outage impact', 'Account for both the initial outage and gradual restoration when reporting customer impact.', [
    count('customers', 'Initially affected customers', 'customers', 1000, 0, 100_000_000),
    field('full', 'Time before restoration begins', 'min', 10, 0, 43_200),
    field('ramp', 'Time to restore everyone', 'min', 20, 0, 43_200),
  ], 'Customer impact', 'customer-min', ({ customers, full, ramp }) => customers * (full + ramp / 2),
  'The affected population stays constant initially, then declines linearly to zero.'),

  reliability('zone-failover-load', 'Zone failover utilization', 'Check whether the surviving zones can carry the full load after losing one zone.', [
    count('zones', 'Equal-capacity zones', 'zones', 3, 2, 100),
    percent('load', 'Normal utilization per zone', 55),
  ], 'Utilization after failover', '%', ({ zones, load }) => load * zones / (zones - 1),
  'Load redistributes evenly across surviving zones. Above 100% indicates insufficient capacity.'),

  delivery('canary-detection-sample', 'Canary detection sample', 'Set the minimum canary traffic sample needed to see at least one regression at a given failure rate.', [
    percent('failure', 'Regression failure probability per request', 1, 0.00001, 100),
    percent('confidence', 'Desired detection probability', 95, 0.001, 99.99999),
  ], 'Minimum canary sample', 'requests', ({ failure, confidence }) => failure === 100 ? 1 :
    Math.ceil(Math.log1p(-confidence / 100) / Math.log1p(-failure / 100)),
  'Requests are independent. One observed failure detects the regression.'),

  delivery('rollout-duration', 'Rolling update duration', 'Estimate how long a batched rollout takes including the soak between waves.', [
    count('fleet', 'Instances to replace', 'instances', 24, 1),
    count('batch', 'Instances per wave', 'instances', 5, 1),
    field('wave', 'Replacement and readiness per wave', 'min', 3, 0, 10_080),
    field('soak', 'Soak between waves', 'min', 2, 0, 10_080),
  ], 'Rollout duration', 'min', ({ fleet, batch, wave, soak }) => {
    const waves = Math.ceil(fleet / batch);
    return waves * wave + (waves - 1) * soak;
  }, 'Waves run sequentially, and the rollout ends as soon as the final wave becomes ready.'),

  delivery('rollout-surge', 'Rolling update surge capacity', 'Reserve room for temporary replicas while replacing a deployment.', [
    count('desired', 'Steady-state replicas', 'replicas', 10, 1),
    percent('surge', 'Allowed surge', 25),
  ], 'Peak planned replicas', 'replicas', ({ desired, surge }) => desired + Math.ceil(desired * surge / 100),
  'The controller rounds the surge allowance up. Terminating replicas have already released their capacity.'),

  delivery('test-shards', 'Test shard count', 'Choose enough CI shards to fit parallelizable test work into its execution budget.', [
    field('work', 'Total serial test work', 'runner-min', 120, 0.001, 1_000_000),
    field('budget', 'Execution budget after setup', 'min', 15, 0.001, 10_080),
    percent('efficiency', 'Effective shard utilization', 80, 0.1),
  ], 'Required shards', 'shards', ({ work, budget, efficiency }) => Math.ceil(work * 100 / (budget * efficiency)),
  'Test work can be divided evenly, and the execution budget already excludes fixed startup time.'),

  delivery('ci-flake', 'CI false failure probability', 'Estimate how often a healthy build still fails after automatic test retries.', [
    percent('flake', 'Per-attempt flake probability', 2),
    count('retries', 'Additional retries per test', 'retries', 1, 0, 10),
    count('tests', 'Tests in the build', 'tests', 500, 1),
  ], 'False build failure probability', '%', ({ flake, retries, tests }) =>
    -100 * Math.expm1(tests * Math.log1p(-((flake / 100) ** (retries + 1)))),
  'All tests and retry attempts flake independently at the same rate. Any exhausted test fails the build.'),

  delivery('ci-critical-path', 'Pipeline critical path', 'Predict wall time for two parallel quality gates between a build and a release.', [
    field('build', 'Build duration', 'min', 8, 0, 10_080),
    field('unit', 'Unit gate duration', 'min', 5, 0, 10_080),
    field('integration', 'Integration gate duration', 'min', 14, 0, 10_080),
    field('release', 'Release duration', 'min', 3, 0, 10_080),
  ], 'Time to release', 'min', ({ build, unit, integration, release }) =>
    build + Math.max(unit, integration) + release,
  'Both gates start when the build finishes, each has a dedicated runner, and release waits for both.'),

  delivery('canary-blast-radius', 'Canary impact before rollback', 'Estimate request failures attributable to a canary before traffic is rolled back.', [
    field('rate', 'Fleet traffic', 'requests/s', 5000, 0, 10_000_000),
    percent('share', 'Traffic routed to canary', 5),
    percent('excess', 'Additional failures on canary', 2),
    field('delay', 'Time to remove canary traffic', 's', 120, 0, 86_400),
  ], 'Expected extra failed requests', 'requests', ({ rate, share, excess, delay }) =>
    rate * delay * (share / 100) * (excess / 100),
  'Traffic and routing shares are constant. The additional failure rate is measured above the baseline.'),

  delivery('release-backlog', 'Release train backlog', 'Count changes still waiting after a fixed number of release trains.', [
    count('waiting', 'Changes already waiting', 'changes', 36),
    count('trains', 'Scheduled trains', 'trains', 4, 0, 1000),
    count('arrivals', 'New changes before each train', 'changes/train', 4),
    count('capacity', 'Promotion capacity per train', 'changes/train', 10),
  ], 'Changes still waiting', 'changes', ({ waiting, trains, arrivals, capacity }) =>
    Math.max(0, waiting + trains * (arrivals - capacity)),
  'Each train adds the same number of newly ready changes before promoting as many waiting changes as capacity permits.'),

  observe('health-probe-delay', 'Health probe detection delay', 'Bound the time to declare an unhealthy target after consecutive failed probes.', [
    field('interval', 'Idle time between probes', 's', 10, 0, 86_400),
    field('timeout', 'Duration of each failed probe', 's', 2, 0.001, 3600),
    count('failures', 'Consecutive failures required', 'probes', 3, 1, 100),
  ], 'Worst-case detection delay', 's', ({ interval, timeout, failures }) => failures * (interval + timeout),
  'The fault starts just after a successful probe completes. The scheduler waits the idle interval after each completed probe.'),

  observe('metric-cardinality', 'Metric label cardinality', 'Estimate fleet-wide series for a metric labeled by route, status class and instance.', [
    count('routes', 'Distinct route templates', 'routes', 20, 1, 100_000),
    count('statuses', 'Distinct status values', 'values', 5, 1, 1000),
    count('instances', 'Reporting instances', 'instances', 10, 1, 100_000),
  ], 'Potential active series', 'series', ({ routes, statuses, instances }) => routes * statuses * instances,
  'Each instance emits all combinations of the route and status labels for one metric name.'),

  observe('histogram-series', 'Classic histogram expansion', 'Budget time series for a classic cumulative histogram and its labels.', [
    count('buckets', 'Finite bucket boundaries', 'boundaries', 10, 0, 1000),
    count('labels', 'Observed label combinations', 'sets', 50, 1, 1_000_000),
  ], 'Histogram time series', 'series', ({ buckets, labels }) => (buckets + 3) * labels,
  'Each label set exports each finite bucket, the positive-infinity bucket, a count and a sum.'),

  observe('scrape-ingestion', 'Metric sample ingestion', 'Plan the daily ingest volume implied by the scrape cadence.', [
    count('series', 'Active time series across targets', 'series', 100_000, 0, 100_000_000),
    field('interval', 'Scrape interval', 's', 15, 0.1, 86_400),
  ], 'Average daily samples', 'samples/day', ({ series, interval }) => series * 86_400 / interval,
  'All series are scraped successfully once per interval at a constant cadence.'),

  observe('trace-sampling-budget', 'Trace sampling budget', 'Find the highest head-sampling percentage an exporter can sustain.', [
    field('traffic', 'Incoming traced traffic', 'requests/s', 2000, 0.001, 10_000_000),
    field('spans', 'Mean spans per sampled request', 'spans/request', 8, 1, 100_000),
    field('capacity', 'Exporter budget', 'spans/s', 1000, 0, 100_000_000),
  ], 'Maximum sampling rate', '%', ({ capacity, traffic, spans }) => Math.min(100, 100 * capacity / (traffic * spans)),
  'The sampler retains complete traces. Sampled and unsampled requests have the same mean span count.'),

  observe('log-index-volume', 'Indexed log volume', 'Estimate the daily payload that reaches a log index after filtering.', [
    field('events', 'Incoming log events', 'events/s', 1000, 0, 10_000_000),
    field('bytes', 'Mean serialized event size', 'B/event', 900, 1, 10_000_000),
    percent('kept', 'Events retained by filters', 20),
  ], 'Daily indexed payload', 'GB/day', ({ events, bytes, kept }) => events * bytes * (kept / 100) * 86_400 / 1e9,
  'GB is decimal. Retained events have the stated mean size, before compression or index overhead.'),

  observe('synthetic-probe-traffic', 'Synthetic monitoring traffic', 'Measure the request load that scheduled multi-region synthetic journeys add to an application.', [
    count('regions', 'Monitoring regions', 'regions', 4, 1, 1000),
    count('requests', 'Requests per journey', 'requests', 5, 1, 10_000),
    field('interval', 'Time between journeys in each region', 'min', 5, 0.01, 1440),
  ], 'Synthetic monitoring volume', 'requests/day', ({ regions, requests, interval }) => regions * requests * 1440 / interval,
  'Each region runs one journey every interval with no retries. The result is a long-run daily average.'),

  observe('alert-forecast-precision', 'Alert precision forecast', 'Predict the share of alerts that represent a real fault given its base rate.', [
    percent('prevalence', 'Intervals with a real fault', 1),
    percent('sensitivity', 'Alert rate during real faults', 95, 0.001),
    percent('falsePositive', 'Alert rate in healthy intervals', 2, 0.001),
  ], 'Alerts corresponding to real faults', '%', ({ prevalence, sensitivity, falsePositive }) => {
    const real = prevalence * sensitivity;
    return 100 * real / (real + (100 - prevalence) * falsePositive);
  }, 'Each interval has a single binary fault state. Sensitivity and false-positive rate stay constant.'),

  observe('percentile-rank', 'Latency percentile sample rank', 'Find which sorted observation represents a latency percentile in a finite reporting window.', [
    count('samples', 'Recorded observations', 'requests', 350, 1, 100_000_000),
    percent('percentile', 'Desired percentile', 99, 0.000001),
  ], 'One-based rank in sorted samples', 'position', ({ samples, percentile }) => Math.ceil(samples * percentile / 100),
  'The nearest-rank convention rounds up after sorting observations from fastest to slowest.'),

  economics('toil-payback', 'Toil automation payback', 'Estimate how long an automation takes to repay its initial engineering effort.', [
    field('build', 'Engineering time to build automation', 'h', 24, 0, 100_000),
    field('saved', 'Net manual effort saved per execution', 'min', 15, 0.001, 10_080),
    field('frequency', 'Executions per week', 'runs/week', 8, 0.001, 1_000_000),
  ], 'Time to recover build effort', 'weeks', ({ build, saved, frequency }) => build * 60 / (saved * frequency),
  'Net savings include ongoing maintenance. Run frequency and savings per execution remain constant.'),

  economics('serverless-compute-cost', 'Function compute charge', 'Calculate duration-based function charges after per-invocation billing rounding.', [
    count('calls', 'Invocations in period', 'calls', 1_000_000, 0, 100_000_000),
    field('duration', 'Duration per invocation', 'ms', 155, 0.001, 3_600_000),
    count('quantum', 'Billing increment', 'ms', 100, 1, 60_000),
    field('memory', 'Allocated memory', 'GiB', 0.5, 0.001, 1024),
    field('price', 'Price per GiB-second', 'USD/GiB-s', 0.00002, 0, 100),
  ], 'Duration charge', 'USD', ({ calls, duration, quantum, memory, price }) =>
    calls * Math.ceil(duration / quantum) * quantum / 1000 * memory * price,
  'All invocations have the specified duration. Pricing covers allocated memory over billed time, before fees and credits.'),

  economics('commitment-break-even', 'Capacity commitment break-even', 'Find the utilization at which an all-hours commitment matches pay-as-you-go spending.', [
    field('committed', 'Committed price per calendar hour', 'USD/h', 0.36, 0, 10_000),
    field('onDemand', 'On-demand price per used hour', 'USD/h', 0.6, 0.00001, 10_000),
  ], 'Break-even utilization', '%', ({ committed, onDemand }) => 100 * committed / onDemand,
  'Both options provide identical capacity. Above 100% means the commitment cannot break even within the period.'),

  economics('tiered-egress', 'Tiered egress bill', 'Price a period of outbound traffic across a free allowance and two metered tiers.', [
    field('total', 'Outbound traffic', 'GB', 2500, 0, 100_000_000),
    field('free', 'Free allowance', 'GB', 100, 0, 100_000_000),
    field('width', 'First paid tier allowance', 'GB', 1000, 0, 100_000_000),
    field('first', 'First tier unit price', 'USD/GB', 0.09, 0, 100),
    field('next', 'Subsequent tier unit price', 'USD/GB', 0.06, 0, 100),
  ], 'Egress charge', 'USD', ({ total, free, width, first, next }) => {
    const billable = Math.max(0, total - free);
    return Math.min(billable, width) * first + Math.max(0, billable - width) * next;
  }, 'The free allowance applies first, and each paid unit is billed once in its marginal tier.'),

  economics('successful-request-unit-cost', 'Successful request unit cost', 'Measure cost efficiency against successful requests delivered to customers.', [
    field('spend', 'Service spend for period', 'USD', 4000, 0, 1_000_000_000),
    field('millions', 'Requests in period', 'million requests', 80, 0.000001, 1_000_000),
    percent('success', 'Successful request share', 99.9, 0.0001),
  ], 'Cost per million successful requests', 'USD/million', ({ spend, millions, success }) => spend / (millions * success / 100),
  'Service spend and traffic cover the same reporting period and service boundary.'),

  economics('period-spend-forecast', 'Period spend forecast', 'Forecast the final infrastructure bill from spend so far and expected changes in the daily run rate.', [
    field('spend', 'Spend accrued so far', 'USD', 10_000, 0, 1_000_000_000),
    count('elapsed', 'Completed days', 'days', 10, 1, 366),
    count('remaining', 'Days remaining', 'days', 20, 0, 366),
    field('factor', 'Future daily spend multiplier', '×', 1.2, 0, 100),
  ], 'Forecast period spend', 'USD', ({ spend, elapsed, remaining, factor }) => spend + spend / elapsed * factor * remaining,
  'Past spend is fully accrued, and each remaining day spends the adjusted historical daily average.'),

  economics('coverage-roster', 'On-call rotation size', 'Size the roster for a coverage window while respecting the per-person duty budget.', [
    field('coverage', 'Weekly coverage window', 'h/week', 168, 0, 168),
    count('seats', 'People on duty concurrently', 'people', 2, 1, 1000),
    field('budget', 'Available duty per person per week', 'h/week', 24, 0.1, 168),
  ], 'Minimum roster size', 'people', ({ coverage, seats, budget }) =>
    coverage === 0 ? 0 : Math.max(seats, Math.ceil(coverage * seats / budget)),
  'Duty can be split across flexible shifts. Each concurrent seat requires a different person.'),

  economics('sla-credit-exposure', 'Service credit exposure', 'Estimate the credits owed for one incident when a contractual credit tier is triggered.', [
    count('accounts', 'Eligible affected accounts', 'accounts', 50, 0, 1_000_000),
    field('invoice', 'Mean eligible monthly charge', 'USD/account', 400, 0, 10_000_000),
    percent('credit', 'Contract credit for incident tier', 10),
  ], 'Exposure at selected tier', 'USD', ({ accounts, invoice, credit }) => accounts * invoice * credit / 100,
  'All listed accounts qualify for the same credit tier. The invoice amount is the eligible charge after exclusions.'),

  economics('incident-response-labor', 'Incident response labor', 'Estimate labor cost for an incident with responders working through containment and follow-up.', [
    count('responders', 'Responders during containment', 'people', 5, 1, 1000),
    field('duration', 'Containment effort per responder', 'h', 2, 0, 10_000),
    field('followup', 'Combined follow-up effort', 'person-h', 8, 0, 100_000),
    field('rate', 'Blended labor cost', 'USD/person-h', 75, 0, 10_000),
  ], 'Response labor cost', 'USD', ({ responders, duration, followup, rate }) => (responders * duration + followup) * rate,
  'All containment responders work the full duration. Follow-up effort is already summed across people.'),
];
