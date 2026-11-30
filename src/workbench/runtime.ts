import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

const transport = section('Network transport');
const runtime = section('Runtime resources');
const concurrency = section('Concurrency');

const rtt = field('rtt', 'Round-trip time', 'ms', 40, 0, 60_000);
const mtu = count('mtu', 'Path MTU', 'bytes', 1500, 576, 65_535);
const cores = count('cores', 'Available cores', 'cores', 8, 1, 4096);
const workers = count('workers', 'Parallel workers', 'workers', 8, 1, 100_000);
const items = count('items', 'Items to process', 'items', 1000, 1, 100_000_000);

export const runtimeCalculators: Calculator[] = [
  transport('bandwidth-delay-product', 'Bandwidth-delay product',
    'Size the amount of in-flight data needed to fill a path.',
    [field('rate', 'Link bandwidth', 'Mbit/s', 1000, 0.001, 2_000_000), rtt],
    'In-flight data', 'bytes', ({ rate, rtt }) => rate * rtt * 125,
    'Uses decimal link rates and the full round-trip time at constant bandwidth.'),

  transport('tcp-segment-payload', 'TCP segment payload',
    'Find how many application bytes fit in a TCP segment on an IPv4 path.',
    [mtu, count('ipOptions', 'IPv4 option words', '4-byte words', 0, 0, 10),
      count('tcpOptions', 'TCP option words', '4-byte words', 3, 0, 10)],
    'Maximum segment payload', 'bytes', ({ mtu, ipOptions, tcpOptions }) => mtu - 40 - 4 * (ipOptions + tcpOptions),
    'Subtracts the two 20-byte base headers and their padded options from the IP MTU.'),

  transport('ethernet-frame-rate', 'Ethernet frame rate',
    'Estimate the frame-processing rate a NIC must sustain at line rate.',
    [field('rate', 'Link bandwidth', 'Gbit/s', 10, 0.001, 2000),
      count('frame', 'MAC frame including FCS', 'bytes', 1518, 64, 16_384)],
    'Frames at line rate', 'frames/s', ({ rate, frame }) => rate * 1e9 / (8 * (frame + 20)),
    'Each frame occupies another 8 bytes of preamble and delimiter plus a 12-byte interframe gap.'),

  transport('fiber-round-trip', 'Fiber propagation delay',
    'Estimate the round-trip latency floor between two sites.',
    [field('distance', 'One-way fiber route', 'km', 1000, 0, 100_000),
      field('speed', 'Signal speed in fiber', 'km/ms', 200, 150, 250)],
    'Propagation round trip', 'ms', ({ distance, speed }) => 2 * distance / speed,
    'Uses physical route length in each direction and excludes switching and queueing.'),

  transport('cold-https-first-byte', 'Cold HTTPS first byte',
    'Budget first-byte latency on a new TCP connection with a full TLS 1.3 handshake.',
    [field('dns', 'DNS resolution', 'ms', 20, 0, 60_000), rtt,
      field('server', 'Server processing', 'ms', 15, 0, 60_000)],
    'Time to first byte', 'ms', ({ dns, rtt, server }) => dns + 3 * rtt + server,
    'Adds DNS, one TCP RTT, one TLS RTT, one request-response RTT, and server work. Assumes no retries or TLS HelloRetryRequest.'),

  transport('slow-start-flights', 'TCP slow-start flights',
    'Count the transmission flights needed to send a response from a cold congestion window.',
    [count('segments', 'Response size', 'segments', 150, 0, 100_000_000),
      count('initial', 'Initial window', 'segments', 10, 1, 65_535)],
    'Transmission flights', 'flights', ({ segments, initial }) => Math.ceil(Math.log2(1 + segments / initial)),
    'Each successful flight doubles the window. Assumes full-size segments, unlimited receive window, and no threshold or loss.'),

  transport('compression-crossover', 'Compression break-even bandwidth',
    'Find the link speed below which compressing a payload saves elapsed time.',
    [field('size', 'Original payload', 'KiB', 64, 0.001, 1_048_576),
      field('reduction', 'Payload size reduction', '%', 50, 0, 100),
      field('work', 'Encoding and decoding time', 'ms', 2, 0.001, 60_000)],
    'Break-even bandwidth', 'Mbit/s', ({ size, reduction, work }) => size * 1024 * 8 * (reduction / 100) / (work * 1000),
    'Encoding, transfer, and decoding occur in sequence. Only wire bytes saved offset the extra processing time.'),

  transport('http2-session-count', 'HTTP/2 session count',
    'Estimate the number of connections needed for a target number of simultaneous requests.',
    [count('streams', 'Simultaneous requests', 'requests', 800, 0, 10_000_000),
      count('limit', 'Peer stream limit per connection', 'streams', 100, 1, 1_000_000)],
    'Required connections', 'connections', ({ streams, limit }) => Math.ceil(streams / limit),
    'Each request occupies one open stream and every connection has the same peer-advertised limit.'),

  transport('ipv4-subnet-hosts', 'IPv4 subnet capacity',
    'Count conventional host addresses in a broadcast subnet.',
    [count('prefix', 'Network prefix length', 'bits', 24, 0, 30)],
    'Addressable hosts', 'hosts', ({ prefix }) => 2 ** (32 - prefix) - 2,
    'Reserves the network and broadcast addresses. Provider-specific reservations and point-to-point prefixes are outside this model.'),

  transport('websocket-frame-size', 'Client WebSocket frame size',
    'Budget the wire bytes for one application message from a WebSocket client.',
    [count('payload', 'Application payload', 'bytes', 256, 0, 1_073_741_824)],
    'Masked frame size', 'bytes', ({ payload }) => {
      const extendedLength = payload <= 125 ? 0 : payload <= 65_535 ? 2 : 8;
      return payload + 6 + extendedLength;
    },
    'One uncompressed RFC 6455 frame includes a 2-byte header, a 4-byte client mask, and the required extended length.'),

  transport('base64-wire-size', 'Base64 payload size',
    'Budget space for binary content embedded in a text payload.',
    [count('bytes', 'Binary payload', 'bytes', 1024, 0, 1_073_741_824)],
    'Encoded size', 'bytes', ({ bytes }) => 4 * Math.ceil(bytes / 3),
    'Uses padded RFC 4648 Base64 with ASCII output and no line breaks, prefixes, or JSON delimiters.'),

  transport('ipv4-fragment-count', 'IPv4 fragmentation',
    'Find how many packets an IPv4 router must emit for a datagram on a smaller link.',
    [count('payload', 'IP payload', 'bytes', 4096, 0, 65_515), mtu],
    'Resulting IP packets', 'packets', ({ payload, mtu }) => {
      const lastCapacity = mtu - 20;
      const alignedCapacity = Math.floor(lastCapacity / 8) * 8;
      return 1 + Math.max(0, Math.ceil((payload - lastCapacity) / alignedCapacity));
    },
    'Fragmentation is permitted. Each header is 20 bytes and each nonfinal fragment carries a multiple of 8 payload bytes.'),

  runtime('request-cpu-cores', 'CPU cores for request load',
    'Size whole cores for a request rate and a target utilization.',
    [field('rate', 'Request rate', 'requests/s', 800, 0, 10_000_000),
      field('cost', 'CPU time per request', 'ms', 5, 0.001, 60_000),
      field('utilization', 'Target core utilization', '%', 70, 1, 100)],
    'Required CPU cores', 'cores', ({ rate, cost, utilization }) => Math.ceil(rate * cost / (10 * utilization)),
    'CPU work spreads evenly across cores. Enter CPU time for one request, excluding time waiting for I/O.'),

  runtime('thread-stack-reservation', 'Thread stack reservation',
    'Estimate the virtual address space reserved for a thread pool.',
    [count('threads', 'Thread count', 'threads', 256, 1, 1_000_000),
      count('stack', 'Usable stack per thread', 'KiB', 1024, 1, 65_536),
      count('guard', 'Guard space per thread', 'KiB', 4, 0, 65_536)],
    'Reserved address space', 'MiB', ({ threads, stack, guard }) => threads * (stack + guard) / 1024,
    'Each reservation includes a separate guard region. Physical memory usage depends on pages actually touched.'),

  runtime('allocation-headroom', 'Heap allocation runway',
    'Estimate when current heap headroom will run out at a sustained allocation rate.',
    [field('free', 'Available heap headroom', 'MiB', 512, 0, 16_777_216),
      field('allocation', 'Allocation rate', 'MiB/s', 32, 0.001, 1_000_000)],
    'Time until headroom fills', 's', ({ free, allocation }) => free / allocation,
    'Assumes a fixed heap limit with no reclamation or growth during the interval.'),

  runtime('object-layout-size', 'Aligned object footprint',
    'Estimate a fixed-layout object allocation after end padding.',
    [count('header', 'Object header', 'bytes', 16, 0, 1024),
      count('fields', 'Field area including internal padding', 'bytes', 21, 1, 16_777_216),
      count('alignmentBits', 'Alignment exponent (2 raised to this power)', 'bits', 3, 0, 12)],
    'Aligned object size', 'bytes', ({ header, fields, alignmentBits }) => {
      const alignment = 2 ** alignmentBits;
      return Math.ceil((header + fields) / alignment) * alignment;
    },
    'Rounds the header and field area up to the allocation alignment. Excludes referenced objects and allocator metadata.'),

  runtime('memory-page-span', 'Memory page span',
    'Count virtual pages touched by a buffer at an arbitrary byte offset.',
    [count('offset', 'Buffer start offset', 'bytes', 4090, 0, 2 ** 40),
      count('length', 'Buffer length', 'bytes', 32, 0, 2 ** 40),
      count('page', 'Page size', 'KiB', 4, 1, 1_048_576)],
    'Pages touched', 'pages', ({ offset, length, page }) => length === 0 ? 0 : Math.ceil((offset % (page * 1024) + length) / (page * 1024)),
    'The buffer is contiguous and page zero begins at offset zero. An empty buffer touches no pages.'),

  runtime('descriptor-session-limit', 'File descriptor session ceiling',
    'Estimate the maximum simultaneous sessions a process can accept.',
    [count('limit', 'Process descriptor limit', 'FDs', 65_536, 1, 16_777_216),
      count('reserved', 'Descriptors reserved for other work', 'FDs', 256, 0, 16_777_216),
      count('session', 'Descriptors per session', 'FDs', 2, 1, 65_536)],
    'Session ceiling', 'sessions', ({ limit, reserved, session }) => Math.floor(Math.max(0, limit - reserved) / session),
    'Every connection consumes a fixed descriptor count. A reservation that exhausts the limit leaves zero session slots.'),

  runtime('cpu-quota-throttling', 'CPU quota throttle interval',
    'Estimate how long a busy container is throttled during each quota period.',
    [field('period', 'Quota period', 'ms', 100, 1, 1000),
      field('quota', 'CPU quota per period', 'CPU-ms', 200, 1, 4_096_000), cores],
    'Throttled time per period', 'ms', ({ period, quota, cores }) => Math.max(0, period - quota / cores),
    'All available cores execute continuously until the shared CPU quota is exhausted. Assumes no quota bursting.'),

  runtime('roofline-performance', 'Roofline compute ceiling',
    'Estimate peak throughput for a kernel with a known arithmetic intensity.',
    [field('peak', 'Peak compute rate', 'GFLOP/s', 800, 0.001, 10_000_000),
      field('bandwidth', 'Sustained memory bandwidth', 'GB/s', 50, 0.001, 100_000),
      field('intensity', 'Arithmetic intensity', 'FLOP/byte', 4, 0, 100_000)],
    'Attainable upper bound', 'GFLOP/s', ({ peak, bandwidth, intensity }) => Math.min(peak, bandwidth * intensity),
    'The roofline bound is the smaller of peak compute and bandwidth times arithmetic intensity, using decimal units.'),

  runtime('tlb-reach', 'TLB reach',
    'Estimate address space covered by one level of a translation lookaside buffer.',
    [count('entries', 'Usable TLB entries', 'entries', 128, 1, 1_048_576),
      count('page', 'Mapped page size', 'KiB', 4, 1, 1_048_576)],
    'Translation coverage', 'MiB', ({ entries, page }) => entries * page / 1024,
    'Each entry maps one distinct page of the same size. Conflicts can reduce effective coverage.'),

  runtime('context-switch-demand', 'Context-switch CPU demand',
    'Estimate the number of CPU cores spent changing execution contexts.',
    [field('switches', 'Aggregate switch rate', 'switches/s', 100_000, 0, 100_000_000),
      field('cost', 'CPU time per switch', 'µs', 2, 0, 10_000)],
    'CPU demand', 'core equivalents', ({ switches, cost }) => switches * cost / 1e6,
    'Multiplies measured switch cost by the aggregate rate across all cores.'),

  runtime('instructions-per-cycle', 'Instructions per cycle',
    'Estimate instruction throughput per clock cycle for a single-core workload.',
    [field('instructions', 'Retired instructions', 'million', 100, 0, 1_000_000_000),
      field('time', 'Active core time', 'ms', 20, 0.001, 3_600_000),
      field('frequency', 'Effective clock frequency', 'GHz', 2.5, 0.001, 20)],
    'Instructions per cycle', 'IPC', ({ instructions, time, frequency }) => instructions / (time * frequency),
    'Assumes one active CPU core at the supplied average frequency for the measured interval.'),

  runtime('vector-lane-occupancy', 'SIMD lane occupancy',
    'Measure how much vector capacity is used by a loop with a partial final vector.',
    [items, count('lanes', 'Elements per vector', 'lanes', 8, 1, 1024)],
    'Active lane share', '%', ({ items, lanes }) => 100 * items / (Math.ceil(items / lanes) * lanes),
    'Each group issues a full vector operation. Only unused lanes of the last group are masked.'),

  concurrency('amdahl-speedup', 'Amdahl parallel speedup',
    'Estimate the speedup from adding workers when part of a job must stay serial.',
    [field('serial', 'Serial fraction', '%', 10, 0, 100), workers],
    'Ideal speedup', '×', ({ serial, workers }) => 100 / (serial + (100 - serial) / workers),
    'Work size is fixed and the parallel fraction splits evenly with no scheduling overhead.'),

  concurrency('blocking-worker-count', 'Blocking worker pool',
    'Estimate how many blocking workers keep a set of cores occupied.',
    [cores, field('compute', 'Compute time per cycle', 'ms', 5, 0.001, 60_000),
      field('wait', 'Blocked time per cycle', 'ms', 20, 0, 600_000)],
    'Worker count', 'workers', ({ cores, compute, wait }) => Math.ceil(cores * (1 + wait / compute)),
    'Independent workers alternate CPU work with blocking waits. Downstream capacity and synchronization can limit the pool.'),

  concurrency('little-inflight', 'Mean in-flight requests',
    'Estimate average request concurrency from observed throughput and elapsed time.',
    [field('rate', 'Completed requests per second', 'requests/s', 2000, 0, 10_000_000),
      field('elapsed', 'Mean request time', 'ms', 75, 0, 600_000)],
    'Mean in-flight requests', 'requests', ({ rate, elapsed }) => rate * elapsed / 1000,
    'Uses Little’s law for a stable workload and measures throughput and elapsed time across the same boundary.'),

  concurrency('burst-buffer-depth', 'Burst buffer depth',
    'Size the queue required to absorb a temporary arrival surge.',
    [field('arrival', 'Burst arrival rate', 'jobs/s', 1500, 0, 10_000_000),
      field('service', 'Aggregate service rate', 'jobs/s', 1000, 0, 10_000_000),
      field('duration', 'Burst duration', 's', 2, 0, 86_400)],
    'Peak added queue depth', 'jobs', ({ arrival, service, duration }) => Math.ceil(Math.max(0, arrival - service) * duration),
    'Starts with an empty queue. Arrivals and service are continuous at constant rates for the entire burst.'),

  concurrency('weighted-service-share', 'Weighted scheduler share',
    'Allocate a saturated service pool to one weighted workload.',
    [field('capacity', 'Total service capacity', 'jobs/s', 1000, 0, 10_000_000),
      count('weight', 'Workload weight', 'weight', 3, 1, 1_000_000),
      count('others', 'Combined competing weight', 'weight', 7, 0, 1_000_000)],
    'Allocated service rate', 'jobs/s', ({ capacity, weight, others }) => capacity * weight / (weight + others),
    'All workloads are backlogged and jobs have equal cost under proportional weighted service.'),

  concurrency('lock-queue-wait', 'Serialized lock wait',
    'Estimate mean time waiting to acquire a single contended lock.',
    [field('hold', 'Mean critical section time', 'ms', 2, 0.001, 60_000),
      field('busy', 'Lock utilization', '%', 80, 0, 99.99)],
    'Mean waiting time', 'ms', ({ hold, busy }) => hold * busy / (100 - busy),
    'Models one first-come-first-served lock as an M/M/1 queue with Poisson arrivals and exponential hold times.'),

  concurrency('reduction-tree-depth', 'Fan-in reduction depth',
    'Count synchronization rounds needed to combine partial results.',
    [items, count('fanin', 'Maximum inputs per reducer', 'inputs', 4, 2, 65_536)],
    'Reduction rounds', 'rounds', ({ items, fanin }) => {
      let remaining = items;
      let rounds = 0;
      while (remaining > 1) {
        remaining = Math.ceil(remaining / fanin);
        rounds++;
      }
      return rounds;
    },
    'Every level combines as many inputs as possible. Reducers within one level run concurrently.'),

  concurrency('pipeline-batch-time', 'Pipeline batch completion',
    'Estimate the time for a batch to clear a three-stage pipeline.',
    [items, field('read', 'Input stage service time', 'ms', 2, 0.001, 60_000),
      field('process', 'Processing stage service time', 'ms', 5, 0.001, 60_000),
      field('emit', 'Output stage service time', 'ms', 3, 0.001, 60_000)],
    'Batch completion time', 'ms', ({ items, read, process, emit }) => read + process + emit + (items - 1) * Math.max(read, process, emit),
    'Each stage has one dedicated worker and constant service time. Items move in order through an initially empty pipeline.'),

  concurrency('dispatch-chunk-size', 'Dispatch chunk size',
    'Find the smallest batch that keeps task dispatch within an overhead budget.',
    [field('dispatch', 'Fixed dispatch cost per batch', 'µs', 50, 0, 1_000_000),
      field('work', 'Useful work per item', 'µs', 10, 0.001, 1_000_000),
      field('budget', 'Maximum overhead share of total time', '%', 5, 0.01, 100)],
    'Minimum items per batch', 'items', ({ dispatch, work, budget }) => Math.max(1, Math.ceil(dispatch * (100 - budget) / (work * budget))),
    'Every nonempty batch pays one dispatch cost. Items have identical useful work and overhead is a share of total batch time.'),

  concurrency('parallel-wave-time', 'Parallel batch makespan',
    'Estimate how long a fixed worker pool takes to complete a finite job set.',
    [items, workers, field('duration', 'Duration per job', 'ms', 20, 0.001, 600_000)],
    'Completion time', 'ms', ({ items, workers, duration }) => Math.ceil(items / workers) * duration,
    'All jobs are ready at startup, each takes one worker, and a partial final wave costs a full job duration.'),

  concurrency('closed-loop-throughput', 'Closed-loop client throughput',
    'Estimate sustained requests per second from a fixed client population.',
    [count('clients', 'Active clients', 'clients', 200, 0, 10_000_000),
      field('response', 'Mean response time', 'ms', 75, 0.001, 600_000),
      field('think', 'Mean think time', 'ms', 125, 0, 600_000)],
    'Request throughput', 'requests/s', ({ clients, response, think }) => clients * 1000 / (response + think),
    'Each client waits for one response, thinks, and then issues its next request.'),
];
