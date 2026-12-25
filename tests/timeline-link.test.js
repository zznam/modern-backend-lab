import { describe, expect, it } from 'vitest';
import { decodeTimeline, encodeTimeline, MAX_LINK_PAYLOAD } from '../public/timeline-link.js';

const payloadOf = fragment => new URLSearchParams(fragment.split('?')[1]).get('timeline');
async function pack(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return Buffer.from(await new Response(stream).arrayBuffer()).toString('base64url');
}

describe('timeline links', () => {
  it('round-trips names in any script and omitted inputs', async () => {
    const commands = [{ action: 'enqueue', args: { job: 'hóa đơn ☕ "7" & #1', priority: 9 } }, { action: 'lease' }];
    const fragment = await encodeTimeline('work-queue', commands);
    expect(fragment).toMatch(/^#work-queue\?timeline=[\w-]+$/);
    expect(await decodeTimeline(payloadOf(fragment), 60)).toEqual([commands[0], { action: 'lease', args: {} }]);
  });
  it('declines a timeline that would not fit in a link', async () => {
    const commands = Array.from({ length: 60 }, () => ({ action: 'put', args: Object.fromEntries(
      ['a', 'b', 'c'].map(key => [key, Array.from({ length: 64 }, () => String.fromCharCode(33 + Math.random() * 90)).join('')])) }));
    expect(await encodeTimeline('lsm-tree', commands)).toBeNull();
  });
  it('rejects damaged, oversized and malformed payloads', async () => {
    const bomb = await pack('['.padEnd(3_000_000, ' '));
    expect(bomb.length).toBeLessThan(MAX_LINK_PAYLOAD);
    const invalid = ['', 'not base64!', 'abc', 'a'.repeat(MAX_LINK_PAYLOAD + 1), bomb,
      await pack('{}'), await pack('[]'), await pack('[["lease"]]'), await pack('[["lease",null]]'),
      await pack(JSON.stringify(Array(61).fill(['lease', {}])))];
    for (const payload of invalid) await expect(decodeTimeline(payload, 60)).rejects.toThrow('incomplete or damaged');
  });
});
