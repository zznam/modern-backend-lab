import { action, defineLab, intField, reject, textField, rule } from './model.js';

type Rule = { thresholdMs: number; windowMinutes: number; consecutive: number };
type Sample = { minute: number; latencyMs: number };
type Evaluation = {
  minute: number; meanMs: number | null; samples: number; breaches: number;
  status: 'no-data' | 'inactive' | 'pending' | 'firing';
};
type Monitor = {
  minute: number; samples: Sample[]; rule: Rule; lastEvaluation: Evaluation | null;
  receiver: string; repeatMinutes: number; silencedUntil: number | null; acknowledgedBy: string | null;
  lastSent: number | null; deliveries: { minute: number; receiver: string; evaluatedMinute: number }[];
};

function windowStats(samples: Sample[], minute: number, width: number) {
  const window = samples.filter(sample => sample.minute > minute - width && sample.minute <= minute);
  return {
    samples: window.length,
    meanMs: window.length ? window.reduce((sum, sample) => sum + sample.latencyMs, 0) / window.length : null,
  };
}

function evaluate(samples: Sample[], minute: number, rule: Rule, previous: Evaluation | null): Evaluation {
  const stats = windowStats(samples, minute, rule.windowMinutes);
  const breaches = stats.meanMs !== null && stats.meanMs >= rule.thresholdMs ? (previous?.breaches ?? 0) + 1 : 0;
  let status: Evaluation['status'] = 'inactive';
  if (stats.meanMs === null) status = 'no-data';
  else if (breaches >= rule.consecutive) status = 'firing';
  else if (breaches > 0) status = 'pending';
  return { minute, ...stats, breaches, status };
}

const defaultRule: Rule = { thresholdMs: 200, windowMinutes: 1, consecutive: 2 };
const windowField = intField('windowMinutes', 'Trailing window (minutes)', defaultRule.windowMinutes, 1, 30);
const ruleFields = [
  intField('thresholdMs', 'Mean latency threshold (ms)', defaultRule.thresholdMs, 0, 60000),
  windowField, intField('consecutive', 'Consecutive breaching evaluations', defaultRule.consecutive, 1, 30),
];

function readRule(args: Record<string, string | number>): Rule {
  return { thresholdMs: Number(args.thresholdMs), windowMinutes: Number(args.windowMinutes), consecutive: Number(args.consecutive) };
}

