import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

const KiB = 1024;
const MiB = KiB ** 2;

// Count levels using integers so a tree exactly at a power of its fanout has the correct height.
function reductionLevels(items: number, fanout: number): number {
  let levels = 1;
  while (items > 1) {
    items = Math.ceil(items / fanout);
    levels++;
  }
  return levels;
}

const layout = section('Page and index layout');
const storage = section('Storage operations');
const recovery = section('Backup and maintenance');
const query = section('Query planning');
const pipeline = section('Data pipelines');

export const dataCalculators: Calculator[] = [
  layout('heap-page-slots', 'Heap page capacity', 'Find how many complete rows fit on a slotted database page.', [
    count('page', 'Page size', 'KiB', 8, 1, 128),
    count('header', 'Page header', 'B', 24, 0, 512),
    count('row', 'Inline row including its header', 'B', 120, 1, 131072),
    count('slot', 'Slot entry per row', 'B', 4, 0, 64),
  ], 'Rows per page', 'rows', v => Math.floor((v.page * KiB - v.header) / (v.row + v.slot)),
  'All rows have the same aligned width and must fit entirely on one page.'),

  layout('btree-lookup-height', 'B+ tree lookup depth', 'Estimate page visits from the root to a leaf in a packed index.', [
    count('entries', 'Indexed entries', 'entries', 1e7, 1, 1e12),
    count('perLeaf', 'Entries per packed leaf', 'entries', 100, 1, 65536),
    count('fanout', 'Children per internal page', 'children', 128, 2, 65536),
  ], 'Root-to-leaf visits', 'pages', v => reductionLevels(Math.ceil(v.entries / v.perLeaf), v.fanout),
  'Each level packs children to the stated fanout. A single leaf also serves as the root.'),

  layout('bloom-filter-bytes', 'Bloom filter bit budget', 'Size a membership filter for a target false-positive probability.', [
    count('keys', 'Expected distinct keys', 'keys', 1e6, 1, 1e12),
    field('falsePositive', 'Target false-positive rate', '%', 1, 0.000001, 99),
  ], 'Bit array rounded to bytes', 'B', v => Math.ceil(-v.keys * Math.log(v.falsePositive / 100) / (8 * Math.LN2 ** 2)),
  'The ideal Bloom model assumes uniform independent hashes and an optimal hash count. Actual implementations add rounding and metadata.'),

  layout('dictionary-column-bytes', 'Dictionary-encoded column', 'Estimate the encoded payload of a column with a shared dictionary.', [
    count('rows', 'Values encoded', 'rows', 1e6, 0, 1e12),
    count('entries', 'Entries in the shared dictionary', 'entries', 256, 1, 1e8),
    count('width', 'Bytes per dictionary value', 'B', 24, 1, 65536),
  ], 'Dictionary and packed codes', 'B',
  v => v.entries * v.width + Math.ceil(v.rows * Math.ceil(Math.log2(v.entries)) / 8),
  'The dictionary has fixed-width values. Codes are bit-packed together. A singleton dictionary implies its only value without storing codes.'),

  layout('sparse-index-seek', 'Sparse index seek span', 'Size the worst sequential search after seeking to a sparse index anchor.', [
    count('rows', 'Sorted records', 'rows', 1e7, 1, 1e12),
    count('budget', 'Index memory budget', 'KiB', 1024, 1, 1e7),
    count('anchor', 'Bytes per indexed key and offset', 'B', 32, 1, 1024),
  ], 'Maximum records inspected after seek', 'rows',
  v => Math.ceil(v.rows / Math.floor(v.budget * KiB / v.anchor)),
  'Each anchor points to the start of an evenly sized group. Keys within the selected group are scanned until the match or its insertion point.'),

  layout('extent-tail-slack', 'File allocation slack', 'Measure unused space in the last allocated extent of a file.', [
    count('bytes', 'Logical file size', 'B', 5e6, 0, 1e14),
    count('extent', 'Allocation extent', 'KiB', 64, 1, 1e6),
  ], 'Unused allocated space', 'B', v => {
    const block = v.extent * KiB;
    return (block - v.bytes % block) % block;
  }, 'The file is dense and the allocator uses whole fixed-size extents.'),

  layout('prefix-key-savings', 'Index prefix compression', 'Estimate net savings when sorted keys omit a common prefix between restart points.', [
    count('keys', 'Keys in the block', 'keys', 1024, 1, 1e9),
    count('interval', 'Keys per restart group', 'keys', 16, 1, 65536),
    count('prefix', 'Omitted prefix per compressed key', 'B', 12, 0, 4096),
    count('tag', 'Extra prefix metadata per compressed key', 'B', 1, 0, 16),
  ], 'Net bytes saved', 'B', v => (v.keys - Math.ceil(v.keys / v.interval)) * (v.prefix - v.tag),
  'The first key in every group is stored in full. Negative savings indicate expansion. Restart offsets are excluded.'),

  storage('erasure-stripe-size', 'Erasure-coded object size', 'Budget data, parity and padding for a striped object.', [
    count('payload', 'Object payload', 'KiB', 10000, 0, 1e10),
    count('shard', 'Shard size per stripe', 'KiB', 256, 1, 1e6),
    count('data', 'Data shards per stripe', 'shards', 6, 1, 256),
    count('parity', 'Parity shards per stripe', 'shards', 3, 1, 256),
  ], 'Physical object size', 'KiB', v =>
    Math.ceil(v.payload / (v.shard * v.data)) * (v.data + v.parity) * v.shard,
  'Every stripe writes full-sized shards. The last stripe pads the object with zeros.'),

  storage('parity-random-iops', 'Single-parity random I/O', 'Convert application reads and small overwrites into physical disk operations.', [
    field('reads', 'Random reads', 'reads/s', 3000, 0, 1e8),
    field('writes', 'Random overwrites', 'writes/s', 500, 0, 1e8),
  ], 'Aggregate disk demand', 'IOPS', v => v.reads + 4 * v.writes,
  'A read costs one operation. A small single-parity overwrite reads old data and parity, then writes new data and parity. There is no coalescing.'),

  storage('volume-reserve-runway', 'Disk reserve runway', 'Forecast when a growing volume will reach its free-space reserve.', [
    field('total', 'Volume capacity', 'GiB', 1000, 1, 1e8),
    field('used', 'Capacity currently used', '%', 60, 0, 100),
    field('reserve', 'Free-space reserve', '%', 15, 0, 100),
    field('growth', 'Net daily growth', 'GiB/day', 10, 0.001, 1e7),
  ], 'Time until reserve is reached', 'days', v => Math.max(0, 100 - v.used - v.reserve) / 100 * v.total / v.growth,
  'Growth stays constant. A volume already inside the reserve has zero runway.'),

  storage('ssd-endurance-days', 'SSD write endurance', 'Estimate how long the remaining rated host-write budget will last.', [
    field('remaining', 'Remaining rated host writes', 'TB', 600, 0, 1e7),
    field('daily', 'Measured daily host writes', 'GB/day', 500, 0.001, 1e9),
  ], 'Days of write budget', 'days', v => v.remaining * 1000 / v.daily,
  'TB and GB are decimal. This compares host writes with a host-write rating and assumes the observed workload continues.'),

  storage('lsm-write-amplification', 'LSM write amplification', 'Compare ingest volume with bytes flushed and rewritten by compaction.', [
    field('ingest', 'Logical ingest', 'GiB', 100, 0.001, 1e9),
    field('flush', 'Bytes written by flushes', 'GiB', 80, 0, 1e9),
    field('compact', 'Bytes written by compactions', 'GiB', 320, 0, 1e10),
  ], 'Table-file write amplification', '×', v => (v.flush + v.compact) / v.ingest,
  'Counters cover the same observation window. Only table-file writes are counted.'),

  storage('compaction-scratch-space', 'Compaction scratch space', 'Find headroom needed while a compaction keeps its input files live.', [
    field('inputs', 'Total input file size', 'GiB', 200, 0, 1e8),
    field('drop', 'Discardable input bytes', '%', 25, 0, 100),
    field('temp', 'Additional temporary files', 'GiB', 5, 0, 1e7),
  ], 'Additional free space required', 'GiB', v => v.inputs * (100 - v.drop) / 100 + v.temp,
  'Surviving bytes retain their input compression ratio. Output and temporary files coexist until the swap.'),

  storage('multipart-part-size', 'Multipart upload sizing', 'Choose a whole-MiB part size that respects an upload part-count limit.', [
    field('object', 'Object size', 'MiB', 25600, 0.001, 1e10),
    count('limit', 'Maximum number of parts', 'parts', 1000, 1, 1e6),
    count('minimum', 'Minimum configured part size', 'MiB', 5, 1, 65536),
  ], 'Configured part size', 'MiB', v => Math.max(v.minimum, Math.ceil(v.object / v.limit)),
  'The last part may be shorter. The storage service must support the calculated part size.'),

  recovery('checkpoint-flush-rate', 'Checkpoint flush bandwidth', 'Size the disk bandwidth needed to write a checkpoint before its deadline.', [
    count('pages', 'Dirty pages in checkpoint', 'pages', 262144, 0, 1e10),
    count('page', 'Page size', 'KiB', 8, 1, 128),
    field('window', 'Flush window', 's', 60, 0.001, 86400),
  ], 'Required bandwidth', 'MiB/s', v => v.pages * v.page / KiB / v.window,
  'Each dirty page is written once. The checkpoint has the entire flush window available.'),

  recovery('wal-outage-retention', 'WAL outage retention', 'Reserve log space for a downstream consumer that may disconnect.', [
    field('rate', 'Peak WAL generation', 'MiB/s', 10, 0, 1e6),
    field('outage', 'Maximum disconnection', 'h', 4, 0, 8760),
    field('margin', 'Additional headroom', '%', 20, 0, 500),
  ], 'WAL to retain', 'GiB', v => v.rate * v.outage * 3600 / KiB * (1 + v.margin / 100),
  'WAL accumulates at the supplied rate throughout the outage. Segment rounding is excluded.'),

  recovery('incremental-backup-chain', 'Incremental backup footprint', 'Estimate storage across retained full backups and their incremental chains.', [
    field('full', 'Size of one full backup', 'GiB', 500, 0.001, 1e7),
    field('change', 'Average incremental size relative to full', '%', 3, 0, 100),
    count('increments', 'Incrementals per full backup', 'backups', 6, 0, 3650),
    count('chains', 'Complete chains retained', 'chains', 4, 1, 1000),
  ], 'Backup storage', 'GiB', v => v.chains * v.full * (1 + v.increments * v.change / 100),
  'Each chain has one full backup. Backup sizes already reflect compression, and each chain occupies its own storage.'),

  storage('request-storage-growth', 'Storage growth from requests', 'Turn a request rate into the data stored over a retention period.', [
    field('rate', 'Request rate', 'requests/s', 500, 0, 1e7),
    field('writes', 'Requests that store data', '%', 20, 0, 100),
    field('record', 'Stored size per write, including indexes', 'B', 600, 0, 1e9),
    field('retention', 'Retention', 'days', 90, 0, 36500),
  ], 'Stored data', 'GiB', v => v.rate * (v.writes / 100) * v.record * v.retention * 86400 / 1024 ** 3,
  'The rate is constant, no row is updated or deleted before its retention ends, and replicas are not counted.'),

  recovery('database-restore-time', 'Database restore time', 'Combine a base backup restore and sequential log replay into a recovery estimate.', [
    field('base', 'Base backup to restore', 'GiB', 512, 0, 1e7),
    field('baseRate', 'Effective restore rate', 'MiB/s', 200, 0.001, 1e7),
    field('log', 'Log to replay', 'GiB', 16, 0, 1e7),
    field('replayRate', 'Effective replay rate', 'MiB/s', 50, 0.001, 1e7),
  ], 'Restore and replay time', 'min', v => (v.base / v.baseRate + v.log / v.replayRate) * KiB / 60,
  'Replay starts after the base restore and both rates stay constant. Startup and validation time are excluded.'),

  recovery('backfill-batch-pause', 'Backfill batch throttle', 'Set the pause after each batch to keep a migration under a row-rate cap.', [
    count('batch', 'Rows per batch', 'rows', 1000, 1, 1e8),
    field('rate', 'Row-rate cap', 'rows/s', 2000, 0.001, 1e9),
    field('work', 'Time spent executing one batch', 'ms', 120, 0, 1e8),
  ], 'Pause after each batch', 'ms', v => Math.max(0, v.batch * 1000 / v.rate - v.work),
  'One worker runs batches serially. When batch execution already limits throughput, the pause is zero.'),

  recovery('snapshot-changed-blocks', 'Snapshot copy-on-write blocks', 'Estimate how many original blocks a snapshot preserves during random writes.', [
    count('blocks', 'Blocks in the volume', 'blocks', 1e6, 1, 1e12),
    count('writes', 'Single-block overwrites', 'writes', 250000, 0, 1e12),
  ], 'Expected distinct changed blocks', 'blocks', v =>
    v.writes === 0 ? 0 : -v.blocks * Math.expm1(v.writes * Math.log1p(-1 / v.blocks)),
  'Writes select blocks independently and uniformly. Only the first overwrite of each block preserves an original copy.'),

  recovery('completed-backup-rpo', 'Periodic backup recovery point', 'Estimate the oldest recoverable snapshot immediately before the next backup completes.', [
    field('interval', 'Time between backup starts', 'h', 24, 0.001, 8760),
    field('duration', 'Backup completion time', 'h', 2, 0, 8760),
  ], 'Worst-case age of latest completed snapshot', 'h', v => v.interval + v.duration,
  'Each backup snapshots at its start and becomes usable on completion. All scheduled backups succeed with equal durations and may overlap.'),

  query('index-scan-crossover', 'Index lookup crossover', 'Find how many uncached row lookups fit inside a sequential scan time budget.', [
    field('scan', 'Measured full scan', 'ms', 500, 0, 1e8),
    field('startup', 'Fixed index traversal', 'ms', 2, 0, 1e8),
    field('lookup', 'Additional time per matching row', 'ms', 0.5, 0.000001, 1e6),
  ], 'Affordable matching rows', 'rows', v => Math.max(0, Math.floor((v.scan - v.startup) / v.lookup)),
  'Lookups are serial and have equal cost. Zero means there is no budget for a matching row.'),

  query('equi-join-fanout', 'Many-to-many join fanout', 'Predict output size before joining duplicate keys on both sides.', [
    count('keys', 'Join keys present on both sides', 'keys', 10000, 0, 1e8),
    count('left', 'Left rows per matching key', 'rows', 3, 1, 1000),
    count('right', 'Right rows per matching key', 'rows', 5, 1, 1000),
  ], 'Joined output', 'rows', v => v.keys * v.left * v.right,
  'Every matching key has the stated multiplicities. The join is an inner equality join with no remaining filters.'),

  query('hash-join-build-memory', 'Hash join build memory', 'Size payload entries and the bucket array for an in-memory hash join.', [
    count('rows', 'Build-side rows', 'rows', 1e6, 1, 1e10),
    count('entry', 'Payload and link bytes per entry', 'B', 72, 1, 65536),
    count('bucket', 'Bucket pointer width', 'B', 8, 1, 64),
    field('load', 'Target entries per bucket', 'entries/bucket', 0.75, 0.01, 32),
  ], 'Hash table memory', 'MiB', v => (v.rows * v.entry + Math.ceil(v.rows / v.load) * v.bucket) / MiB,
  'Each row has one chained entry, and each bucket has one pointer. Allocation headers and power-of-two rounding are excluded.'),

  query('external-sort-passes', 'External merge sort passes', 'Plan full-data passes when a sort exceeds its buffer budget.', [
    count('pages', 'Input data pages', 'pages', 1e6, 1, 1e12),
    count('buffers', 'Buffer pages available', 'pages', 128, 3, 1e6),
  ], 'Passes including initial run formation', 'passes',
  v => reductionLevels(Math.ceil(v.pages / v.buffers), v.buffers - 1),
  'The first pass sorts one buffer load per run. Each merge pass reserves one output page and uses all remaining buffers for inputs.'),

  query('block-loop-join-io', 'Block nested-loop join reads', 'Estimate page reads when the inner input is rescanned for each outer chunk.', [
    count('outer', 'Outer input pages', 'pages', 2000, 1, 1e7),
    count('inner', 'Inner input pages', 'pages', 4000, 1, 1e7),
    count('buffers', 'Buffer pages', 'pages', 128, 3, 1e6),
  ], 'Input page reads', 'reads', v => v.outer + Math.ceil(v.outer / (v.buffers - 2)) * v.inner,
  'One page each serves the inner input and output. Each outer chunk triggers a full uncached inner scan.'),

  query('view-refresh-break-even', 'Materialized view break-even', 'Determine the number of reads needed to recover the cost of one view refresh.', [
    field('refresh', 'Refresh execution cost', 'CPU ms', 2000, 0, 1e9),
    field('saving', 'CPU saved per read using the view', 'CPU ms/read', 12, 0.000001, 1e7),
  ], 'Minimum reads per refresh', 'reads', v => Math.ceil(v.refresh / v.saving),
  'Refresh and read costs are measured in the same CPU-time units. Each served read realizes the same saving.'),

  query('distributed-top-k', 'Distributed top-k fan-in', 'Bound the candidate rows sent to a coordinator for a global top-k query.', [
    count('shards', 'Queried shards', 'shards', 32, 1, 1e6),
    count('local', 'Maximum eligible rows per shard', 'rows', 50000, 0, 1e9),
    count('limit', 'Global result limit', 'rows', 100, 1, 1e8),
  ], 'Maximum candidates sent', 'rows', v => v.shards * Math.min(v.local, v.limit),
  'Each shard orders by the same total ordering and sends its local top k. The query uses no offset or WITH TIES.'),

  pipeline('consumer-catchup-rate', 'Consumer catch-up rate', 'Set a consumption target that clears an existing backlog by a deadline.', [
    count('backlog', 'Pending records', 'records', 1e6, 0, 1e12),
    field('arrival', 'Continuing arrivals', 'records/s', 1000, 0, 1e9),
    field('deadline', 'Catch-up window', 'min', 30, 0.001, 525600),
  ], 'Required average processing rate', 'records/s', v => v.arrival + v.backlog / (60 * v.deadline),
  'Arrivals remain steady, and consumers operate throughout the window.'),

  pipeline('dedup-window-memory', 'Exact deduplication state', 'Estimate memory for keys retained by a time-bounded duplicate filter.', [
    field('unique', 'New unique keys', 'keys/s', 5000, 0, 1e8),
    field('window', 'Key retention window', 'min', 15, 0, 10080),
    count('entry', 'Allocated bytes per key with metadata', 'B', 64, 1, 4096),
  ], 'Steady-state key memory', 'MiB', v => v.unique * v.window * 60 * v.entry / MiB,
  'Only the first arrival creates an entry. Expiry is exact and repeated arrivals do not extend a key’s lifetime.'),

  pipeline('hopping-window-updates', 'Hopping-window fanout', 'Bound aggregate updates from one event when adjacent event-time windows overlap.', [
    count('window', 'Window duration', 's', 300, 1, 604800),
    count('slide', 'Time between window starts', 's', 30, 1, 604800),
    count('aggregates', 'Aggregates per window', 'aggregates', 3, 1, 1e4),
  ], 'Maximum aggregate updates per event', 'updates', v => Math.ceil(v.window / v.slide) * v.aggregates,
  'Windows are half-open and equally spaced on the event timeline. Each event updates every aggregate in every window that contains it.'),

  pipeline('mapper-combine-shuffle', 'Map-side combine savings', 'Estimate how much shuffle traffic a local aggregate removes.', [
    count('groups', 'Total local key groups across mappers', 'groups', 100000, 1, 1e8),
    count('records', 'Input records per local group', 'records', 8, 1, 10000),
    count('before', 'Wire bytes per raw record', 'B', 32, 1, 4096),
    count('after', 'Wire bytes per combined record', 'B', 48, 1, 4096),
  ], 'Shuffle traffic saved', 'MiB', v => v.groups * (v.records * v.before - v.after) / MiB,
  'Each local group emits one aggregate. Negative savings mean the aggregate increases traffic.'),

  pipeline('cdc-update-bandwidth', 'Change-data-capture update traffic', 'Budget change-stream bytes for update records with optional before images.', [
    field('updates', 'Row updates', 'updates/s', 5000, 0, 1e8),
    count('row', 'Encoded size of one row image', 'B', 400, 1, 1e6),
    field('before', 'Updates carrying a before image', '%', 100, 0, 100),
    count('envelope', 'Metadata per update', 'B', 80, 0, 65536),
  ], 'Update stream bandwidth', 'MiB/s', v => v.updates * (v.row * (1 + v.before / 100) + v.envelope) / MiB,
  'Every update has one after image, and before images have the same average encoded size. Transport framing is excluded.'),

  pipeline('merged-partition-mean', 'Merge partition averages', 'Recover a global measurement average from two rollups without re-reading their rows.', [
    count('firstCount', 'Observations in first partition', 'rows', 1000, 1, 1e10),
    field('firstMean', 'First partition mean', 'units', 40, -1e8, 1e8),
    count('nextCount', 'Observations in second partition', 'rows', 8000, 1, 1e10),
    field('nextMean', 'Second partition mean', 'units', 50, -1e8, 1e8),
  ], 'Combined mean', 'units',
  v => (v.firstCount * v.firstMean + v.nextCount * v.nextMean) / (v.firstCount + v.nextCount),
  'Partitions are disjoint, summarize the same measurement, and count only observations contributing to each mean.'),

  pipeline('pipeline-checkpoint-period', 'Pipeline checkpoint period', 'Balance checkpoint overhead against expected recomputation after a failure.', [
    field('pause', 'Time to save one checkpoint', 's', 10, 0.01, 60),
    field('mtbf', 'Mean time between failures', 'h', 24, 1, 87600),
  ], 'Estimated checkpoint period', 'min', v => Math.sqrt(2 * v.pause * v.mtbf * 3600) / 60,
  'The first-order model balances checkpoint time per period with half a period of lost work per failure. It assumes rare independent failures and a constant checkpoint cost.'),
];
