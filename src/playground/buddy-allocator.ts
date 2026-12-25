import { action, defineLab, intField, reject, textField, rule } from './model.js';

const CAPACITY = 64; // All sizes and offsets are in KiB.
interface Block { start: number; size: number }
interface Allocation extends Block { name: string; requested: number; fixed: boolean }
interface Arena { capacityKiB: number; free: Block[]; allocations: Allocation[] }

function blockSize(requested: number) {
  return 2 ** Math.ceil(Math.log2(requested));
}

function freeKiB(free: Block[]) {
  return free.reduce((total, block) => total + block.size, 0);
}

function byAddress(a: Block, b: Block) {
  return a.start - b.start;
}

function sourceBlock(free: Block[], size: number, address?: number, packLow = false) {
  const candidates = free.filter(b => b.size >= size &&
    (address === undefined || (b.start <= address && address + size <= b.start + b.size)));
  return candidates.sort(packLow ? byAddress : (a, b) => a.size - b.size || byAddress(a, b))[0];
}

// Take one aligned descendant of a free block. Keep the other half at each split.
function take(free: Block[], size: number, address?: number, packLow = false): Block {
  if (address !== undefined && address % size !== 0) reject(`The address must be aligned to ${size} KiB.`);
  const source = sourceBlock(free, size, address, packLow);
  if (!source) reject(address === undefined
    ? `No free ${size}-KiB buddy block fits (${freeKiB(free)} KiB free in total).`
    : `A free ${size}-KiB block is unavailable at offset ${address}.`);
  const target = address ?? source.start;
  free.splice(free.indexOf(source), 1);
  let { start, size: width } = source;
  while (width > size) {
    width /= 2;
    const middle = start + width;
    free.push({ start: target < middle ? middle : start, size: width });
    if (target >= middle) start = middle;
  }
  free.sort(byAddress);
  return { start, size };
}

function releaseBlock(free: Block[], block: Block) {
  let { start, size } = block;
  while (size < CAPACITY) {
    const buddy = free.findIndex(b => b.size === size && b.start === (start ^ size));
    if (buddy < 0) break;
    start = Math.min(start, free[buddy].start);
    free.splice(buddy, 1);
    size *= 2;
  }
  free.push({ start, size });
  free.sort(byAddress);
  return size;
}

function findAllocation(state: Arena, name: string) {
  return state.allocations.find(a => a.name === name) ?? reject('Choose a live allocation.');
}

function allocate(state: Arena, name: string, requested: number, address?: number) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) reject('Use a 1–32 character allocation ID with letters, digits, dashes or underscores, starting with a letter or digit.');
  if (state.allocations.some(a => a.name === name)) reject('Choose a unique allocation ID.');
  const block = take(state.free, blockSize(requested), address);
  state.allocations.push({ name, requested, fixed: address !== undefined, ...block });
  return `${name} occupies ${block.size} KiB at offset ${block.start} for a ${requested}-KiB request.`;
}

// Stage release and reallocation together so failed moves and growth preserve the arena.
function replaceBlock(state: Arena, allocation: Allocation, requested: number, address: number) {
  const free = state.free.slice();
  releaseBlock(free, allocation);
  const block = take(free, blockSize(requested), address);
  state.free = free;
  Object.assign(allocation, block, { requested });
}

const name = textField('name', 'Allocation ID', 'cache');
const size = intField('kib', 'Requested KiB', 5, 1, CAPACITY);
const offset = (value: number) => intField('offset', 'Offset in KiB', value, 0, CAPACITY - 1);
const memory = action<Arena>;

