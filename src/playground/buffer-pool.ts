import { action, choiceField, defineLab, intField, reject, textField, rule } from './model.js';

type Policy = 'LRU' | 'FIFO';
interface DiskPage { page: string; value: string }
interface Frame extends DiskPage { pins: number; dirty: boolean; loadedAt: number; lastPin: number }
interface Pool {
  capacity: number; policy: Policy; clock: number; disk: DiskPage[]; frames: Frame[];
  hits: number; pageReads: number; writebacks: number;
}
const MAX_FRAMES = 6;
const MAX_PAGES = 12;
const MAX_PINS = 8;

function diskPage(s: Pool, page: string) {
  return s.disk.find(item => item.page === page) ?? reject(`Allocate page ${page} on disk first.`);
}

function resident(s: Pool, page: string) {
  return s.frames.find(frame => frame.page === page) ?? reject(`Page ${page} has no resident frame.`);
}

function writeback(s: Pool, frame: Frame) {
  if (!frame.dirty) return false;
  diskPage(s, frame.page).value = frame.value;
  frame.dirty = false;
  s.writebacks++;
  return true;
}

function evict(s: Pool, frame: Frame) {
  if (frame.pins) reject(`Page ${frame.page} is still pinned. Pin count: ${frame.pins}.`);
  const written = writeback(s, frame);
  s.frames.splice(s.frames.indexOf(frame), 1);
  return `Evicted ${frame.page}${written ? ' after writing its dirty value to disk' : ' without a disk write'}.`;
}

function candidates(s: Pool) {
  const age = s.policy === 'LRU' ? 'lastPin' : 'loadedAt';
  return s.frames.filter(frame => frame.pins === 0).sort((a, b) => a[age] - b[age]);
}

