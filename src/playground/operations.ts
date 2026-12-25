import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';
import type { Lab } from './model.js';

type Candidate = {
  version: string;
  phase: 'staged' | 'serving' | 'paused';
  probe: 'untested' | 'pass' | 'fail';
  trafficPercent: number;
};
type Deployment = {
  stable: string;
  previous: string | null;
  candidate: Candidate | null;
  lastRequest: { bucket: number; version: string } | null;
};

function candidateOf(state: Deployment): Candidate {
  return state.candidate ?? reject('Stage a candidate version first.');
}

const deploy = action<Deployment>;
const deployment = defineLab<Deployment>({
  id: 'staged-deployment', title: 'Staged deployment', area: 'Service operations',
  description: 'Release a candidate beside a stable version. Probe it, steer requests by traffic bucket, and recover from a failed rollout.',
  initial: () => ({ stable: 'v1', previous: null, candidate: null, lastRequest: null }),
  invariants: [
    rule('A staged version receives no traffic', s => s.candidate?.phase !== 'staged' || s.candidate.trafficPercent === 0),
    rule('Only a version that passed its probe becomes stable', (s, before) =>
      s.stable === before.stable || s.stable === before.previous || (s.stable === before.candidate?.version && before.candidate.probe === 'pass')),
  ],
  actions: [
    deploy('stage', 'Stage a version', 'Prepare a separate candidate with zero traffic.', [textField('version', 'Candidate version', 'v2')], (s, a) => {
      const version = String(a.version);
      if (s.candidate) reject('Finish the active rollout before staging another version.');
      if (version === s.stable) reject('Choose a version different from the stable release.');
      s.candidate = { version, phase: 'staged', probe: 'untested', trafficPercent: 0 };
      return `Staged ${version} alongside ${s.stable}.`;
    }),
    deploy('probe', 'Record a rollout health check', 'A failed check blocks promotion and traffic increases. The current traffic split stays in effect until you roll back.',
      [choiceField('result', 'Probe result', 'pass', ['pass', 'fail'])], (s, a) => {
        const candidate = candidateOf(s);
        candidate.probe = a.result === 'pass' ? 'pass' : 'fail';
        return `${candidate.version} recorded a ${candidate.probe} result.`;
      }),
    deploy('start-canary', 'Start the canary', 'Admit a small initial cohort to a ready candidate.',
      [intField('percent', 'Initial traffic (%)', 10, 1, 20)], (s, a) => {
        const c = candidateOf(s);
        if (c.phase !== 'staged' || c.probe !== 'pass') reject('The staged candidate needs a passing readiness probe.');
        c.phase = 'serving';
        c.trafficPercent = Number(a.percent);
        return `${c.trafficPercent}% of traffic now reaches ${c.version}.`;
      }),
    deploy('route', 'Route a request', 'Route a reproducible request bucket from 0 to 99 using the current traffic allocation.',
      [intField('bucket', 'Request bucket', 5, 0, 99)], (s, a) => {
        const bucket = Number(a.bucket);
        const version = s.candidate && bucket < s.candidate.trafficPercent ? s.candidate.version : s.stable;
        s.lastRequest = { bucket, version };
        return `Bucket ${bucket} reached ${version}.`;
      }),
    deploy('shift', 'Expand candidate traffic', 'Increase the serving candidate’s traffic allocation after a passing probe.',
      [intField('percent', 'New allocation (%)', 100, 1, 100)], (s, a) => {
        const c = candidateOf(s);
        if (c.phase !== 'serving' || c.probe !== 'pass') reject('Traffic expansion requires a serving candidate with a passing probe.');
        const percent = Number(a.percent);
        if (percent <= c.trafficPercent) reject('Set an allocation higher than the current candidate traffic.');
        c.trafficPercent = percent;
        return `${c.version} now receives ${percent}% of traffic.`;
      }),
    deploy('pause', 'Pause the rollout', 'Freeze the current allocation while you investigate an unexpected signal.', [], s => {
      const c = candidateOf(s);
      if (c.phase !== 'serving') reject('Start a canary before pausing traffic expansion.');
      c.phase = 'paused';
      return `Paused at ${c.trafficPercent}%. Existing routing continues.`;
    }),
    deploy('resume', 'Resume the rollout', 'Reopen a paused rollout after checking candidate health.', [], s => {
      const c = candidateOf(s);
      if (c.phase !== 'paused' || c.probe !== 'pass') reject('A paused candidate needs a passing probe to resume.');
      c.phase = 'serving';
      return `Traffic expansion resumed for ${c.version}.`;
    }),
    deploy('promote', 'Promote to stable', 'Commit a fully rolled-out version as the new stable release.', [], s => {
      const c = candidateOf(s);
      if (c.phase !== 'serving' || c.trafficPercent !== 100 || c.probe !== 'pass') {
        reject('Promotion requires a serving, healthy candidate receiving 100% of traffic.');
      }
      s.previous = s.stable;
      s.stable = c.version;
      s.candidate = null;
      return `Promoted ${s.stable}. The previous stable version is available for rollback.`;
    }),
    deploy('rollback', 'Roll back the release', 'Withdraw the active candidate, or restore the previous version after promotion.', [], s => {
      if (s.candidate) {
        s.candidate = null;
      } else {
        s.stable = s.previous ?? reject('There is no candidate or previous stable release to roll back.');
        s.previous = null;
      }
      return `All traffic returned to ${s.stable}.`;
    }),
  ],
  example: [{ action: 'stage' }, { action: 'probe' }, { action: 'start-canary' }, { action: 'route' }, { action: 'shift' }, { action: 'promote' }],
});

