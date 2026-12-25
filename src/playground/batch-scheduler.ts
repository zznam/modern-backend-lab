import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';

type Resources = { cpu: number; memory: number };
type Worker = Resources & { name: string; accepting: boolean };
type Job = Resources & { name: string; priority: number; phase: 'queued' | 'running' | 'finished'; node: string | null };
type Cluster = { nodes: Worker[]; jobs: Job[] };

function worker(cluster: Cluster, name: string) {
  return cluster.nodes.find(node => node.name === name) ?? reject('Choose a registered node.');
}

function jobWithPhase(cluster: Cluster, name: string, phase: Job['phase']) {
  const job = cluster.jobs.find(item => item.name === name) ?? reject('Choose a submitted job.');
  if (job.phase !== phase) reject(`Job ${name} must be ${phase}.`);
  return job;
}

function freeOn(cluster: Cluster, node: Worker): Resources {
  const free = { cpu: node.cpu, memory: node.memory };
  for (const job of cluster.jobs) {
    if (job.node === node.name) {
      free.cpu -= job.cpu;
      free.memory -= job.memory;
    }
  }
  return free;
}

function fits(need: Resources, free: Resources) {
  return need.cpu <= free.cpu && need.memory <= free.memory;
}

function availableNode(cluster: Cluster, job: Job) {
  return cluster.nodes.find(node => node.accepting && fits(job, freeOn(cluster, node)));
}

function place(job: Job, node: Worker) {
  job.phase = 'running';
  job.node = node.name;
}

function requeue(job: Job) {
  job.phase = 'queued';
  job.node = null;
}

function preemptionPlan(cluster: Cluster, job: Job) {
  let best: { node: Worker; victims: Job[] } | undefined;
  for (const node of cluster.nodes) {
    if (!node.accepting || !fits(job, node)) continue;
    const candidates = cluster.jobs.filter(item => item.node === node.name && item.priority < job.priority)
      .sort((a, b) => a.priority - b.priority);
    const free = freeOn(cluster, node);
    const victims: Job[] = [];
    for (const victim of candidates) {
      victims.push(victim);
      free.cpu += victim.cpu;
      free.memory += victim.memory;
      if (fits(job, free)) {
        if (!best || victims.length < best.victims.length) best = { node, victims };
        break;
      }
    }
  }
  return best;
}

const op = action<Cluster>;
const nodeName = textField('node', 'Node name', 'worker-a');
const jobName = textField('job', 'Job name', 'nightly');
const cpuField = (value: number) => intField('cpu', 'CPU cores', value, 1, 64);
const memoryField = (value: number) => intField('memory', 'Memory (GiB)', value, 1, 256);

