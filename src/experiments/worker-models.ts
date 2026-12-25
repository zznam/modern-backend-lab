// This module must stay free of server, socket and database initialization.
import type { ExperimentDefinition } from './registry.js';
import { compareProtobufVsJsonBenchmark } from '../02-api-security-db/graphql-grpc/grpc-service.js';
import { runConsensusLab } from '../05-advanced-systems/consensus.js';
import { runFencingLab } from '../05-advanced-systems/fencing.js';
import { runEventSourcingLab } from '../05-advanced-systems/event-sourcing.js';
import { runSnapshotLab } from '../05-advanced-systems/snapshot-isolation.js';
import { runBackpressureLab } from '../05-advanced-systems/backpressure.js';
import { runSloLab } from '../05-advanced-systems/slo-burn.js';
import { runReplicationLab } from '../05-advanced-systems/replication-quorums.js';
import { runLsmLab } from '../05-advanced-systems/lsm-compaction.js';
import { runAntiEntropyLab } from '../05-advanced-systems/merkle-anti-entropy.js';
import { runTcpCongestionLab } from '../05-advanced-systems/tcp-congestion.js';
import { runHedgedRequestsLab } from '../05-advanced-systems/hedged-requests.js';
import { runPoolQueueingLab } from '../05-advanced-systems/pool-queueing.js';
import { runCacheEvictionLab } from '../05-advanced-systems/cache-eviction.js';
import { runWalDurabilityLab } from '../05-advanced-systems/wal-durability.js';
import { runRetryStormLab } from '../05-advanced-systems/retry-storm.js';
import { runHybridClocksLab } from '../05-advanced-systems/hybrid-clocks.js';
import { runHotShardsLab } from '../05-advanced-systems/hot-shards.js';
import { runRaftSimulationLab } from '../05-advanced-systems/raft-simulation.js';
import { runBtreeVsLsmLab } from '../05-advanced-systems/btree-vs-lsm.js';
import { runGossipMembershipLab } from '../05-advanced-systems/gossip-membership.js';
import { runTwoPhaseCommitLab } from '../05-advanced-systems/two-phase-commit.js';
import { runStreamWatermarkLab } from '../05-advanced-systems/stream-watermarks.js';

/** Track 5 models are seeded and pure, so every one of them is deterministic. */
function model(id: string, title: string, controls: string[], run: (p: Record<string, any>) => unknown): ExperimentDefinition {
  return { id, track: 5, title, controls, isolation: 'worker', deterministic: true, run };
}

export const models = [
  // Track 5: deterministic advanced systems models
  model('consensus-quorum', 'Consensus, quorum loss & log repair', ['clusterSize', 'availableNodes'], p => runConsensusLab(p.clusterSize, p.availableNodes)),
  model('fencing-tokens', 'Lease expiry & fencing tokens', ['pauseMs'], p => runFencingLab(p.pauseMs)),
  model('event-sourcing', 'Event sourcing & CQRS', ['projectionBatch'], p => runEventSourcingLab(p.projectionBatch)),
  model('snapshot-isolation', 'MVCC & snapshot write skew', ['onCallDoctors'], p => runSnapshotLab(p.onCallDoctors)),
  model('backpressure', 'Backpressure & load shedding', ['producerRate', 'consumerRate', 'queueCapacity'], p => runBackpressureLab(p.producerRate, p.consumerRate, p.queueCapacity)),
  model('slo-burn-rate', 'SLO error budgets & burn rates', ['sloBasisPoints', 'longErrorBasisPoints', 'shortErrorBasisPoints'], p => runSloLab(p.sloBasisPoints, p.longErrorBasisPoints, p.shortErrorBasisPoints)),
  model('replication-quorums', 'Replication quorums & read repair', ['readQuorum', 'writeQuorum', 'failedReplicas'], p => runReplicationLab(p.readQuorum, p.writeQuorum, p.failedReplicas)),
  model('lsm-compaction', 'LSM trees, tombstones & compaction', ['memtableLimit', 'compaction'], p => runLsmLab(p.memtableLimit, p.compaction)),
  model('merkle-anti-entropy', 'Merkle trees & anti-entropy', ['divergentKeys', 'treeDepth'], p => runAntiEntropyLab(p.divergentKeys, p.treeDepth)),
  model('tcp-congestion', 'TCP congestion control', ['lossRound', 'lossType'], p => runTcpCongestionLab(p.lossRound, p.lossType)),
  model('hedged-requests', 'Tail latency & hedged requests', ['hedgeDelayMs', 'slowPercent'], p => runHedgedRequestsLab(p.hedgeDelayMs, p.slowPercent)),
  model('pool-queueing', 'Queueing & connection pool sizing', ['arrivalPerSecond', 'serviceMs', 'poolSize'], p => runPoolQueueingLab(p.arrivalPerSecond, p.serviceMs, p.poolSize)),
  model('cache-eviction', 'Cache eviction under skew', ['cacheSize', 'skewTenths'], p => runCacheEvictionLab(p.cacheSize, p.skewTenths)),
  model('wal-durability', 'WAL durability & group commit', ['writesPerSecond', 'fsyncMs', 'commitMode', 'windowMs'], p => runWalDurabilityLab(p.writesPerSecond, p.fsyncMs, p.commitMode, p.windowMs)),
  model('retry-storm', 'Retry storms & metastable failure', ['retryPolicy', 'loadPercent', 'faultSeconds'], p => runRetryStormLab(p.retryPolicy, p.loadPercent, p.faultSeconds)),
  model('hybrid-clocks', 'Clock skew & hybrid logical clocks', ['clockSkewMs', 'messageDelayMs'], p => runHybridClocksLab(p.clockSkewMs, p.messageDelayMs)),
  model('hot-shards', 'Hot shards & hot keys', ['shardStrategy', 'rangeSharding', 'skewTenths', 'writePercent'], p => runHotShardsLab(p.shardStrategy, p.rangeSharding, p.skewTenths, p.writePercent)),
  model('raft-simulation', 'Raft elections & log replication', ['clusterSize', 'packetLossPercent', 'isolateLeader', 'raftSeed'], p => runRaftSimulationLab(p.clusterSize, p.packetLossPercent, p.isolateLeader, p.raftSeed)),
  model('btree-vs-lsm', 'B-trees vs LSM trees', ['writePercent', 'sequentialKeys', 'cachePages'], p => runBtreeVsLsmLab(p.writePercent, p.sequentialKeys, p.cachePages)),
  model('gossip-membership', 'Failure detection with gossip', ['members', 'packetLossPercent', 'suspicionRounds', 'indirectProbes'], p => runGossipMembershipLab(p.members, p.packetLossPercent, p.suspicionRounds, p.indirectProbes)),
  model('two-phase-commit', 'Two-phase commit & recovery', ['crashPoint', 'rejectVote'], p => runTwoPhaseCommitLab(p.crashPoint, p.rejectVote)),
  model('stream-watermarks', 'Event-time windows & watermarks', ['watermarkLag', 'allowedLateness'], p => runStreamWatermarkLab(p.watermarkLag, p.allowedLateness)),
];

export const grpc: ExperimentDefinition = {
  id: 'grpc-protobuf', title: 'gRPC & Protocol Buffers', controls: ['iterations'],
  track: 2, exclusive: true, isolation: 'worker', deterministic: false,
  run: p => compareProtobufVsJsonBenchmark(p.iterations || 20000),
};