const op = action<Monitor>;
export const alertEvaluator = defineLab<Monitor>({
  id: 'alert-evaluator', title: 'Metric alert evaluator', area: 'Control planes',
  description: 'Evaluate a rolling mean latency once per logical minute. Compare pending and firing states, test candidate rules against history, and control repeat notifications.',
  initial: () => ({ minute: 0, samples: [], rule: { ...defaultRule }, lastEvaluation: null, receiver: 'on-call',
    repeatMinutes: 5, silencedUntil: null, acknowledgedBy: null, lastSent: null, deliveries: [] }),
  example: [
    { action: 'record' }, { action: 'evaluate' }, { action: 'record' }, { action: 'evaluate' },
    { action: 'notify' }, { action: 'acknowledge' }, { action: 'record', args: { latencyMs: 50 } },
    { action: 'evaluate' }, { action: 'backtest', args: { consecutive: 1 } },
  ],
  invariants: [
    rule('Samples are kept in time order and never come from the future', s => s.samples.every((sample, i) =>
      sample.minute <= s.minute && (!i || sample.minute >= s.samples[i - 1].minute))),
    rule('A notification is sent only while the alert is firing', (s, before) =>
      s.deliveries.length <= before.deliveries.length || before.lastEvaluation?.status === 'firing'),
  ],
  actions: [
    op('record', 'Record a latency sample', 'Append an observation in the current logical minute. Each sample has equal weight in the window.',
      [intField('latencyMs', 'Observed latency (ms)', 300, 0, 60000)], (s, a) => {
        s.samples.push({ minute: s.minute, latencyMs: Number(a.latencyMs) });
        return `Recorded ${a.latencyMs} ms in minute ${s.minute}.`;
      }),
    op('inspect-window', 'Inspect the current metric window', 'Preview the sample count and mean for a trailing window through the open minute.',
      [windowField], (s, a) => {
        const stats = windowStats(s.samples, s.minute, Number(a.windowMinutes));
        if (stats.meanMs === null) return 'The selected window contains no latency samples.';
        return `The selected window contains ${stats.samples} samples with a mean of ${stats.meanMs.toFixed(2)} ms.`;
      }),
    op('configure', 'Install an alert rule', 'Set the inclusive mean threshold, window length, and required streak. Start fresh evaluation state and retain sample history.',
      ruleFields, (s, a) => {
        s.rule = readRule(a);
        s.lastEvaluation = null;
        s.acknowledgedBy = null;
        s.lastSent = null;
        return `Installed a ${s.rule.windowMinutes}-minute mean threshold of ${s.rule.thresholdMs} ms for ${s.rule.consecutive} consecutive evaluations.`;
      }),
    op('evaluate', 'Evaluate and close the minute', 'Evaluate the trailing mean, then open the next minute. An empty window or a mean below threshold clears the breach streak.',
      [], s => {
        const result = evaluate(s.samples, s.minute, s.rule, s.lastEvaluation);
        if (result.status !== 'firing') {
          s.acknowledgedBy = null;
          s.lastSent = null;
        }
        s.lastEvaluation = result;
        s.minute += 1;
        if (s.silencedUntil !== null && s.silencedUntil <= s.minute) s.silencedUntil = null;
        const reading = result.meanMs === null ? 'no samples' : `mean ${result.meanMs.toFixed(2)} ms`;
        return `Minute ${result.minute}: ${result.status} (${reading}, ${result.breaches} consecutive breaches).`;
      }),
    op('backtest', 'Backtest a candidate rule', 'Simulate a candidate against every closed minute and report firing transitions. The live evaluator keeps its current rule.',
      ruleFields, (s, a) => {
        if (!s.minute) reject('Close at least one minute before backtesting.');
        const rule = readRule(a);
        const starts: number[] = [];
        let previous: Evaluation | null = null;
        for (let minute = 0; minute < s.minute; minute++) {
          const result = evaluate(s.samples, minute, rule, previous);
          if (result.status === 'firing' && previous?.status !== 'firing') starts.push(minute);
          previous = result;
        }
        return starts.length ? `Candidate began firing at minute(s) ${starts.join(', ')} across ${s.minute} evaluated minutes.`
          : `Candidate never fired across ${s.minute} evaluated minutes.`;
      }),
    op('delivery-policy', 'Set the notification receiver and repeat interval', 'Route the next eligible delivery and set how long an ongoing firing alert waits between notifications.',
      [textField('receiver', 'Receiver', 'platform-on-call'), intField('repeatMinutes', 'Repeat interval (minutes)', 5, 1, 60)], (s, a) => {
        s.receiver = String(a.receiver);
        s.repeatMinutes = Number(a.repeatMinutes);
        return `Notifications go to ${s.receiver}, with repeats eligible every ${s.repeatMinutes} minutes.`;
      }),
    op('silence', 'Set a notification silence', 'Suppress delivery for a logical duration. Use zero to clear the silence. Metric evaluation continues.',
      [intField('minutes', 'Silence duration (minutes)', 2, 0, 60)], (s, a) => {
        const duration = Number(a.minutes);
        s.silencedUntil = duration ? s.minute + duration : null;
        return s.silencedUntil === null ? 'Cleared the notification silence.' : `Delivery is silenced until minute ${s.silencedUntil}.`;
      }),
    op('notify', 'Dispatch a firing notification', 'Deliver a simulated page for a firing alert if the silence, acknowledgement, and repeat policy permit it.',
      [], s => {
        if (s.lastEvaluation?.status !== 'firing') reject('A firing evaluation is required for notification.');
        if (s.silencedUntil !== null) return `Delivery suppressed by silence until minute ${s.silencedUntil}.`;
        if (s.acknowledgedBy !== null) return `Delivery suppressed by ${s.acknowledgedBy}’s acknowledgement.`;
        if (s.lastSent !== null && s.minute < s.lastSent + s.repeatMinutes) {
          return `Repeat delivery is eligible at minute ${s.lastSent + s.repeatMinutes}.`;
        }
        s.lastSent = s.minute;
        s.deliveries.push({ minute: s.minute, receiver: s.receiver, evaluatedMinute: s.lastEvaluation.minute });
        return `Delivered the firing alert to ${s.receiver} at minute ${s.minute}.`;
      }),
    op('acknowledge', 'Acknowledge the firing episode', 'Record who is responding and suppress further notifications until the alert clears or the rule is replaced.',
      [textField('responder', 'Responder', 'Alex')], (s, a) => {
        if (s.lastEvaluation?.status !== 'firing') reject('Only a firing alert can be acknowledged.');
        if (s.acknowledgedBy !== null) reject('This firing episode is already acknowledged.');
        s.acknowledgedBy = String(a.responder);
        return `${s.acknowledgedBy} acknowledged the firing episode.`;
      }),
  ],
});
