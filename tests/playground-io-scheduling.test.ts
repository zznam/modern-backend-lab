import { describe, expect, it } from 'vitest';
import { buddyAllocator } from '../src/playground/buddy-allocator.js';
import { diskElevator } from '../src/playground/disk-elevator.js';
import { replay, type Command, type Lab } from '../src/playground/model.js';

const cmd = (action: string, args: NonNullable<Command['args']> = {}): Command => ({ action, args });
const enqueue = (id: string, cylinder: number) => cmd('enqueue', { id, cylinder });
const allocate = (name: string, kib: number) => cmd('allocate', { name, kib });
const reserve = (name: string, kib: number, offset: number) => cmd('reserve-at', { name, kib, offset });
const policy = (name: string, direction = 'up') => cmd('set-policy', { policy: name, direction });
const run = (lab: Lab, ...actions: (Command | string)[]) => replay(lab, actions.map(a => typeof a === 'string' ? cmd(a) : a));
const arena = (...actions: (Command | string)[]) => run(buddyAllocator, ...actions);
const disk = (...actions: (Command | string)[]) => run(diskElevator, ...actions);

describe('buddy allocator', () => {
  it('replays all nine operations and packs movable handles around a fixed reservation', () => {
    expect(buddyAllocator.actions).toHaveLength(9);
    expect(new Set(buddyAllocator.example.map(c => c.action))).toEqual(new Set(buddyAllocator.actions.map(a => a.id)));
    const result = replay(buddyAllocator, buddyAllocator.example);
    expect(result.steps[1].observation).toContain('rounding slack');
    expect(result.steps[5].observation).toContain('from offset 40 to 24');
    expect(result.steps[7].observation).toContain('moved 1 of 1');
    expect(result.steps[8].observation).toContain('Payload 9 KiB, rounding slack 3 KiB, free 52 KiB. Largest free block 16 KiB; 36 KiB free outside it.');
    expect(result.steps[9].observation).toContain('offset 16 after 0 splits');
    expect(result.state).toMatchObject({ allocations: [
      { name: 'dma', start: 32, fixed: true, size: 8 }, { name: 'queue', start: 0, fixed: false, size: 4 },
    ] });
  });

  it('chooses the smallest fit before address, breaks ties at the lowest address and locates both block boundaries', () => {
    const { steps } = arena(reserve('fixed', 8, 32), 'probe', allocate('a', 5),
      cmd('locate', { offset: 44 }), cmd('locate', { offset: 45 }), cmd('locate', { offset: 48 }),
      allocate('b', 10), allocate('c', 8), cmd('release', { name: 'a' }), allocate('d', 6));
    expect(steps[1].observation).toContain('offset 40 after 0 splits');
    expect(steps[2].state).toMatchObject({ allocations: [{ start: 32 }, { start: 40, size: 8 }] });
    expect(steps[3].observation).toContain('requested payload');
    expect(steps[4].observation).toContain('rounding slack');
    expect(steps[5].observation).toContain('free 16-KiB block starting at 48');
    expect(steps.at(-1)?.observation).toContain('offset 8');
  });

  it('merges only equal free buddies and recursively recovers the full arena', () => {
    const result = arena(allocate('a', 16), allocate('b', 16), allocate('c', 16), allocate('d', 16),
      cmd('release', { name: 'b' }), cmd('release', { name: 'c' }), cmd('probe', { kib: 24 }),
      'fragmentation', cmd('release', { name: 'a' }), cmd('release', { name: 'd' }), 'compact');
    expect(result.steps[6].observation).toContain('cannot fit. Total free space: 32 KiB');
    expect(result.steps[7].state).toEqual(result.steps[5].state);
    expect(result.steps[7].observation).toContain('Largest free block 16 KiB; 16 KiB free outside it');
    expect(result.steps[9].observation).toContain('producing a 64-KiB free block');
    expect(result.state).toEqual(buddyAllocator.initial());
  });

  it('resizes in place across several orders and within an order, including the full-capacity endpoints', () => {
    const result = arena(reserve('fixed', 1, 0), cmd('resize', { name: 'fixed', kib: 63 }),
      cmd('resize', { name: 'fixed', kib: 64 }), 'fragmentation', cmd('resize', { name: 'fixed', kib: 2 }),
      cmd('resize', { name: 'fixed', kib: 1 }), cmd('locate', { offset: 63 }), cmd('release', { name: 'fixed' }));
    expect(result.steps[1].state).toMatchObject({ free: [], allocations: [{ start: 0, size: 64, requested: 63 }] });
    expect(result.steps[3].observation).toContain('Payload 64 KiB, rounding slack 0 KiB, free 0 KiB');
    expect(result.steps[4].state).toMatchObject({ free: [
      { start: 2, size: 2 }, { start: 4, size: 4 }, { start: 8, size: 8 }, { start: 16, size: 16 }, { start: 32, size: 32 },
    ] });
    expect(result.steps[6].observation).toContain('free 32-KiB block starting at 32');
    expect(result.state).toEqual(buddyAllocator.initial());
  });

  it('keeps the original allocation after rejected relocation, reservation and growth', () => {
    const session = buddyAllocator.start();
    session.apply(allocate('a', 8));
    const before = session.apply(reserve('fixed', 8, 8)).state;
    for (const [command, error] of [
      [cmd('resize', { name: 'a', kib: 16 }), /unavailable/],
      [cmd('resize', { name: 'fixed', kib: 16 }), /aligned/],
      [cmd('relocate', { name: 'a', offset: 8 }), /unavailable/],
      [cmd('relocate', { name: 'fixed', offset: 16 }), /cannot move/],
      [cmd('relocate', { name: 'a', offset: 0 }), /different address/],
      [reserve('other', 5, 4), /aligned/], [reserve('fixed', 1, 9), /unique/],
    ] as const) {
      expect(() => session.apply(command)).toThrow(error);
      expect(session.apply(cmd('fragmentation')).state).toEqual(before);
    }
  });

  it('observes hard capacity, rejects invalid handles, and stores object property names as ordinary data', () => {
    expect(() => arena(allocate('whole', 64), 'allocate')).toThrow(/Step 2: No free 8-KiB/);
    expect(() => arena(allocate('x', 65))).toThrow(/integer between 1 and 64/);
    expect(() => arena('release')).toThrow(/live allocation/);
    expect(() => arena(reserve('edge', 1, 64))).toThrow(/between 0 and 63/);
    expect(() => arena(allocate('__proto__', 1))).toThrow(/allocation ID/);
    expect(() => arena(allocate('a'.repeat(33), 1))).toThrow(/allocation ID/);
    expect(arena(allocate('constructor', 1), cmd('release', { name: 'constructor' })).state).toEqual(buddyAllocator.initial());
  });

  it('packs larger blocks first, keeps equal sizes in address order, and preserves fixed ranges on both sides', () => {
    const result = arena(reserve('lower', 1, 0), reserve('upper', 1, 63), allocate('first', 4),
      allocate('second', 4), allocate('large', 16), cmd('relocate', { name: 'first', offset: 48 }),
      cmd('relocate', { name: 'second', offset: 12 }), 'compact', 'compact');
    expect(result.state).toMatchObject({ allocations: [
      { name: 'lower', start: 0 }, { name: 'upper', start: 63 }, { name: 'first', start: 8 },
      { name: 'second', start: 4 }, { name: 'large', start: 16 },
    ] });
    expect(result.steps.at(-1)?.observation).toContain('moved 0 of 3');
  });
});