export const buddyAllocator = defineLab<Arena>({
  id: 'buddy-allocator', area: 'Operating systems', title: 'Buddy memory allocator',
  description: 'Manage a 64-KiB arena of aligned power-of-two blocks, down to 1 KiB. A name acts as a stable handle when compaction or relocation moves its block. Fixed-address reservations stay in place.',
  initial: () => ({ capacityKiB: CAPACITY, free: [{ start: 0, size: CAPACITY }], allocations: [] }),
  invariants: [
    rule('Free and allocated blocks cover memory exactly once', s => {
      const blocks = [...s.free, ...s.allocations].sort((a, b) => a.start - b.start);
      let end = 0;
      for (const block of blocks) {
        if (block.start !== end) return false;
        end += block.size;
      }
      return end === s.capacityKiB;
    }),
    rule('Every block is a power of two, aligned to its size', s => [...s.free, ...s.allocations].every(block =>
      Number.isInteger(Math.log2(block.size)) && block.start % block.size === 0)),
    rule('Two free buddies are always merged', s => s.free.every(block => block.size === s.capacityKiB
      || !s.free.some(other => other.size === block.size && other.start === (block.start ^ block.size)))),
  ],
  actions: [
    memory('allocate', 'Allocate memory', 'Split the smallest fitting free block. Break equal-size ties by lowest address.', [name, size],
      (state, args) => allocate(state, String(args.name), Number(args.kib))),
    memory('reserve-at', 'Reserve a fixed address', 'Claim an aligned block at the supplied offset and keep its address fixed through compaction.', [
      textField('name', 'Reservation ID', 'dma'), size, offset(32),
    ], (state, args) => allocate(state, String(args.name), Number(args.kib), Number(args.offset))),
    memory('release', 'Release and coalesce', 'Free an allocation and repeatedly merge a matching free buddy of the same size.', [name], (state, args) => {
      const allocation = findAllocation(state, String(args.name));
      const merged = releaseBlock(state.free, allocation);
      state.allocations.splice(state.allocations.indexOf(allocation), 1);
      return `Released ${allocation.name} (${allocation.size} KiB), producing a ${merged}-KiB free block.`;
    }),
    memory('resize', 'Resize in place', 'Keep the starting address. Shrinking releases excess buddies. Growth requires aligned free neighbors.', [
      name, intField('kib', 'New requested KiB', 9, 1, CAPACITY),
    ], (state, args) => {
      const allocation = findAllocation(state, String(args.name));
      const previous = allocation.size;
      replaceBlock(state, allocation, Number(args.kib), allocation.start);
      return `Resized ${allocation.name} at offset ${allocation.start} from a ${previous}-KiB to a ${allocation.size}-KiB block.`;
    }),
    memory('relocate', 'Move an allocation', 'Move a nonfixed allocation to another aligned free address, then coalesce the space it leaves.', [
      name, offset(48),
    ], (state, args) => {
      const allocation = findAllocation(state, String(args.name));
      if (allocation.fixed) reject('Fixed-address reservations cannot move.');
      const target = Number(args.offset);
      const previous = allocation.start;
      if (target === previous) reject('Choose a different address.');
      replaceBlock(state, allocation, allocation.requested, target);
      return `Moved ${allocation.name} from offset ${previous} to ${target}.`;
    }),
    memory('compact', 'Compact movable allocations', 'Keep fixed reservations, then pack movable blocks largest first at the lowest available address. Equal sizes retain address order.', [], state => {
      const free = [{ start: 0, size: CAPACITY }];
      for (const a of state.allocations.filter(a => a.fixed)) take(free, a.size, a.start);
      const movable = state.allocations.filter(a => !a.fixed).sort((a, b) => b.size - a.size || byAddress(a, b));
      const placements = movable.map(a => take(free, a.size, undefined, true).start);
      const moved = movable.filter((a, i) => a.start !== placements[i]).length;
      movable.forEach((a, i) => { a.start = placements[i]; });
      state.free = free;
      return `Compaction moved ${moved} of ${movable.length} movable allocations. Largest free block: ${Math.max(0, ...free.map(b => b.size))} KiB.`;
    }),
    memory('probe', 'Preview allocation', 'Calculate the placement and required splits for a request using the current free list.', [size], (state, args) => {
      const required = blockSize(Number(args.kib));
      const source = sourceBlock(state.free, required);
      if (!source) return `A ${required}-KiB block cannot fit. Total free space: ${freeKiB(state.free)} KiB.`;
      return `A ${required}-KiB block would start at offset ${source.start} after ${Math.log2(source.size / required)} splits.`;
    }),
    memory('locate', 'Inspect an address', 'Find the free block, requested payload or rounding slack containing an offset.', [offset(5)], (state, args) => {
      const at = Number(args.offset);
      const contains = (b: Block) => b.start <= at && at < b.start + b.size;
      const allocation = state.allocations.find(contains);
      if (!allocation) {
        const block = state.free.find(contains)!;
        return `Offset ${at} lies in the free ${block.size}-KiB block starting at ${block.start}.`;
      }
      const delta = at - allocation.start;
      return `Offset ${at} is ${delta} KiB into ${allocation.name}, inside its ${delta < allocation.requested ? 'requested payload' : 'rounding slack'}.`;
    }),
    memory('fragmentation', 'Measure fragmentation', 'Account for payload, rounding slack, total free space and free space outside the largest block.', [], state => {
      const payload = state.allocations.reduce((sum, a) => sum + a.requested, 0);
      const free = freeKiB(state.free);
      const largest = Math.max(0, ...state.free.map(b => b.size));
      return `Payload ${payload} KiB, rounding slack ${CAPACITY - free - payload} KiB, free ${free} KiB. Largest free block ${largest} KiB; ${free - largest} KiB free outside it.`;
    }),
  ],
  example: [
    { action: 'allocate' }, { action: 'locate' }, { action: 'reserve-at' }, { action: 'resize' },
    { action: 'allocate', args: { name: 'queue', kib: 4 } }, { action: 'relocate', args: { name: 'queue', offset: 24 } },
    { action: 'release' }, { action: 'compact' }, { action: 'fragmentation' }, { action: 'probe', args: { kib: 12 } },
  ],
});