const op = action<Pool>;
const page = textField('page', 'Page ID', 'orders');
export const bufferPool = defineLab<Pool>({
  id: 'buffer-pool', area: 'Storage internals', title: 'Database buffer pool',
  description: 'Pin disk pages into a bounded pool, modify their in-memory values and follow dirty writebacks. LRU uses the last successful pin. FIFO uses the original load time. Each operation runs to completion before the next.',
  initial: () => ({ capacity: 2, policy: 'LRU', clock: 0, disk: [], frames: [], hits: 0, pageReads: 0, writebacks: 0 }),
  invariants: [
    rule('A clean page matches the disk', s => s.frames.every(frame => frame.dirty || s.disk.find(row => row.page === frame.page)?.value === frame.value)),
    rule('A pinned page is never evicted', (s, before) => before.frames.every(old => !old.pins || s.frames.some(frame => frame.page === old.page))),
    rule('The pool never holds more pages than its capacity', s => s.frames.length <= s.capacity),
  ],
  actions: [
    op('allocate', 'Allocate a disk page', 'Create a page on disk with an initial value, outside the frame pool. Up to twelve pages are available. Page reads and writebacks count buffer I/O only.',
      [page, textField('value', 'Initial value', 'pending')], (s, a) => {
        const id = String(a.page);
        if (s.disk.some(item => item.page === id)) reject('Choose a new page ID.');
        if (s.disk.length === MAX_PAGES) reject('The simulated disk already holds twelve pages.');
        s.disk.push({ page: id, value: String(a.value) });
        return `Allocated ${id} on disk. Fetch it with a pin to load a frame.`;
      }),
    op('pin', 'Pin a page', 'Take a reference to a resident page or load it on a miss. A full pool replaces the first eligible unpinned frame under the chosen policy. Each page supports eight concurrent pins.',
      [page], (s, a) => {
        const id = String(a.page);
        const disk = diskPage(s, id);
        const existing = s.frames.find(frame => frame.page === id);
        if (existing) {
          if (existing.pins === MAX_PINS) reject('This page already has eight pins.');
          existing.pins++;
          existing.lastPin = ++s.clock;
          s.hits++;
          return `Hit ${id}. Pin count: ${existing.pins}.`;
        }
        let replacement = '';
        if (s.frames.length === s.capacity) {
          const victim = candidates(s)[0] ?? reject('All frames are pinned. Release a pin before loading another page.');
          replacement = evict(s, victim) + ' ';
        }
        const time = ++s.clock;
        s.frames.push({ ...disk, pins: 1, dirty: false, loadedAt: time, lastPin: time });
        s.pageReads++;
        return `${replacement}Loaded ${id} from disk with one pin.`;
      }),
    op('unpin', 'Release a pin', 'Release exactly one reference. A frame becomes eligible for replacement when its last pin is released.',
      [page], (s, a) => {
        const frame = resident(s, String(a.page));
        if (!frame.pins) reject(`Page ${frame.page} is already unpinned.`);
        frame.pins--;
        return `Released one pin on ${frame.page}. Remaining pins: ${frame.pins}.`;
      }),
    op('write', 'Modify a pinned page', 'Replace the in-memory page value and mark the frame dirty. Its backing page keeps the last persisted value.',
      [page, textField('value', 'New in-memory value', 'paid')], (s, a) => {
        const frame = resident(s, String(a.page));
        if (!frame.pins) reject('Pin the page before modifying it.');
        frame.value = String(a.value);
        frame.dirty = true;
        return `Marked ${frame.page} dirty in memory. Its disk value is ${JSON.stringify(diskPage(s, frame.page).value)}.`;
      }),
    op('flush', 'Flush one frame', 'Write the current dirty value to disk and keep the resident frame and its pins. Flushing a clean frame performs no disk write.',
      [page], (s, a) => {
        const frame = resident(s, String(a.page));
        return writeback(s, frame) ? `Flushed ${frame.page}. The frame is clean. Pin count: ${frame.pins}.`
          : `Page ${frame.page} is already clean. No writeback was needed.`;
      }),
    op('evict', 'Evict a named frame', 'Remove one specified unpinned page from the pool. A dirty page is written back before its frame is released.',
      [page], (s, a) => evict(s, resident(s, String(a.page)))),
    op('set-policy', 'Select a replacement policy', 'Switch between least recently pinned and first loaded. Resident frames keep their existing access and load timestamps.',
      [choiceField('policy', 'Replacement policy', 'FIFO', ['LRU', 'FIFO'])], (s, a) => {
        s.policy = a.policy as Policy;
        const order = candidates(s).map(frame => frame.page);
        return `Using ${s.policy}. Unpinned eviction order: ${JSON.stringify(order)}.`;
      }),
    op('set-capacity', 'Resize the frame pool', 'Set capacity from one to six frames. Shrinking evicts the required unpinned pages in policy order and writes back dirty victims.',
      [intField('frames', 'Frame capacity', 1, 1, MAX_FRAMES)], (s, a) => {
        const capacity = Number(a.frames);
        const count = Math.max(0, s.frames.length - capacity);
        const eligible = candidates(s);
        if (eligible.length < count) reject('The requested capacity is smaller than the number of pinned frames.');
        const removals = eligible.slice(0, count).map(frame => evict(s, frame));
        s.capacity = capacity;
        return [`Frame capacity: ${capacity}.`, ...removals].join(' ');
      }),
    op('inspect', 'Compare memory and disk', 'Read the backing value and any resident copy, reporting pins and dirty status without changing access order or I/O counters.',
      [page], (s, a) => {
        const backing = diskPage(s, String(a.page));
        const frame = s.frames.find(item => item.page === backing.page);
        const detail = frame ? `memory ${JSON.stringify(frame.value)}, pin count ${frame.pins}, ${frame.dirty ? 'dirty' : 'clean'}` : 'no resident frame';
        return `${backing.page}: disk ${JSON.stringify(backing.value)}, ${detail}.`;
      }),
  ],
  example: [
    { action: 'allocate' }, { action: 'allocate', args: { page: 'stock', value: '8' } },
    { action: 'pin' }, { action: 'write' }, { action: 'inspect' }, { action: 'flush' }, { action: 'unpin' },
    { action: 'pin', args: { page: 'stock' } }, { action: 'write', args: { page: 'stock', value: '7' } },
    { action: 'unpin', args: { page: 'stock' } }, { action: 'pin' }, { action: 'unpin' }, { action: 'set-policy' },
    { action: 'set-capacity' }, { action: 'evict', args: { page: 'stock' } }, { action: 'inspect', args: { page: 'stock' } },
  ],
});