type IncidentRecord = {
  summary: string; phase: 'declared' | 'responding' | 'mitigated' | 'resolved' | 'reviewed';
  lead: string | null; severity: string | null; impact: string | null;
  tasks: { id: number; work: string; owner: string; done: boolean }[];
  mitigation: string | null; followUp: string | null;
};
type IncidentDesk = { incident: IncidentRecord | null };

function activeIncident(state: IncidentDesk): IncidentRecord {
  const incident = state.incident ?? reject('Declare an incident first.');
  if (incident.phase === 'resolved' || incident.phase === 'reviewed') reject('This incident has been resolved.');
  return incident;
}

const respond = action<IncidentDesk>;
const incident = defineLab<IncidentDesk>({
  id: 'incident-command', title: 'Incident command', area: 'Service operations',
  description: 'Coordinate responders during an outage. Establish ownership, record customer impact, and verify mitigation before closing the incident.',
  initial: () => ({ incident: null }),
  invariants: [
    rule('An incident closes only after it was mitigated and its tasks are done', s => !s.incident
      || !['resolved', 'reviewed'].includes(s.incident.phase) || (s.incident.mitigation !== null && s.incident.tasks.every(task => task.done))),
    rule('A finished task stays finished', (s, before) => !before.incident || before.incident.summary !== s.incident?.summary
      || before.incident.tasks.every(old => !old.done || s.incident!.tasks.find(task => task.id === old.id)?.done)),
  ],
  actions: [
    respond('declare', 'Declare an incident', 'Open a response record with a concise symptom.', [textField('summary', 'Observed symptom', 'Checkout requests are timing out')], (s, a) => {
      if (s.incident) reject('This timeline already contains an incident.');
      s.incident = { summary: String(a.summary), phase: 'declared', lead: null, severity: null, impact: null,
        tasks: [], mitigation: null, followUp: null };
      return 'Opened the incident and started the response.';
    }),
    respond('assign-lead', 'Assign incident command', 'Give one responder ownership of the response or hand command to a successor.',
      [textField('lead', 'Incident commander', 'Alex')], (s, a) => {
        const i = activeIncident(s);
        i.lead = String(a.lead);
        if (i.phase === 'declared') i.phase = 'responding';
        return `${i.lead} is coordinating the response.`;
      }),
    respond('triage', 'Set incident severity', 'Classify the incident for escalation using the current evidence.',
      [choiceField('severity', 'Severity', 'SEV2', ['SEV1', 'SEV2', 'SEV3'])], (s, a) => {
        const i = activeIncident(s);
        i.severity = String(a.severity);
        return `The response is classified as ${i.severity}.`;
      }),
    respond('assess-impact', 'Assess customer impact', 'Document which customer requests or user groups are affected.',
      [textField('impact', 'Affected customers or requests', 'Checkout requests in the east region')], (s, a) => {
        const i = activeIncident(s);
        i.impact = String(a.impact);
        return `Recorded the affected scope: ${i.impact}.`;
      }),
    respond('delegate', 'Delegate response work', 'Track an owner and a concrete response task.',
      [textField('work', 'Response task', 'Verify the fallback path'), textField('owner', 'Task owner', 'Morgan')], (s, a) => {
        const i = activeIncident(s);
        if (!i.lead) reject('Assign an incident commander before delegating work.');
        const task = { id: i.tasks.length + 1, work: String(a.work), owner: String(a.owner), done: false };
        i.tasks.push(task);
        return `Assigned task ${task.id} to ${task.owner}.`;
      }),
    respond('complete-task', 'Confirm a response task', 'Mark a delegated task complete after the responder reports back.',
      [intField('id', 'Task number', 1, 1, 60)], (s, a) => {
        const task = activeIncident(s).tasks.find(t => t.id === a.id) ?? reject('Choose an existing response task.');
        if (task.done) reject('This task is already complete.');
        task.done = true;
        return `Task ${task.id} is complete.`;
      }),
    respond('mitigate', 'Record mitigation', 'Document the intervention that restored service to affected customers.',
      [textField('change', 'Mitigation applied', 'Reverted the checkout release')], (s, a) => {
        const i = activeIncident(s);
        if (!i.lead || !i.impact || !i.severity) reject('Set the commander, customer impact, and severity before recording mitigation.');
        i.mitigation = String(a.change);
        i.phase = 'mitigated';
        return `Mitigation recorded: ${i.mitigation}.`;
      }),
    respond('resolve', 'Resolve the incident', 'Close active response once mitigation and all delegated tasks are complete.', [], s => {
      const i = activeIncident(s);
      if (i.phase !== 'mitigated' || i.tasks.some(t => !t.done)) reject('Record mitigation and complete every delegated task before resolving.');
      i.phase = 'resolved';
      return 'The incident is resolved and ready for review.';
    }),
    respond('review', 'Capture a follow-up', 'Conclude the incident review by recording a prevention action.',
      [textField('followUp', 'Prevention action', 'Add checkout health to the rollout gate')], (s, a) => {
        const i = s.incident;
        if (!i || i.phase !== 'resolved') return reject('Resolve the incident before capturing its review.');
        i.followUp = String(a.followUp);
        i.phase = 'reviewed';
        return `Incident review recorded the follow-up: ${i.followUp}.`;
      }),
  ],
  example: [{ action: 'declare' }, { action: 'assign-lead' }, { action: 'triage' }, { action: 'assess-impact' }, { action: 'delegate' },
    { action: 'complete-task' }, { action: 'mitigate' }, { action: 'resolve' }, { action: 'review' }],
});

