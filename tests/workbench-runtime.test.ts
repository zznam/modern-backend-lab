import { describe, expect, it } from 'vitest';
import { runtimeCalculators } from '../src/workbench/runtime.js';

type Example = [id: string, inputs: Record<string, number>, expected: number];

const examples: Example[] = [
  ['bandwidth-delay-product', { rate: 100, rtt: 20 }, 250_000],
  ['tcp-segment-payload', { mtu: 1500, ipOptions: 1, tcpOptions: 3 }, 1444],
  ['ethernet-frame-rate', { rate: 1, frame: 980 }, 125_000],
  ['fiber-round-trip', { distance: 2500, speed: 200 }, 25],
  ['cold-https-first-byte', { dns: 12, rtt: 25, server: 5 }, 92],
  ['slow-start-flights', { segments: 31, initial: 2 }, 5],
  ['compression-crossover', { size: 125, reduction: 25, work: 8 }, 32],
  ['http2-session-count', { streams: 301, limit: 100 }, 4],
  ['ipv4-subnet-hosts', { prefix: 28 }, 14],
  ['websocket-frame-size', { payload: 256 }, 264],
  ['base64-wire-size', { bytes: 7 }, 12],
  ['ipv4-fragment-count', { payload: 4000, mtu: 1500 }, 3],
  ['request-cpu-cores', { rate: 240, cost: 5, utilization: 50 }, 3],
  ['thread-stack-reservation', { threads: 128, stack: 512, guard: 16 }, 66],
  ['allocation-headroom', { free: 720, allocation: 48 }, 15],
  ['object-layout-size', { header: 12, fields: 25, alignmentBits: 4 }, 48],
  ['memory-page-span', { offset: 8191, length: 4100, page: 4 }, 3],
  ['descriptor-session-limit', { limit: 100, reserved: 13, session: 4 }, 21],
  ['cpu-quota-throttling', { period: 50, quota: 100, cores: 4 }, 25],
  ['roofline-performance', { peak: 600, bandwidth: 30, intensity: 8 }, 240],
  ['tlb-reach', { entries: 64, page: 2048 }, 128],
  ['context-switch-demand', { switches: 600_000, cost: 2.5 }, 1.5],
  ['instructions-per-cycle', { instructions: 360, time: 40, frequency: 3 }, 3],
  ['vector-lane-occupancy', { items: 18, lanes: 4 }, 90],
  ['amdahl-speedup', { serial: 20, workers: 4 }, 2.5],
  ['blocking-worker-count', { cores: 3, compute: 4, wait: 6 }, 8],
  ['little-inflight', { rate: 25, elapsed: 100 }, 2.5],
  ['burst-buffer-depth', { arrival: 14, service: 9, duration: 1.5 }, 8],
  ['weighted-service-share', { capacity: 700, weight: 3, others: 4 }, 300],
  ['lock-queue-wait', { hold: 3, busy: 75 }, 9],
  ['reduction-tree-depth', { items: 28, fanin: 3 }, 4],
  ['pipeline-batch-time', { items: 5, read: 3, process: 9, emit: 2 }, 50],
  ['dispatch-chunk-size', { dispatch: 8, work: 3, budget: 20 }, 11],
  ['parallel-wave-time', { items: 17, workers: 4, duration: 7 }, 35],
  ['closed-loop-throughput', { clients: 30, response: 50, think: 150 }, 150],
];

const boundaries: Example[] = [
  ['slow-start-flights', { segments: 0, initial: 10 }, 0],
  ['slow-start-flights', { segments: 70, initial: 10 }, 3],
  ['ipv4-subnet-hosts', { prefix: 30 }, 2],
  ['websocket-frame-size', { payload: 125 }, 131],
  ['websocket-frame-size', { payload: 126 }, 134],
  ['websocket-frame-size', { payload: 65_535 }, 65_543],
  ['websocket-frame-size', { payload: 65_536 }, 65_550],
  ['base64-wire-size', { bytes: 0 }, 0],
  ['base64-wire-size', { bytes: 3 }, 4],
  // The final fragment may use all 1483 payload bytes. Earlier fragments stop at an 8-byte boundary.
  ['ipv4-fragment-count', { payload: 1483, mtu: 1503 }, 1],
  ['ipv4-fragment-count', { payload: 1484, mtu: 1503 }, 2],
  ['ipv4-fragment-count', { payload: 2963, mtu: 1503 }, 2],
  ['ipv4-fragment-count', { payload: 2964, mtu: 1503 }, 3],
  ['memory-page-span', { offset: 4095, length: 0, page: 4 }, 0],
  ['memory-page-span', { offset: 4096, length: 4096, page: 4 }, 1],
  ['descriptor-session-limit', { limit: 100, reserved: 110, session: 2 }, 0],
  ['cpu-quota-throttling', { period: 50, quota: 300, cores: 4 }, 0],
  ['roofline-performance', { peak: 600, bandwidth: 30, intensity: 25 }, 600],
  ['amdahl-speedup', { serial: 0, workers: 32 }, 32],
  ['amdahl-speedup', { serial: 100, workers: 32 }, 1],
  ['burst-buffer-depth', { arrival: 80, service: 100, duration: 3 }, 0],
  ['reduction-tree-depth', { items: 1, fanin: 4 }, 0],
  ['reduction-tree-depth', { items: 27, fanin: 3 }, 3],
  ['pipeline-batch-time', { items: 1, read: 3, process: 9, emit: 2 }, 14],
  ['dispatch-chunk-size', { dispatch: 100, work: 1, budget: 100 }, 1],
];

describe('runtime workbench', () => {
  const calculators = new Map(runtimeCalculators.map(calculator => [calculator.id, calculator]));

  it('has one worked example for every published calculator', () => {
    expect(new Set(examples.map(([id]) => id))).toEqual(new Set(calculators.keys()));
    expect(calculators.size).toBe(35);
  });

  it.each([...examples, ...boundaries])('%s computes %j', (id, values, expected) => {
    const calculator = calculators.get(id)!;
    expect(Object.keys(values).sort()).toEqual(calculator.inputs.map(input => input.key).sort());
    expect(calculator.calculate(values)).toBeCloseTo(expected, 8);
  });
});
