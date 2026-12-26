/**
 * Every experiment the dispatcher can run, as data.
 *
 * Each entry names its track, a title, the numeric controls it reads, and whether its result is a
 * pure function of those controls. Deterministic results are cached and served with ETags; the
 * catalog endpoint and OpenAPI document are generated from this table.
 */
import { LRUCache, RingBuffer, MinHeap, BloomFilter, TrieRouter } from '../01-runtime-systems/data-structures/data-structures.js';
import { OrderDatabase } from '../02-api-security-db/rest-standards/rest-controller.js';
import { AuthService } from '../02-api-security-db/auth-security/auth-service.js';
import { DistributedTracer } from '../04-devops-reliability/observability/tracer.js';

import { runEventLoopExperiment } from '../01-runtime-systems/event-loop/event-loop-demo.js';
import { compareSyncVsWorkerConcurrency } from '../01-runtime-systems/worker-threads/worker-pool.js';
import { runMemoryLeakExperiment } from '../01-runtime-systems/memory-gc/memory-leak-lab.js';
import { runRawTcpUdpDemo } from '../01-runtime-systems/networking/tcp-udp-server.js';
import { runDnsResolutionDemo } from '../01-runtime-systems/networking/dns-resolver.js';
import { getTls13HandshakeFlow, simulateECDHEKeyExchange } from '../01-runtime-systems/networking/tls-handshake.js';
import { LoadBalancer, compareL4VsL7Architecture } from '../01-runtime-systems/networking/proxy-load-balancer.js';
import { getProtocolsComparison } from '../01-runtime-systems/protocols/protocol-showdown.js';
import { runMultiplexingLab } from '../01-runtime-systems/protocols/http-multiplexing.js';
import { getConcurrencyModelMatrix, getIoMultiplexingEvolution, getHostOsSystemReport } from '../01-runtime-systems/os-fundamentals/process-vs-thread.js';
import { parsePosixMode, calculateUmask } from '../01-runtime-systems/os-fundamentals/posix-filesystem.js';

import { runNPlusOneBenchmark } from '../02-api-security-db/graphql-grpc/graphql-engine.js';
import { compareProtobufVsJsonBenchmark } from '../02-api-security-db/graphql-grpc/grpc-service.js';
import { AbacPolicyEngine } from '../02-api-security-db/auth-security/access-control.js';
import { OwaspSecurityLab } from '../02-api-security-db/owasp-security/owasp-lab.js';
import { AcidSimulator } from '../02-api-security-db/rdbms-acid/acid-transactions.js';
import { describeIsolation } from '../02-api-security-db/rdbms-acid/isolation-anomalies.js';
import { LockingBenchmark } from '../02-api-security-db/rdbms-acid/locking-strategies.js';
import { getIndexTypesComparison, analyzeExecutionPlan, calculateOptimalConnectionPool } from '../02-api-security-db/db-tuning/index-tuning.js';
import { getPolyglotPersistenceMatrix, globalRedisSimulator, InvertedIndexSearchEngine } from '../02-api-security-db/polyglot-storage/polyglot-manager.js';
import { globalPostgresAdapter, globalRedisAdapter } from '../02-api-security-db/adapters/dual-mode-adapters.js';

import { setupCleanArchitectureLab } from '../03-architecture-distributed/clean-architecture/clean-architecture.js';
import { getArchitecturePatternsMatrix } from '../03-architecture-distributed/system-patterns/architecture-comparison.js';
import { MessageBrokerSimulator } from '../03-architecture-distributed/event-driven-broker/message-broker.js';
import { runLiveOutbox } from '../storage/outbox-lab.js';
import { TransactionalOutboxService } from '../03-architecture-distributed/distributed-tx/outbox-pattern.js';
import { OrderSagaOrchestrator } from '../03-architecture-distributed/distributed-tx/saga-pattern.js';
import { CachingEngineLab } from '../03-architecture-distributed/caching-strategies/caching-engine.js';
import { CapClusterSimulator } from '../03-architecture-distributed/distributed-theory/cap-theorem.js';
import { VectorClock, PNCounter } from '../03-architecture-distributed/distributed-theory/eventual-consistency.js';
import { compareModuloVsConsistentHashing } from '../03-architecture-distributed/distributed-theory/consistent-hashing.js';