type Flag = {
  key: string; phase: 'draft' | 'live' | 'paused' | 'retired'; rollout: number;
  cohorts: { name: string; enabled: boolean }[];
  pins: { subject: string; enabled: boolean }[];
};
type FlagConsole = { flag: Flag | null; lastDecision: { subject: string; cohort: string; enabled: boolean; reason: string } | null };

function editableFlag(s: FlagConsole): Flag {
  const f = s.flag ?? reject('Create a flag first.');
  if (f.phase === 'retired') reject('A retired flag is closed to changes.');
  return f;
}

function rolloutBucket(key: string, subject: string): number {
  let hash = 2166136261;
  for (const ch of JSON.stringify([key, subject])) hash = Math.imul(hash ^ ch.codePointAt(0)!, 16777619);
  return (hash >>> 0) % 100;
}

const flagAction = action<FlagConsole>;
const cohortField = choiceField('cohort', 'Customer cohort', 'beta', ['beta', 'staff', 'public']);
const subjectField = textField('subject', 'Subject ID', 'user-42');
const variationField = choiceField('value', 'Variation', 'on', ['on', 'off']);
const flags = defineLab<FlagConsole>({
  id: 'flag-release', title: 'Feature flag release', area: 'Service operations',
  description: 'Release a flag to selected users, cohorts, or stable percentage buckets. Evaluate decisions and disable exposure during a rollback.',
  initial: () => ({ flag: null, lastDecision: null }),
  invariants: [
    rule('A retired flag keeps no targeting rules', s => s.flag?.phase !== 'retired'
      || (s.flag.rollout === 0 && !s.flag.cohorts.length && !s.flag.pins.length)),
    rule('A subject has at most one pin', s => !s.flag || new Set(s.flag.pins.map(pin => pin.subject)).size === s.flag.pins.length),
  ],
  actions: [
    flagAction('create', 'Create a release flag', 'Start a draft flag with zero exposure.', [textField('key', 'Flag key', 'new-checkout')], (s, a) => {
      if (s.flag) reject('This timeline already contains a flag.');
      s.flag = { key: String(a.key), phase: 'draft', rollout: 0, cohorts: [], pins: [] };
      return `Created ${s.flag.key} as a draft.`;
    }),
    flagAction('activate', 'Activate targeting', 'Apply the saved targeting rules to live evaluations, including after an emergency stop.', [], s => {
      const f = editableFlag(s);
      if (f.phase === 'live') reject('The flag is already serving decisions.');
      f.phase = 'live';
      return `Targeting is live for ${f.key}.`;
    }),
    flagAction('cohort-rule', 'Target a cohort', 'Choose the variation for a named audience, overriding the percentage rollout.',
      [cohortField, variationField], (s, a) => {
        const f = editableFlag(s);
        const name = String(a.cohort);
        const enabled = a.value === 'on';
        const rule = f.cohorts.find(c => c.name === name);
        if (rule) rule.enabled = enabled;
        else f.cohorts.push({ name, enabled });
        return `The ${name} cohort is assigned ${a.value}.`;
      }),
    flagAction('rollout', 'Allocate rollout buckets', 'Expose a stable fraction of subjects who have no more specific rule.',
      [intField('percent', 'Exposed buckets (%)', 25, 0, 100)], (s, a) => {
        const f = editableFlag(s);
        f.rollout = Number(a.percent);
        return `${f.rollout} of 100 deterministic buckets receive the feature.`;
      }),
    flagAction('pin', 'Pin a subject variation', 'Give one subject an explicit variation with priority over its cohort.',
      [subjectField, variationField], (s, a) => {
        const f = editableFlag(s);
        const subject = String(a.subject);
        const enabled = a.value === 'on';
        const pin = f.pins.find(p => p.subject === subject);
        if (pin) pin.enabled = enabled;
        else f.pins.push({ subject, enabled });
        return `Pinned ${subject} to ${a.value}.`;
      }),
    flagAction('unpin', 'Remove a subject pin', 'Return one previously pinned subject to normal targeting.', [subjectField], (s, a) => {
      const f = editableFlag(s);
      const index = f.pins.findIndex(p => p.subject === a.subject);
      if (index < 0) reject('Choose a subject with an existing pin.');
      f.pins.splice(index, 1);
      return `Removed the explicit variation for ${a.subject}.`;
    }),
    flagAction('evaluate', 'Evaluate a subject', 'Inspect the first matching rule for a request and the resulting variation.',
      [subjectField, cohortField], (s, a) => {
        const f = s.flag ?? reject('Create a flag before evaluating it.');
        const subject = String(a.subject);
        const cohort = String(a.cohort);
        let enabled = false;
        let reason: string = f.phase;
        if (f.phase === 'live') {
          const pin = f.pins.find(p => p.subject === subject);
          const audience = f.cohorts.find(c => c.name === cohort);
          const bucket = rolloutBucket(f.key, subject);
          enabled = pin?.enabled ?? audience?.enabled ?? (bucket < f.rollout);
          reason = pin ? 'subject pin' : audience ? 'cohort rule' : `rollout bucket ${bucket}`;
        }
        s.lastDecision = { subject, cohort, enabled, reason };
        return `${subject} received ${enabled ? 'on' : 'off'} via ${reason}.`;
      }),
    flagAction('emergency-off', 'Stop exposure', 'Force evaluations off immediately while retaining all targeting rules.', [], s => {
      const f = editableFlag(s);
      if (f.phase !== 'live') reject('Activate the flag before stopping exposure.');
      f.phase = 'paused';
      return 'Exposure is paused. Saved pins, cohorts, and rollout are retained.';
    }),
    flagAction('retire', 'Retire the flag', 'Close a draft or paused flag and release its saved targeting rules.', [], s => {
      const f = editableFlag(s);
      if (f.phase === 'live') reject('Stop exposure before retiring a live flag.');
      f.phase = 'retired';
      f.rollout = 0;
      f.pins = [];
      f.cohorts = [];
      return `${f.key} was retired and now returns the off variation.`;
    }),
  ],
  example: [{ action: 'create' }, { action: 'cohort-rule' }, { action: 'rollout' }, { action: 'activate' }, { action: 'evaluate' },
    { action: 'pin', args: { value: 'off' } }, { action: 'evaluate' }, { action: 'unpin' }, { action: 'emergency-off' }, { action: 'retire' }],
});