export const batchScheduler = defineLab<Cluster>({
  id: 'cluster-scheduler', title: 'Batch cluster scheduler', area: 'Control planes',
  description: 'Place batch jobs on nodes by CPU and memory reservations. Explore priority, capacity fragmentation, maintenance drains, and preemption.',
  initial: () => ({ nodes: [{ name: 'worker-a', cpu: 4, memory: 8, accepting: true }], jobs: [] }),
  example: [
    { action: 'submit', args: { cpu: 4 } }, { action: 'schedule' },
    { action: 'submit', args: { job: 'urgent', cpu: 3, priority: 9 } },
    { action: 'explain', args: { job: 'urgent' } }, { action: 'preempt', args: { job: 'urgent' } },
    { action: 'register-node' }, { action: 'schedule' },
  ],
  invariants: [
    rule('Running jobs fit inside their node', s => s.nodes.every(node => {
      const jobs = s.jobs.filter(job => job.node === node.name);
      return jobs.reduce((sum, job) => sum + job.cpu, 0) <= node.cpu && jobs.reduce((sum, job) => sum + job.memory, 0) <= node.memory;
    })),
    rule('Exactly the running jobs have a node', s => s.jobs.every(job => (job.phase === 'running') === (job.node !== null))),
  ],
  actions: [
    op('register-node', 'Register a worker', 'Add an empty, schedulable node with independent CPU and memory capacity.',
      [textField('node', 'New node name', 'worker-b'), cpuField(4), memoryField(8)], (s, a) => {
        if (s.nodes.some(node => node.name === a.node)) reject('That node is already registered.');
        s.nodes.push({ name: String(a.node), cpu: Number(a.cpu), memory: Number(a.memory), accepting: true });
        return `Registered ${a.node} with ${a.cpu} cores and ${a.memory} GiB.`;
      }),
    op('submit', 'Submit a batch job', 'Queue one indivisible job with resource requests and a priority. Higher numbers run first.',
      [jobName, cpuField(2), memoryField(4), intField('priority', 'Priority', 1, 0, 10)], (s, a) => {
        if (s.jobs.some(job => job.name === a.job)) reject('Choose a unique job name.');
        s.jobs.push({ name: String(a.job), cpu: Number(a.cpu), memory: Number(a.memory), priority: Number(a.priority),
          phase: 'queued', node: null });
        return `Queued ${a.job} requesting ${a.cpu} cores and ${a.memory} GiB.`;
      }),
    op('explain', 'Explain placement constraints', 'Compare a queued job with each node’s free resources and admission status.',
      [jobName], (s, a) => {
        const job = jobWithPhase(s, String(a.job), 'queued');
        return s.nodes.map(node => {
          const free = freeOn(s, node);
          const reasons: string[] = [];
          if (!node.accepting) reasons.push('cordoned');
          if (free.cpu < job.cpu) reasons.push(`short ${job.cpu - free.cpu} cores`);
          if (free.memory < job.memory) reasons.push(`short ${job.memory - free.memory} GiB`);
          return `${node.name}: ${reasons.join(', ') || 'fits'}.`;
        }).join(' ');
      }),
    op('schedule', 'Place the next fitting job', 'Scan by descending priority, breaking ties by submission order. Reserve the first node that fits.',
      [], s => {
        const queue = s.jobs.filter(job => job.phase === 'queued').sort((a, b) => b.priority - a.priority);
        if (!queue.length) reject('Submit a job before scheduling.');
        for (const job of queue) {
          const node = availableNode(s, job);
          if (node) {
            place(job, node);
            return `Placed ${job.name} on ${node.name} and reserved its resources.`;
          }
        }
        return 'No queued job fits a single accepting node. All jobs remain queued.';
      }),
    op('finish', 'Complete a running job', 'Release its reservations and keep the completion in the job ledger.',
      [jobName], (s, a) => {
        const job = jobWithPhase(s, String(a.job), 'running');
        const previous = job.node;
        job.phase = 'finished';
        job.node = null;
        return `Finished ${job.name} and released ${job.cpu} cores and ${job.memory} GiB on ${previous}.`;
      }),
    op('admission', 'Set node admission', 'Cordon a node to stop new placements or reopen it. Existing reservations continue.',
      [nodeName, choiceField('mode', 'Admission mode', 'cordon', ['cordon', 'reopen'])], (s, a) => {
        const node = worker(s, String(a.node));
        node.accepting = a.mode === 'reopen';
        return node.accepting ? `${node.name} accepts new jobs.` : `${node.name} is cordoned. Running jobs retain their resources.`;
      }),
    op('drain', 'Drain a node for maintenance', 'Cordon the node and return all resident batch jobs to the queue for a full restart.',
      [nodeName], (s, a) => {
        const node = worker(s, String(a.node));
        const residents = s.jobs.filter(job => job.node === node.name);
        node.accepting = false;
        residents.forEach(requeue);
        return `Drained ${node.name} and requeued ${residents.length} jobs.`;
      }),
    op('resize-node', 'Resize worker capacity', 'Change allocatable cores and memory while honoring every running reservation.',
      [nodeName, cpuField(8), memoryField(16)], (s, a) => {
        const node = worker(s, String(a.node));
        const free = freeOn(s, node);
        const next = { cpu: Number(a.cpu), memory: Number(a.memory) };
        if (!fits({ cpu: node.cpu - free.cpu, memory: node.memory - free.memory }, next)) {
          reject('Capacity cannot fall below running reservations.');
        }
        Object.assign(node, next);
        return `${node.name} now provides ${node.cpu} cores and ${node.memory} GiB.`;
      }),
    op('preempt', 'Preempt lower-priority jobs', 'On each accepting node, try evicting lowest priorities first. Use the plan with fewest evictions, breaking ties by node registration order.',
      [textField('job', 'Queued job name', 'urgent')], (s, a) => {
        const job = jobWithPhase(s, String(a.job), 'queued');
        if (availableNode(s, job)) reject('Free capacity already fits this job. Schedule without preemption.');
        const plan = preemptionPlan(s, job) ?? reject('No accepting node can fit this job by evicting lower priorities.');
        plan.victims.forEach(requeue);
        place(job, plan.node);
        return `Placed ${job.name} on ${plan.node.name} and requeued ${plan.victims.map(victim => victim.name).join(', ')}.`;
      }),
  ],
});
