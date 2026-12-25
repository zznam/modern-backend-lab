// The link carries the commands after the simulator ID in the URL fragment, which browsers never send.
export const MAX_LINK_PAYLOAD = 6000;
const MAX_TIMELINE_BYTES = 128 * 1024;

async function transform(bytes, stream, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    // A short payload can expand to gigabytes, so stop reading instead of checking afterwards.
    if (size > limit) { await reader.cancel(); throw new Error('Too large'); }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** Returns the fragment for a timeline, or null when it is too long to share as a link. */
export async function encodeTimeline(simulator, commands) {
  const json = new TextEncoder().encode(JSON.stringify(commands.map(({ action, args }) => [action, args ?? {}])));
  const packed = await transform(json, new CompressionStream('deflate-raw'), MAX_TIMELINE_BYTES);
  const payload = btoa(String.fromCharCode(...packed)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return payload.length > MAX_LINK_PAYLOAD ? null : `#${simulator}?timeline=${payload}`;
}

/** Reads the commands from a payload. The server still validates every command. */
export async function decodeTimeline(payload, maxSteps) {
  try {
    if (!payload || payload.length > MAX_LINK_PAYLOAD || !/^[\w-]+$/.test(payload)) throw new Error('Not a payload');
    const packed = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
    const bytes = await transform(packed, new DecompressionStream('deflate-raw'), MAX_TIMELINE_BYTES);
    const steps = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps || !steps.every(step => Array.isArray(step)
      && step.length === 2 && typeof step[0] === 'string' && step[1] && typeof step[1] === 'object')) throw new Error('Not a timeline');
    return steps.map(([action, args]) => ({ action, args }));
  } catch {
    throw new Error('This timeline link is incomplete or damaged. Ask for a new link or an exported file.');
  }
}
