import { InputError } from '../http-validation.js';
import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

const delivery = section('Delivery and acknowledgements');
const batching = section('Batching and flow control');
const logs = section('Partitioned logs');
const consumers = section('Consumer operations');

function greatestCommonDivisor(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Directly sum the binomial upper tail so rare writes retain their probability.
function enoughFollowers(total: number, needed: number, available: number): number {
  if (!needed) return 1;
  let combinations = 1;
  let tail = 0;
  for (let k = 0; k <= total; k++) {
    if (k >= needed) tail += combinations * available ** k * (1 - available) ** (total - k);
    combinations = combinations * (total - k) / (k + 1);
  }
  return Math.min(1, tail);
}

export const messagingCalculators: Calculator[] = [
  delivery('dead-letter-intake', 'Dead-letter arrival rate', 'Estimate how quickly exhausted messages enter a dead-letter queue.', [
    field('incoming', 'New message rate', 'messages/s', 500, 0, 1e7),
    field('permanent', 'Messages that always fail', '%', 0.1, 0, 100),
    field('transient', 'Per-attempt failure among other messages', '%', 10, 0, 100),
    count('attempts', 'Total delivery attempts', 'attempts', 4, 1, 100),
  ], 'Expected dead-letter arrivals', 'messages/s', v => {
    const poison = v.permanent / 100;
    return v.incoming * (poison + (1 - poison) * (v.transient / 100) ** v.attempts);
  }, 'The permanent failures exhaust every attempt. Other messages fail independently per attempt. Rates describe a steady stream after retries settle.'),

  delivery('lost-ack-duplicates', 'Duplicate processing from lost acknowledgements', 'Estimate extra successful handler executions when acknowledgements are lost and the broker redelivers.', [
    count('messages', 'Original messages', 'messages', 10000, 0, 1e9),
    field('loss', 'Probability an acknowledgement is lost', '%', 2, 0, 100),
    count('attempts', 'Maximum total deliveries per message', 'deliveries', 3, 1, 100),
  ], 'Expected duplicate executions', 'executions', v => {
    const loss = v.loss / 100;
    let duplicates = 0;
    for (let attempt = 1; attempt < v.attempts; attempt++) duplicates = (duplicates + 1) * loss;
    return v.messages * duplicates;
  }, 'Every handler succeeds. A lost acknowledgement triggers the next delivery until the cap. Losses are independent and handlers have no deduplication.'),

  delivery('visibility-renewals', 'Visibility lease renewal count', 'Count periodic extensions needed to keep one delivery invisible until its acknowledgement arrives.', [
    count('complete', 'Time until acknowledgement', 'ms', 95000, 0, 86400000),
    count('visibility', 'Visibility granted at delivery or renewal', 'ms', 30000, 1, 43200000),
    count('every', 'Interval between renewal opportunities', 'ms', 20000, 1, 43200000),
  ], 'Required renewals', 'renewals', v => {
    if (v.complete < v.visibility) return 0;
    if (v.every >= v.visibility) throw new InputError('Renewal interval must be shorter than visibility when an extension is needed.');
    return Math.floor((v.complete - v.visibility) / v.every) + 1;
  }, 'Renewals occur at exact multiples of the interval and reset expiry relative to that instant. An acknowledgement must arrive strictly before expiry. Stop renewing once the lease covers completion.'),

  delivery('cumulative-ack-frames', 'Cumulative acknowledgement frames', 'Count acknowledgement frames when each channel independently acknowledges consecutive deliveries in groups.', [
    count('messages', 'Delivered messages', 'messages', 1000, 0, 1e9),
    count('channels', 'Consumer channels', 'channels', 8, 1, 65536),
    count('batch', 'Deliveries per acknowledgement', 'deliveries', 20, 1, 1e6),
  ], 'Frames sent', 'frames', v => {
    const perChannel = Math.floor(v.messages / v.channels);
    const extra = v.messages % v.channels;
    return extra * Math.ceil((perChannel + 1) / v.batch) + (v.channels - extra) * Math.ceil(perChannel / v.batch);
  }, 'Messages are distributed round-robin. Each channel completes them in order and flushes one final frame if it has a partial group.'),

  delivery('quorum-ack-latency', 'Quorum acknowledgement latency', 'Estimate the mean time for a leader and a required subset of followers to acknowledge a publish.', [
    field('local', 'Leader append latency', 'ms', 2, 0, 60000),
    field('roundTrip', 'Mean follower acknowledgement delay', 'ms', 8, 0.001, 60000),
    count('followers', 'Followers sent the record', 'followers', 4, 0, 64),
    count('needed', 'Follower replies required', 'followers', 2, 0, 64),
  ], 'Expected publish latency', 'ms', v => {
    if (v.needed > v.followers) throw new InputError('Required replies exceed the available followers.');
    let delay = v.local;
    for (let k = 0; k < v.needed; k++) delay += v.roundTrip / (v.followers - k);
    return delay;
  }, 'Followers start in parallel after the leader append. Reply delays are independent exponential variables with the same mean. Zero follower replies completes at the leader append.'),

  delivery('in-sync-write-admission', 'Minimum in-sync write admission', 'Estimate the fraction of writes meeting a minimum in-sync replica requirement given a healthy leader.', [
    count('replicas', 'Total replicas including leader', 'replicas', 3, 1, 32),
    count('minimum', 'Minimum in-sync replicas', 'replicas', 2, 1, 32),
    field('available', 'Individual follower in-sync probability', '%', 95, 0, 100),
  ], 'Writes meeting the requirement', '%', v => {
    if (v.minimum > v.replicas) throw new InputError('Minimum in-sync replicas exceeds the replica count.');
    return 100 * enoughFollowers(v.replicas - 1, v.minimum - 1, v.available / 100);
  }, 'The leader is always in sync. Each follower is independently in sync with the stated probability at admission. Later delivery failures and correlated outages are outside this estimate.'),

  batching('producer-batch-fill', 'Producer linger batch occupancy', 'Estimate how many fixed-size records enter a batch before its byte cap or linger timer flushes it.', [
    count('capacity', 'Usable batch capacity', 'B', 16384, 1, 64 * 1024 ** 2),
    count('size', 'Encoded bytes per record', 'B', 600, 1, 16 * 1024 ** 2),
    count('spacing', 'Time between records', 'ms', 2, 1, 3600000),
    count('linger', 'Linger after first record', 'ms', 10, 0, 3600000),
  ], 'Records in the batch', 'records', v => {
    if (v.size > v.capacity) throw new InputError('A record must fit in the usable batch capacity.');
    return Math.min(Math.floor(v.capacity / v.size), 1 + Math.floor(v.linger / v.spacing));
  }, 'One partition receives records at exactly the stated spacing. The first opens the batch and an arrival exactly at the timer deadline is included. Capacity excludes the batch header.'),

  batching('batch-retry-collateral', 'Healthy records repeated by a batch retry', 'Estimate successful records retried alongside failing neighbors when an entire delivery batch is retried once.', [
    count('size', 'Records per batch', 'records', 10, 1, 10000),
    field('failure', 'Record failure probability', '%', 3, 0, 100),
    count('batches', 'Batches processed', 'batches', 100, 0, 1e6),
  ], 'Expected healthy records repeated', 'records', v => {
    if (v.size === 1 || v.failure === 100) return 0;
    const failure = v.failure / 100;
    const otherFailed = -Math.expm1((v.size - 1) * Math.log1p(-failure));
    return v.batches * v.size * (1 - failure) * otherFailed;
  }, 'Every record in the first attempt is processed. Independent failures trigger exactly one retry of the whole batch. Only records that succeeded on the first attempt count as collateral.'),

  batching('consumer-credit-window', 'Consumer prefetch credit floor', 'Size the initial delivery credit to keep synchronous worker lanes busy while replacements arrive.', [
    count('lanes', 'Parallel processing lanes', 'lanes', 4, 1, 65536),
    count('processing', 'Processing time per delivery', 'ms', 25, 1, 3600000),
    count('refill', 'Acknowledgement to replacement delay', 'ms', 40, 0, 3600000),
  ], 'Delivery credits needed', 'messages', v => v.lanes * (1 + Math.ceil(v.refill / v.processing)),
  'All lanes start together and acknowledge immediately on completion. Each acknowledgement returns one credit. Replacement arrivals at a processing boundary can start immediately.'),

  batching('safe-poll-batch', 'Consumer poll processing limit', 'Find the largest serial batch that leaves enough time for commit and a safety margin within one poll interval.', [
    count('interval', 'Maximum poll interval', 'ms', 300000, 1, 86400000),
    count('commit', 'Fixed per-poll commit and housekeeping', 'ms', 100, 0, 3600000),
    count('reserve', 'Safety margin', 'ms', 5000, 0, 3600000),
    count('perRecord', 'Worst-case work per record', 'ms', 50, 1, 3600000),
  ], 'Records per poll', 'records', v => Math.max(0, Math.floor((v.interval - v.reserve - v.commit) / v.perRecord)),
  'One thread processes the full batch before polling again. Fixed costs and per-record work are bounded by the supplied values. A zero result means no full record fits.'),

  logs('segment-roll-interval', 'Log segment roll interval', 'Calculate when a regular append stream first opens a second segment under byte and age thresholds.', [
    count('segment', 'Usable segment size', 'KiB', 1024, 1, 1048576),
    count('record', 'Encoded append size', 'B', 2048, 1, 16 * 1024 ** 2),
    count('spacing', 'Append spacing', 'ms', 10, 1, 3600000),
    count('age', 'Maximum segment age', 'ms', 60000, 1, 86400000),
  ], 'Time to first roll', 'ms', v => {
    const slots = Math.max(1, Math.floor(v.segment * 1024 / v.record));
    return Math.min(slots, Math.ceil(v.age / v.spacing)) * v.spacing;
  }, 'The segment opens on the first append at time zero. A later append rolls first if it would exceed capacity or its age reaches the limit. An oversize first record occupies a segment alone.'),

  logs('partition-remap', 'Modulo partition remapping', 'Predict the percentage of keys sent to a different partition when the modulus of a fixed hash changes.', [
    count('before', 'Original partition count', 'partitions', 12, 1, 1000000),
    count('after', 'New partition count', 'partitions', 18, 1, 1000000),
  ], 'Keys changing partition', '%', v => 100 * (1 - greatestCommonDivisor(v.before, v.after) / Math.max(v.before, v.after)),
  'Partition IDs start at zero and hashes are uniform over a full common period of both moduli. Existing records stay where they were written.'),

  logs('hot-key-partition-load', 'Hot-key partition utilization', 'Estimate utilization on the partition receiving a single disproportionately active key.', [
    field('rate', 'All keyed records', 'records/s', 12000, 0, 1e8),
    field('hot', 'Traffic from the hot key', '%', 15, 0, 100),
    count('partitions', 'Partition count', 'partitions', 16, 1, 1000000),
    field('capacity', 'Service rate per partition', 'records/s', 2000, 0.01, 1e8),
  ], 'Hot partition utilization', '%', v => {
    const hotShare = v.hot / 100;
    return 100 * v.rate * (hotShare + (1 - hotShare) / v.partitions) / v.capacity;
  }, 'The hot key maps to one partition. All remaining traffic spreads evenly, including to that partition. Values above 100% indicate offered load beyond its capacity.'),

  logs('transaction-visibility-gap', 'Open transaction visibility gap', 'Count replicated offset positions hidden from a committed reader while an early transaction remains open.', [
    count('end', 'Next offset at the leader log end', 'offset', 10200, 1, 1e12),
    count('unreplicated', 'Trailing positions above the high watermark', 'offsets', 20, 0, 1e9),
    count('firstOpen', 'First offset of the earliest open transaction', 'offset', 10000, 0, 1e12),
  ], 'Replicated positions withheld', 'offsets', v => {
    if (v.unreplicated > v.end || v.firstOpen >= v.end) throw new InputError('The unreplicated suffix must fit in the log and the open transaction must start before its end.');
    return Math.max(0, v.end - v.unreplicated - v.firstOpen);
  }, 'Watermarks are exclusive next offsets. A committed reader stops at the earlier of the high watermark and the earliest open transaction. Positions can include control records.'),

  logs('broker-expansion-copy', 'Broker expansion copy volume', 'Estimate physical replica bytes that must enter new, empty brokers to achieve equal placement.', [
    field('logical', 'Logical log volume before replication', 'GiB', 2400, 0, 1e8),
    count('replicas', 'Replication factor', 'copies', 3, 1, 32),
    count('current', 'Existing brokers', 'brokers', 6, 1, 10000),
    count('added', 'New empty brokers', 'brokers', 2, 0, 10000),
  ], 'Volume copied into new brokers', 'GiB', v => {
    if (v.replicas > v.current) throw new InputError('Existing brokers must accommodate the replication factor.');
    return v.logical * v.replicas * v.added / (v.current + v.added);
  }, 'Replicas have equal byte size and each broker ends with an equal share. Use this ideal lower bound for a fine-grained layout. Ignore concurrent appends, discrete replica sizes and temporary extra transfers.'),

  consumers('offset-commit-replay', 'Crash replay from periodic offset commits', 'Estimate completed records replayed after a crash when partitions commit once per fixed record count.', [
    count('assigned', 'Assigned partitions', 'partitions', 12, 1, 1000000),
    count('perCommit', 'Completed records per partition per commit', 'records', 100, 1, 1e6),
  ], 'Expected completed records replayed', 'records', v => v.assigned * (v.perCommit - 1) / 2,
  'Per partition, the crash is equally likely at any completed-record phase from zero to one below the commit threshold. The threshold record commits immediately. In-flight records are excluded.'),

  consumers('range-assignment-excess', 'Range assignment peak imbalance', 'Compare the busiest consumer under per-topic range assignment with a globally balanced assignment.', [
    count('topics', 'Topics subscribed by every consumer', 'topics', 4, 1, 10000),
    count('partitions', 'Partitions in each topic', 'partitions', 10, 1, 1000000),
    count('consumers', 'Group consumers', 'consumers', 3, 1, 1000000),
  ], 'Extra partitions on busiest consumer', 'partitions', v =>
    v.topics * Math.ceil(v.partitions / v.consumers) - Math.ceil(v.topics * v.partitions / v.consumers),
  'Every topic has the same number of partitions and identical ordered subscribers. Per-topic range assignment gives remainder partitions to the first consumers. All partitions carry equal weight.'),

  consumers('rebalance-pause-work', 'Consumer rebalance lost service', 'Measure processing capacity lost during a group-wide pause followed by handoff delays on moving partitions.', [
    count('partitions', 'Assigned partitions', 'partitions', 24, 1, 1000000),
    count('moving', 'Partitions handed to new owners', 'partitions', 6, 0, 1000000),
    count('pause', 'Group-wide pause', 'ms', 200, 0, 3600000),
    count('handoff', 'Additional pause per moving partition', 'ms', 1500, 0, 3600000),
  ], 'Unavailable partition time', 'partition-seconds', v => {
    if (v.moving > v.partitions) throw new InputError('Moving partitions cannot exceed the assigned partition count.');
    return (v.partitions * v.pause + v.moving * v.handoff) / 1000;
  }, 'All partitions pause together. Only the moving subset stays idle during the additional handoff period. Sum capacity loss across partitions even when their pauses overlap in wall time.'),
];
