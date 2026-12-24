import { describe, expect, it } from 'vitest';
import { compareStorage } from '../src/05-advanced-systems/btree-vs-lsm.js';
import { runGossipMembershipLab, simulateSwim } from '../src/05-advanced-systems/gossip-membership.js';
import { simulateRaft } from '../src/05-advanced-systems/raft-simulation.js';

const seeds = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

describe('Raft simulation', () => {
  it('never has two leaders in a term or changes a committed entry, over 1,000 seeds', () => {
    let failedElections = 0;
    for (const seed of seeds(1000)) {
      const run = simulateRaft({ nodes: 3 + seed % 7, lossPercent: seed % 4 * 10, isolateLeader: seed % 2 === 0, seed });
      expect(run.violations, `seed ${seed}`).toEqual([]);
      expect(run.committed, `seed ${seed}`).toBeGreaterThan(0);
      failedElections += run.failedElections;
    }
    expect(failedElections).toBeGreaterThan(100); // the runs really include elections that nobody wins
  });
  // Found by searching: each of these breaks if a leader commits entries of an older term by counting
  // copies (Raft, figure 8). The 1,000 seeds above do not reach that case.
  it.each([[5, 40, 9973], [5, 50, 1458], [5, 50, 2543], [4, 40, 3475], [7, 40, 4648]])('does not commit older terms by counting copies (%i nodes, %i%% loss, seed %i)', (nodes, lossPercent, seed) => {
    expect(simulateRaft({ nodes, lossPercent, isolateLeader: true, seed }).violations).toEqual([]);
  });
  it('recovers from split votes and partitions once messages arrive', () => {
    for (const seed of seeds(200)) {
      const run = simulateRaft({ nodes: 3 + seed % 7, lossPercent: 0, isolateLeader: true, seed });
      expect([run.leader !== null, run.converged], `seed ${seed}`).toEqual([true, true]);
      expect(run.uncommittedOnReturn, `seed ${seed}`).toBeGreaterThan(0);
    }
  });
});

describe('B-tree and LSM tree', () => {
  it.each([[0, false, 4], [50, false, 32], [50, true, 32], [95, false, 512]])('return the latest value for every read (%i%% writes, sequential %s, %i pages)', (writes, sequential, pages) => {
    for (const seed of seeds(5)) expect(compareStorage(writes, sequential, pages, seed).wrongReads).toBe(0);
  });
  it('trade writes for reads with random keys', () => {
    for (const seed of seeds(5)) {
      const { writeAmplification, pagesPerRead } = compareStorage(50, false, 32, seed);
      expect(writeAmplification.lsm!).toBeLessThan(writeAmplification.btree! / 2);
      expect(pagesPerRead.btree!).toBeLessThan(pagesPerRead.lsm!);
    }
  });
  it('let the B-tree write less when keys increase or the pages fit in memory', () => {
    for (const result of [compareStorage(90, true, 32, 1), compareStorage(90, false, 512, 1)]) {
      expect(result.writeAmplification.btree!).toBeLessThan(result.writeAmplification.lsm!);
    }
  });
});

describe('Gossip membership', () => {
  it('finds a crash and accuses nobody else when no message is lost', () => {
    for (const seed of seeds(50)) for (const indirectProbes of [0, 3]) {
      const run = simulateSwim({ members: 20, lossPercent: 0, suspicionRounds: 6, indirectProbes, seed });
      expect(run.detectionRounds, `seed ${seed}`).not.toBeNull();
      expect(run.falselyDead, `seed ${seed}`).toBe(0);
    }
  });
  it('raises fewer false alarms with indirect probes at 20% loss', () => {
    const [none, some] = [0, 3].map(indirectProbes => runGossipMembershipLab(20, 20, 6, indirectProbes));
    expect(some.swim.falselyDead).toBeLessThan(none.swim.falselyDead / 2);
    expect(some.exampleRun.suspicions).toBeLessThan(none.exampleRun.suspicions);
    expect(some.swim.messagesPerMemberRound).toBeGreaterThan(none.swim.messagesPerMemberRound);
  });
  it('does not grow in messages per member, unlike heartbeats', () => {
    const [small, large] = [10, 30].map(members => runGossipMembershipLab(members, 0, 6, 3));
    expect(large.swim.messagesPerMemberRound).toBeLessThan(small.swim.messagesPerMemberRound * 1.3);
    expect(large.heartbeats.messagesPerMemberRound).toBeGreaterThan(small.heartbeats.messagesPerMemberRound * 2);
  });
  it('lets a suspected member clear itself', () => {
    const run = simulateSwim({ members: 20, lossPercent: 20, suspicionRounds: 10, indirectProbes: 1, seed: 3 });
    expect(run.refutations).toBeGreaterThan(0);
    expect(run.falselyDead).toBe(0);
  });
});