describe('disk elevator scheduling', () => {
  it('replays the guide, previews the policy comparison and dispatches the aging override at the exact threshold', () => {
    expect(diskElevator.actions).toHaveLength(9);
    const { steps, state } = replay(diskElevator, diskElevator.example);
    expect(steps[4].state).toEqual(steps[3].state);
    expect(steps[4].observation).toBe('FIFO: first archive, travel 121 cylinders, max wait 108 ticks. SSTF: first redo, travel 98 cylinders, max wait 32 ticks. LOOK: first redo, travel 98 cylinders, max wait 32 ticks. SCAN: first redo, travel 336 cylinders, max wait 32 ticks.');
    expect(steps[8].observation).toContain('Oldest: archive (20 ticks). At threshold: 2. Next: archive by aging, 53 cylinders.');
    expect(steps[9].observation).toContain('Served archive, index-read in order, travelling 121 cylinders');
    expect(state).toMatchObject({ head: 80, queue: [], completed: 3, totalTravel: 136, maxQueueWait: 74, tick: 143 });
  });

  it('services FIFO in arrival order and SSTF by distance, preserving arrival order for equal distances', () => {
    const requests = [enqueue('earlier', 62), enqueue('later', 38), enqueue('near', 49)];
    expect(disk(policy('FIFO'), ...requests, 'dispatch').state).toMatchObject({ head: 62, tick: 13 });
    expect(disk(policy('SSTF'), ...requests, 'dispatch').state).toMatchObject({ head: 49, tick: 2 });
    expect(disk(policy('SSTF'), ...requests.slice(0, 2), 'dispatch').state).toMatchObject({ head: 62 });
    expect(disk(policy('SSTF'), ...requests.slice(0, 2).reverse(), 'dispatch').state).toMatchObject({ head: 38 });
  });

  it('services the current cylinder first during a sweep, including repeated requests without motion', () => {
    const result = disk(policy('SCAN', 'down'), enqueue('above', 60), enqueue('here-a', 50), enqueue('here-b', 50),
      cmd('run-batch', { count: 2 }), 'inspect-queue', 'dispatch');
    expect(result.steps[4].observation).toContain('Served here-a, here-b in order, travelling 0 cylinders');
    expect(result.steps[4].state).toMatchObject({ tick: 2, head: 50, direction: 'down', totalTravel: 0 });
    expect(result.steps[5].observation).toContain('110 cylinders via cylinder 0');
    expect(result.state).toMatchObject({ tick: 113, head: 60, direction: 'up', lastService: { seek: 110, wait: 2 } });
  });

  it('turns LOOK immediately and SCAN at the correct boundary, retaining the service direction after reversal', () => {
    const requests = [enqueue('low', 19), enqueue('high', 20)];
    expect(disk(policy('LOOK'), ...requests, 'dispatch').state).toMatchObject({ direction: 'down', head: 20, totalTravel: 30 });
    expect(disk(policy('SCAN'), ...requests, 'dispatch').state).toMatchObject({ direction: 'down', head: 20, totalTravel: 328 });
    expect(disk(policy('SCAN'), enqueue('last', 199), enqueue('first', 0), 'dispatch', 'dispatch').state)
      .toMatchObject({ head: 0, totalTravel: 348, tick: 350, direction: 'down' });
  });

  it('ages requests from their individual arrival ticks, bypasses sweep detours and honors disabling the override', () => {
    const before = [policy('SCAN'), enqueue('archive', 1), cmd('idle', { ticks: 7 }), enqueue('near', 51)];
    expect(disk(...before, cmd('set-aging', { ticks: 8 }), 'inspect-queue').steps.at(-1)?.observation)
      .toContain('At threshold: 0. Next: near by SCAN, 1 cylinders');
    const exact = disk(...before, cmd('set-aging', { ticks: 7 }), 'compare', 'dispatch');
    expect(exact.steps.at(-2)?.observation).toContain('SCAN: first near');
    expect(exact.state).toMatchObject({ head: 1, direction: 'down', tick: 57, lastService: { seek: 49, reason: 'aging', wait: 7 } });
    expect(disk(...before, cmd('set-aging', { ticks: 7 }), cmd('set-aging', { ticks: 0 }), 'dispatch').state)
      .toMatchObject({ head: 51, lastService: { wait: 0, reason: 'SCAN' } });
  });

  it('cancels without charging time, permits request ID reuse, and drains just the pending requests', () => {
    const result = disk('enqueue', 'cancel', 'inspect-queue', 'compare', enqueue('index-read', 4), cmd('run-batch', { count: 16 }));
    expect(result.steps[1].state).toEqual(diskElevator.initial());
    expect(result.steps[2].observation).toContain('empty at tick 0');
    expect(result.steps[3].observation).toContain('Queue a request');
    expect(result.state).toMatchObject({ tick: 47, totalTravel: 46, queue: [], completed: 1 });
    for (const action of ['cancel', 'dispatch', 'run-batch']) {
      expect(() => disk(action)).toThrow(/pending request|Queue a request/);
    }
  });

  it('enforces queue and cylinder bounds, rejects duplicate or malformed IDs and treats safe names as values', () => {
    const full = Array.from({ length: 16 }, (_, i) => enqueue(`r-${i}`, i));
    expect(() => disk(...full, 'enqueue')).toThrow(/Step 17:.*16-request limit/);
    expect(() => disk('enqueue', 'enqueue')).toThrow(/already queued/);
    expect(() => disk(enqueue('x', -1))).toThrow(/between 0 and 199/);
    expect(() => disk(enqueue('x', 200))).toThrow(/between 0 and 199/);
    expect(() => disk(enqueue('__proto__', 5))).toThrow(/request ID/);
    expect(() => disk(policy('CLOOK'))).toThrow(/listed option/);
    expect(() => disk(cmd('run-batch', { count: 17 }))).toThrow(/between 1 and 16/);
    expect(disk(enqueue('constructor', 0), 'dispatch').state).toMatchObject({ lastService: { id: 'constructor' } });
  });
});