type Endpoint = { id: string; zone: string; expiresAt: number; health: 'unchecked' | 'pass' | 'fail'; draining: boolean };
type Discovery = {
  clock: number; endpoints: Endpoint[]; unavailableZones: string[]; policy: 'local-first' | 'round-robin';
  lastRoute: { requestedZone: string; endpoint: string | null } | null;
};
const endpointField = textField('id', 'Instance ID', 'api-a');
const zoneField = choiceField('zone', 'Zone', 'east', ['east', 'west', 'central']);
const leaseTicks = 3;

function registered(s: Discovery, id: string): Endpoint {
  return s.endpoints.find(e => e.id === id) ?? reject('Register the instance first.');
}

function leased(s: Discovery, id: string): Endpoint {
  const endpoint = registered(s, id);
  if (endpoint.expiresAt <= s.clock) reject('The lease has expired. Register the instance again.');
  return endpoint;
}

const discover = action<Discovery>;
const discovery = defineLab<Discovery>({
  id: 'service-discovery', title: 'Service discovery', area: 'Service operations',
  description: 'Manage leased service endpoints. Route through healthy instances, isolate a zone, and watch stale registrations leave the eligible set.',
  initial: () => ({ clock: 0, endpoints: [], unavailableZones: [], policy: 'local-first', lastRoute: null }),
  invariants: [
    rule('An instance is registered at most once', s => new Set(s.endpoints.map(endpoint => endpoint.id)).size === s.endpoints.length),
    rule('A new route goes to a healthy, leased endpoint that is not draining', (s, before) => {
      if (!s.lastRoute?.endpoint || JSON.stringify(s.lastRoute) === JSON.stringify(before.lastRoute)) return true;
      const target = s.endpoints.find(endpoint => endpoint.id === s.lastRoute!.endpoint);
      return target?.health === 'pass' && target.expiresAt > s.clock && !target.draining && !s.unavailableZones.includes(target.zone);
    }),
  ],
  actions: [
    discover('register', 'Register an instance', 'Announce an endpoint with a three-tick lease. An expired registration can be replaced.',
      [endpointField, zoneField], (s, a) => {
        const id = String(a.id);
        const prior = s.endpoints.findIndex(e => e.id === id);
        if (prior >= 0 && s.endpoints[prior].expiresAt > s.clock) reject('This instance already holds a current lease.');
        const endpoint: Endpoint = { id, zone: String(a.zone), expiresAt: s.clock + leaseTicks, health: 'unchecked', draining: false };
        if (prior < 0) s.endpoints.push(endpoint);
        else s.endpoints[prior] = endpoint;
        return `Registered ${id} in ${endpoint.zone} through tick ${endpoint.expiresAt - 1}. A probe is required before routing.`;
      }),
    discover('heartbeat', 'Renew the lease', 'Extend a currently registered instance’s lease from the current tick.', [endpointField], (s, a) => {
      const e = leased(s, String(a.id));
      e.expiresAt = s.clock + leaseTicks;
      return `${e.id} now expires at tick ${e.expiresAt}.`;
    }),
    discover('advance', 'Advance logical time', 'Move the registry clock forward and observe which leases have expired.',
      [intField('ticks', 'Ticks to advance', 1, 1, 20)], (s, a) => {
        const previous = s.clock;
        s.clock += Number(a.ticks);
        const expired = s.endpoints.filter(e => e.expiresAt > previous && e.expiresAt <= s.clock);
        return `Reached tick ${s.clock}. Newly expired leases: ${expired.map(e => e.id).join(', ') || 'none'}.`;
      }),
    discover('probe', 'Set endpoint health', 'Set an independent readiness signal for a leased endpoint.',
      [endpointField, choiceField('result', 'Probe result', 'pass', ['pass', 'fail'])], (s, a) => {
        const e = leased(s, String(a.id));
        e.health = a.result === 'pass' ? 'pass' : 'fail';
        return `Readiness probe for ${e.id} recorded ${e.health}.`;
      }),
    discover('drain', 'Drain an instance', 'Keep an endpoint registered while excluding it from new request routing.', [endpointField], (s, a) => {
      const e = leased(s, String(a.id));
      if (e.draining) reject('This endpoint is already draining.');
      e.draining = true;
      return `${e.id} is draining and no longer receives new requests.`;
    }),
    discover('unregister', 'Deregister an instance', 'Remove a known endpoint and its lease from the registry.', [endpointField], (s, a) => {
      const e = registered(s, String(a.id));
      s.endpoints = s.endpoints.filter(other => other !== e);
      return `Removed ${e.id} from service discovery.`;
    }),
    discover('set-policy', 'Select a routing policy', 'Prefer healthy instances in the client zone, or rotate across the whole fleet.',
      [choiceField('policy', 'Routing policy', 'round-robin', ['round-robin', 'local-first'])], (s, a) => {
        s.policy = a.policy === 'local-first' ? 'local-first' : 'round-robin';
        return `Routing now uses ${s.policy}.`;
      }),
    discover('zone-health', 'Change zone availability', 'Quarantine an entire zone or allow its eligible instances back into routing.',
      [zoneField, choiceField('availability', 'Zone availability', 'unavailable', ['unavailable', 'available'])], (s, a) => {
        const zone = String(a.zone);
        const unavailable = a.availability === 'unavailable';
        if (s.unavailableZones.includes(zone) === unavailable) reject('The zone already has that availability.');
        s.unavailableZones = s.unavailableZones.filter(name => name !== zone);
        if (unavailable) s.unavailableZones.push(zone);
        return `Zone ${zone} is ${a.availability}.`;
      }),
    discover('route', 'Resolve a service request', 'Choose a healthy, leased, non-draining endpoint. Local routing falls back to another available zone.',
      [zoneField], (s, a) => {
        const zone = String(a.zone);
        const eligible = s.endpoints.filter(e => e.health === 'pass' && e.expiresAt > s.clock && !e.draining && !s.unavailableZones.includes(e.zone));
        const local = eligible.filter(e => e.zone === zone);
        const pool = s.policy === 'local-first' && local.length ? local : eligible;
        const lastIndex = pool.findIndex(e => e.id === s.lastRoute?.endpoint);
        const endpoint = pool.length ? pool[(lastIndex + 1) % pool.length].id : null;
        s.lastRoute = { requestedZone: zone, endpoint };
        return endpoint ? `Routed the ${zone} request to ${endpoint}.` : `No eligible endpoint can serve the ${zone} request.`;
      }),
  ],
  example: [{ action: 'register' }, { action: 'probe' }, { action: 'register', args: { id: 'api-b', zone: 'west' } },
    { action: 'probe', args: { id: 'api-b' } }, { action: 'route' }, { action: 'zone-health' }, { action: 'route' }],
});

export const operationsLabs: Lab[] = [deployment, incident, flags, discovery];