import { TokenBucketRateLimiter, SlidingWindowRateLimiter } from '../04-devops-reliability/resilience/rate-limiter.js';
import { CircuitBreaker } from '../04-devops-reliability/resilience/circuit-breaker.js';
import { RetryStrategies } from '../04-devops-reliability/resilience/retry-backoff.js';
import { runInProcessStressBenchmark } from '../04-devops-reliability/load-testing/runner.js';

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

export interface ExperimentContext {
  signal?: AbortSignal;
  correlationId: string;
  /** The W3C trace of the request that started this run. Background jobs have none. */
  traceId?: string;
  traceExported?: boolean;
}

export interface ExperimentDefinition {
  id: string;
  track: 1 | 2 | 3 | 4 | 5;
  title: string;
  /** Numeric controls the experiment reads; bounds come from EXPERIMENT_PARAM_BOUNDS. */
  controls: readonly string[];
  /** Non-numeric inputs accepted by this lab in addition to its bounded controls. */
  inputs?: readonly string[];
  /** True when the result depends only on the controls, so a cached copy is exact. */
  deterministic: boolean;
  run(params: Record<string, any>, context: ExperimentContext): unknown;
}

export function experimentFields(definition: ExperimentDefinition): readonly string[] {
  return [...definition.controls, ...(definition.inputs ?? [])];
}

export const TRACKS: Readonly<Record<ExperimentDefinition['track'], string>> = Object.freeze({
  1: 'Runtime & systems',
  2: 'APIs, security & databases',
  3: 'Architecture & distributed systems',
  4: 'DevOps, reliability & observability',
  5: 'Advanced systems',
});

/** Track 5 models are seeded and pure, so every one of them is deterministic. */
function model(id: string, title: string, controls: string[], run: (p: Record<string, any>) => unknown): ExperimentDefinition {
  return { id, track: 5, title, controls, deterministic: true, run };
}

function live(track: ExperimentDefinition['track'], id: string, title: string, controls: string[], run: ExperimentDefinition['run'], inputs?: string[]): ExperimentDefinition {
  return { id, track, title, controls, inputs, deterministic: false, run };
}

const definitions: ExperimentDefinition[] = [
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

  // Track 1: Runtime & Systems
  live(1, 'event-loop', 'Event loop phases & microtasks', [], () => runEventLoopExperiment()),
  live(1, 'worker-threads', 'Worker threads vs CPU lag', ['limit'], p => compareSyncVsWorkerConcurrency(p.limit || 25000)),
  live(1, 'memory-leak', 'V8 heap & memory leak debugger', [], () => runMemoryLeakExperiment()),
  live(1, 'raw-tcp-udp', 'Raw TCP & UDP sockets', [], (_, context) => runRawTcpUdpDemo(context.signal)),
  live(1, 'dns-resolution', 'DNS resolution & TTL', [], (_, context) => runDnsResolutionDemo(context.signal)),
  live(1, 'tls-handshake', 'TLS 1.3 handshake & ECDHE', [], () => ({ handshake13: getTls13HandshakeFlow(), ecdhKeyExchange: simulateECDHEKeyExchange() })),
  live(1, 'load-balancer', 'L4 vs L7 proxies & load balancing', [], p => {
    const lb = new LoadBalancer([
      { id: 'srv-alpha', host: '10.0.1.10', port: 8080, weight: 1, activeConnections: 12, healthy: true },
      { id: 'srv-bravo', host: '10.0.1.11', port: 8080, weight: 1, activeConnections: 3, healthy: true },
      { id: 'srv-charlie', host: '10.0.1.12', port: 8080, weight: 1, activeConnections: 8, healthy: true },
    ]);
    return {
      l4vsL7: compareL4VsL7Architecture(),
      roundRobinSelection: [lb.selectNode('ROUND_ROBIN').id, lb.selectNode('ROUND_ROBIN').id, lb.selectNode('ROUND_ROBIN').id],
      leastConnectionsSelection: lb.selectNode('LEAST_CONNECTIONS'),
      ipHashSelection: lb.selectNode('IP_HASH', p.clientIp || '203.0.113.45'),
    };
  }, ['clientIp']),
  live(1, 'protocols', 'Protocol showdown', [], async () => ({ ...await runMultiplexingLab(), comparison: getProtocolsComparison() })),
  live(1, 'os-fundamentals', 'OS context switching & I/O multiplexing', ['mode', 'createdMode', 'umask'], p => ({
    hostReport: getHostOsSystemReport(),
    concurrencyModels: getConcurrencyModelMatrix(),
    ioEvolution: getIoMultiplexingEvolution(),
    posixPermissions: parsePosixMode(p.mode ?? 0o755),
    umaskCalculation: calculateUmask(p.createdMode ?? 0o666, p.umask ?? 0o022),
  })),
  live(1, 'data-structures', 'Data structures: LRU, ring, heap, Bloom, trie', [], () => {
    const cache = new LRUCache<string, number>(2);
    cache.put('a', 1); cache.put('b', 2); cache.get('a'); cache.put('c', 3);
    const ring = new RingBuffer<number>(2);
    [1, 2, 3].forEach(value => ring.enqueue(value));
    const heap = new MinHeap<number>((a, b) => a - b);
    [3, 1, 2].forEach(value => heap.push(value));
    const bloom = new BloomFilter(); bloom.add('known');
    const trie = new TrieRouter(); trie.insert('/orders', 'orders-handler');
    return { lru: { evictedB: cache.get('b') === undefined, retainedA: cache.get('a') },
      ringBuffer: [ring.dequeue(), ring.dequeue()], minHeap: [heap.pop(), heap.pop(), heap.pop()],
      bloom: { known: bloom.test('known'), missing: bloom.test('missing') }, trie: trie.search('/orders') };
  }),

  // Track 2: API, Security & Databases
  live(2, 'rest-pagination', 'Keyset cursor vs offset pagination', [], () => {
    const db = new OrderDatabase();
    const first = db.getWithCursorPagination(null, 5);
    return { offset: db.getWithOffsetPagination(5, 5), firstCursorPage: first,
      nextCursorPage: db.getWithCursorPagination(first.pagination.nextCursor, 5) };
  }),
  live(2, 'idempotency', 'Payment idempotency engine', [], () => {
    const db = new OrderDatabase();
    const key = DistributedTracer.generateTraceId();
    const payload = { customerName: 'Lab customer', amount: 99 };
    return { initial: db.createOrder(payload, key), replay: db.createOrder(payload, key),
      explanation: 'Both requests return the same order. A changed payload with the same key is rejected.' };
  }),
  live(2, 'graphql-dataloader', 'GraphQL N+1 & DataLoader', [], () => runNPlusOneBenchmark()),
  live(2, 'grpc-protobuf', 'gRPC & Protocol Buffers', ['iterations'], p => compareProtobufVsJsonBenchmark(p.iterations || 20000)),
  live(2, 'auth-jwt-rotation', 'JWT refresh rotation & replay detection', [], () => {
    const auth = new AuthService();
    const initial = auth.issueTokenPair('usr_test', 'user@example.com');
    const rotated = auth.rotateRefreshToken(initial.refreshToken, 'user@example.com');
    const replayAttack = auth.rotateRefreshToken(initial.refreshToken, 'user@example.com');
    return { initial, rotated, replayAttack };
  }),
  live(2, 'abac-authorization', 'RBAC vs ABAC authorization', [], p => {
    const engine = new AbacPolicyEngine();
    const subject = p.subject || { id: 'u1', department: 'FINANCE', clearanceLevel: 4, isContractor: false };
    const resource = p.resource || { id: 'd1', ownerId: 'u1', department: 'FINANCE', classificationLevel: 3, status: 'ACTIVE' };
    const env = p.env || { currentHourUtc: 14, isCorporateVpn: true, clientIp: '10.0.1.20' };
    return {
      allowedAction: engine.authorize(subject, resource, 'READ', env),
      deniedContractorDelete: engine.authorize({ ...subject, isContractor: true }, resource, 'DELETE', env),
      deniedClearance: engine.authorize({ ...subject, clearanceLevel: 1 }, resource, 'READ', env),
    };
  }, ['subject', 'resource', 'env']),
  live(2, 'owasp-lab', 'OWASP Top 10 mitigations', [], async p => ({
    sqlInjection: OwaspSecurityLab.testSqlInjection(p.sqlPayload || "admin@test.com' OR '1'='1"),
    noSqlInjection: OwaspSecurityLab.testNoSqlInjection(p.noSqlPayload || { $gt: '' }),
    ssrfValidation: OwaspSecurityLab.validateSsrfUrl(p.ssrfUrl || 'http://169.254.169.254/latest/meta-data/'),
    idorCheck: OwaspSecurityLab.checkIdorAccess('attacker', 'doc_private', 'victim', 'USER'),
    cryptoBcrypt: await OwaspSecurityLab.demonstratePasswordHash('AdminSuperPass2026!'),
    cryptoAesGcm: OwaspSecurityLab.demonstrateAes256GcmEncryption('HighlyConfidentialFinancialData'),
  }), ['sqlPayload', 'noSqlPayload', 'ssrfUrl']),
  live(2, 'acid-transactions', 'ACID properties & isolation anomalies', [], async () => {
    const simulation = new AcidSimulator();
    const dualModeTransfer = globalPostgresAdapter.getMode() === 'IN_MEMORY_FALLBACK'
      ? { ...await new AcidSimulator().executeAtomicTransfer('acc_alice', 'acc_bob', 100), mode: 'IN_MEMORY_FALLBACK' }
      : await globalPostgresAdapter.executeAtomicTransfer('acc_alice', 'acc_bob', 100);
    const levels = await globalPostgresAdapter.isolationAnomalies();
    return {
      ...(levels ? describeIsolation(levels) : {
        isolationMode: 'SIMULATED',
        isolationNote: 'These anomalies are described, not observed. Set DATABASE_URL to run them against PostgreSQL.',
        dirtyRead: simulation.simulateDirtyReadAnomaly(),
        nonRepeatableRead: simulation.simulateNonRepeatableReadAnomaly(),
        phantomRead: simulation.simulatePhantomReadAnomaly(),
      }),
      dualModeTransfer,
      normalTransfer: await simulation.executeAtomicTransfer('acc_alice', 'acc_bob', 100),
      crashRollback: await simulation.executeAtomicTransfer('acc_alice', 'acc_bob', 100, 1),
    };
  }),
  live(2, 'locking-benchmark', 'Lost updates vs pessimistic vs optimistic locking', ['concurrency'], async (p, context) => ({
    noLock: await LockingBenchmark.runNoLock(1000, 10, p.concurrency || 30, context.signal),
    pessimisticLock: await LockingBenchmark.runPessimisticLock(1000, 10, p.concurrency || 30, context.signal),
    optimisticLock: await LockingBenchmark.runOptimisticLock(1000, 10, p.concurrency || 30, context.signal),
  })),
  live(2, 'db-tuning', 'Index tuning & pool sizing', ['cpuCores'], p => ({
    indexMatrix: getIndexTypesComparison(),
    seqScanPlan: analyzeExecutionPlan('SELECT * FROM users WHERE email = ?', false),
    indexOnlyScanPlan: analyzeExecutionPlan('SELECT * FROM users WHERE email = ?', true),
    poolCalculation: calculateOptimalConnectionPool(p.cpuCores || 8, true),
  })),
  live(2, 'polyglot-persistence', 'Polyglot persistence & dual-mode adapters', [], async p => {
    const redis = globalRedisSimulator;
    const lock = redis.acquireDistributedLock('order_checkout_lock');
    redis.zadd('game_leaderboard', 1250, 'NinjaCoder');
    redis.zadd('game_leaderboard', 2400, 'ByteMaster');

    const dualModeLock = await globalRedisAdapter.acquireDistributedLock('dual_order_lock', 5000);
    await globalRedisAdapter.zadd('dual_game_leaderboard', 3500, 'DualMaster');
    const dualLeaderboard = await globalRedisAdapter.zrevrange('dual_game_leaderboard', 3);

    const search = new InvertedIndexSearchEngine();
    search.indexDocument(1, 'Distributed message queues with Kafka and RabbitMQ');
    search.indexDocument(2, 'PostgreSQL query optimization with B-Tree indexes');
    search.indexDocument(3, 'Cache stampede and thundering herd mitigation with Redis');

    if (lock.lockToken) redis.releaseDistributedLock('order_checkout_lock', lock.lockToken);
    if (dualModeLock.lockToken) await globalRedisAdapter.releaseDistributedLock('dual_order_lock', dualModeLock.lockToken);
    return {
      storageMatrix: getPolyglotPersistenceMatrix(),
      redisRedlock: lock,
      redisLeaderboard: redis.zrevrange('game_leaderboard'),
      dualModeRedis: { mode: globalRedisAdapter.getMode(), lock: dualModeLock, leaderboard: dualLeaderboard },
      searchEngineResults: search.search(p.searchQuery || 'message queues'),
    };
  }, ['searchQuery']),

  // Track 3: Architecture & Distributed Systems
  live(3, 'clean-architecture', 'Clean / hexagonal architecture & DDD', [], () => {
    const { useCase } = setupCleanArchitectureLab();
    return useCase.execute({ orderId: `ord_${Date.now()}`, customerId: 'cust_premium', amount: 499 });
  }),
  live(3, 'system-patterns', 'Monolith vs modular monolith vs microservices', [], () => getArchitecturePatternsMatrix()),
  live(3, 'message-broker', 'Event-driven broker: ACK/NACK, retries & DLQ', [], async () => {
    const broker = new MessageBrokerSimulator();
    broker.subscribe('orders', async (msg) => {
      if (msg.payload.simulatePoison) throw new Error('Database connection failed in worker');
    });
    broker.publish('orders', { item: 'Laptop', simulatePoison: false }, 'dedup_order_1');
    broker.publish('orders', { item: 'PoisonPill', simulatePoison: true }, 'dedup_order_2', 2);
    const processedAck = await broker.processNext('orders');
    const retryAttempt = await broker.processNext('orders');
    const deadLetterQueueMoved = await broker.processNext('orders');
    return { processedAck, retryAttempt, deadLetterQueueMoved, dlqContents: broker.getDlqMessages() };
  }),
  live(3, 'outbox-pattern', 'Transactional outbox', [], async () => {
    const outbox = new TransactionalOutboxService();
    await outbox.createOrderAtomically('ord_101', 'cust_alpha', 199.99);
    const brokerDownRelay = await outbox.relayPendingEventsToBroker(true);
    const brokerRecoveredRelay = await outbox.relayPendingEventsToBroker(false);
    // The same pattern on real services, including the duplicate that a relay crash causes.
    const live = globalPostgresAdapter.getMode() === 'LIVE_DATABASE' && globalRedisAdapter.isLive()
      ? await runLiveOutbox(globalPostgresAdapter, globalRedisAdapter)
      : null;
    return { brokerDownRelay, brokerRecoveredRelay, outboxStatus: outbox.getOutboxStatus(), ...(live && { live }) };
  }),
  live(3, 'saga-pattern', 'Saga orchestration & compensation', [], async () => {
    const saga = new OrderSagaOrchestrator();
    const successSaga = await saga.executeOrderSaga({ orderId: 'ord_success_1', customerId: 'cust_a', amount: 89.99, inventoryAvailable: true });
    const failedSaga = await saga.executeOrderSaga({ orderId: 'ord_fail_2', customerId: 'cust_b', amount: 250.0, inventoryAvailable: false });
    return { successSaga, failedSaga };
  }),
  live(3, 'cache-stampede', 'Cache stampede & singleflight', ['concurrency'], async (p, context) => {
    const lab = new CachingEngineLab(context.signal);
    const withoutMutex = await lab.simulateStampedeWithoutMutex('product_1', p.concurrency || 50);
    const withMutex = await lab.simulateStampedeWithSingleflight('product_1', p.concurrency || 50);
    const penetrationTest = lab.queryWithPenetrationDefense('product_unknown_99999');
    return { withoutMutex, withMutex, penetrationTest };
  }),
  live(3, 'cap-theorem', 'CAP theorem split-brain', [], () => {
    const cluster = new CapClusterSimulator();
    cluster.setNetworkPartition(true);
    const cpWriteResult = cluster.writeCP('Node-A', 'data_cp_v2');
    const apWriteResult = cluster.writeAP('Node-A', 'data_ap_v2');
    return { clusterStatus: cluster.getStatus(), cpWriteResult, apWriteResult };
  }),
  live(3, 'eventual-consistency', 'Vector clocks & CRDTs', [], () => {
    const v1 = new VectorClock({ 'Node-A': 2, 'Node-B': 1 });
    const v2 = new VectorClock({ 'Node-A': 1, 'Node-B': 3 });
    const counterA = new PNCounter('nodeA');
    const counterB = new PNCounter('nodeB');
    counterA.increment(15);
    counterB.decrement(5);
    counterA.merge(counterB);
    return { vectorClockComparison: v1.compare(v2), crdtPnCounterConvergedValue: counterA.value() };
  }),
  live(3, 'consistent-hashing', 'Consistent hashing ring', ['keyCount'], p => compareModuloVsConsistentHashing(p.keyCount || 1000)),

  // Track 4: DevOps, Reliability & Observability
  live(4, 'observability', 'Logs, metrics & traces', [], (_p, context) => ({
    // The real one: this request's own trace, exported when an OTLP endpoint is configured.
    requestTrace: {
      traceId: context.traceId ?? null, correlationId: context.correlationId, exported: context.traceExported ?? false,
      note: context.traceId ? 'The traceparent response header carries this trace ID.' : 'This run did not come from a single request.',
    },
    simulatedTrace: { note: 'An invented order across four services, to show a waterfall.', ...DistributedTracer.simulateDistributedOrderTrace() },
    metricsEndpoint: '/metrics', sloEndpoint: '/api/v1/slo', alertRules: 'infra/prometheus/alerts.yml',
    logging: 'Structured Pino logs use the request correlation ID.',
  })),
  live(4, 'devops-k8s', 'Containers & Kubernetes', [], () => ({
    container: { runtime: 'Node.js 22', user: 'node', entrypoint: 'node dist/server.js' },
    probes: { liveness: '/api/v1/health', readiness: '/api/v1/ready' },
    scaling: { replicas: 3, maxReplicas: 10 },
    deployment: 'Example manifests require real credentials and cluster setup. The CI canary stage is a simulation.',
    tracing: 'The server exports real spans over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set. docker compose sends them to Jaeger.',
  })),
  live(4, 'rate-limiting', 'Token bucket vs sliding window', [], () => {
    const tb = new TokenBucketRateLimiter(5, 1);
    const sw = new SlidingWindowRateLimiter(60000, 5);
    return {
      tokenBucketBurst: [tb.allowRequest(2), tb.allowRequest(3), tb.allowRequest(1)],
      slidingWindowTest: Array.from({ length: 6 }, () => sw.allowRequest('client-1')),
    };
  }),
  live(4, 'circuit-breaker', 'Circuit breaker & fallbacks', [], async () => {
    const cb = new CircuitBreaker(2, 100, 1);
    const fail = async () => { throw new Error('Downstream 500 error'); };
    const fb = async () => 'Graceful Fallback Cached Content';
    const call1 = await cb.execute(fail, fb);
    const call2 = await cb.execute(fail, fb);
    return { call1, call2, stateAfterFailures: cb.getState() };
  }),
  live(4, 'retry-backoff', 'Retries with full jitter', [], () => RetryStrategies.simulate50ClientsRetrying()),
  live(4, 'load-stress-benchmark', 'In-process load stress benchmark', ['totalRequests', 'concurrency'], p => runInProcessStressBenchmark(async () => {
    Math.sin(Math.random()) * Math.cos(Math.random());
  }, p.totalRequests || 1000, p.concurrency || 50)),
];

export const EXPERIMENTS: ReadonlyMap<string, ExperimentDefinition> = new Map(definitions.map(definition => [definition.id, definition]));

if (EXPERIMENTS.size !== definitions.length) throw new Error('Duplicate experiment ID in registry');

export function findExperiment(id: string): ExperimentDefinition | undefined {
  return EXPERIMENTS.get(id);
}
