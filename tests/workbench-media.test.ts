import { describe, expect, it } from 'vitest';
import { InputError } from '../src/http-validation.js';
import { mediaCalculators } from '../src/workbench/media.js';

type Example = [id: string, inputs: Record<string, number>, expected: number];
const examples: Example[] = [
  // 2,001 complete stereo sample frames fit, with three payload bytes unused.
  ['media-pcm-duration', { bytes: 8007, channels: 2, sampleBytes: 2, sampleRate: 1000 }, 2.001],
  ['media-yuv420-frame', { width: 5, height: 3, sampleBytes: 2 }, 54],
  ['media-display-aspect', { width: 720, height: 576, sampleWidth: 16, sampleHeight: 15 }, 4 / 3],
  ['media-mix-attenuation', { tracks: 10, trackPeak: -12, ceiling: -2 }, 10],
  // At 60000/1001, 200 video frames span exactly 147,147 samples at 44.1 kHz.
  ['media-sample-alignment', { sampleRate: 44_100, fpsNumerator: 60_000, fpsDenominator: 1001 }, 200],
  ['media-clock-drift', { elapsed: 900, audioError: -12, videoError: 8 }, -18],
  ['media-seek-preroll', { target: 145, gop: 48 }, 1],
  ['media-gop-bitrate', { gop: 4, fps: 24, intra: 2000, inter: 500 }, 0.168],
  ['media-pts-interval', { start: 8_589_924_592, end: 80_000 }, 1],
  ['media-rendition-spacing', { lowest: 200, highest: 5400, levels: 4 }, 3],
  ['media-video-budget', { size: 4, duration: 20, overhead: 25, audio: 200 }, 1000],
  ['media-fragment-overhead', { samples: 10, payload: 300, header: 60, entry: 4 }, 25],
  // In 61 minutes, 55 minute boundaries have skipped two labels apiece.
  ['media-drop-frame-index', { hours: 1, minutes: 1, seconds: 0, frames: 2 }, 109_692],
  ['media-segment-stall', { size: 1.5, throughput: 4, firstByte: 250, buffer: 1.25 }, 2],
  ['media-live-catchup', { delay: 9, target: 5, speedup: 20 }, 20],
  ['media-dvr-range', { segments: 15, segment: 2.5, holdback: 7.5 }, 30],
  ['media-origin-traffic', { demand: 2000, edgeHit: 75, shieldHit: 60 }, 200],
  ['media-preview-sheets', { duration: 33_001, interval: 2000, columns: 2, rows: 4 }, 3],
];
const boundaries: Example[] = [
  ['media-pcm-duration', { bytes: 5, channels: 2, sampleBytes: 3, sampleRate: 48_000 }, 0],
  ['media-yuv420-frame', { width: 1, height: 1, sampleBytes: 1 }, 3],
  ['media-yuv420-frame', { width: 1280, height: 720, sampleBytes: 1 }, 1_382_400],
  ['media-display-aspect', { width: 1080, height: 1920, sampleWidth: 1, sampleHeight: 1 }, 9 / 16],
  ['media-mix-attenuation', { tracks: 1, trackPeak: -9, ceiling: -1 }, 0],
  ['media-sample-alignment', { sampleRate: 48_000, fpsNumerator: 120, fpsDenominator: 4 }, 1],
  ['media-clock-drift', { elapsed: 3600, audioError: 7, videoError: 7 }, 0],
  ['media-seek-preroll', { target: 480, gop: 48 }, 0],
  ['media-gop-bitrate', { gop: 1, fps: 25, intra: 10_000, inter: 9999 }, 2],
  ['media-pts-interval', { start: 8_589_934_591, end: 0 }, 1 / 90_000],
  ['media-pts-interval', { start: 50, end: 50 }, 0],
  ['media-rendition-spacing', { lowest: 1000, highest: 1000, levels: 10 }, 1],
  ['media-video-budget', { size: 1, duration: 10, overhead: 0, audio: 800 }, 0],
  ['media-fragment-overhead', { samples: 1, payload: 0, header: 8, entry: 0 }, 100],
  ['media-drop-frame-index', { hours: 0, minutes: 0, seconds: 59, frames: 29 }, 1799],
  ['media-drop-frame-index', { hours: 0, minutes: 1, seconds: 0, frames: 2 }, 1800],
  ['media-drop-frame-index', { hours: 0, minutes: 10, seconds: 0, frames: 0 }, 17_982],
  ['media-drop-frame-index', { hours: 23, minutes: 59, seconds: 59, frames: 29 }, 2_589_407],
  ['media-segment-stall', { size: 1, throughput: 8, firstByte: 0, buffer: 2 }, 0],
  ['media-live-catchup', { delay: 1, target: 2, speedup: 10 }, 0],
  ['media-dvr-range', { segments: 1, segment: 5, holdback: 10 }, 0],
  ['media-origin-traffic', { demand: 100, edgeHit: 100, shieldHit: 0 }, 0],
  ['media-preview-sheets', { duration: 0, interval: 1000, columns: 2, rows: 2 }, 0],
  ['media-preview-sheets', { duration: 4000, interval: 1000, columns: 2, rows: 2 }, 1],
  ['media-preview-sheets', { duration: 4001, interval: 1000, columns: 2, rows: 2 }, 2],
];

const byId = new Map(mediaCalculators.map(c => [c.id, c]));
describe('media delivery workbench', () => {
  it('provides one non-default worked example for each of the 18 models', () => {
    expect(byId.size).toBe(18);
    expect(new Set(examples.map(([id]) => id))).toEqual(new Set(byId.keys()));
    for (const [id, inputs] of examples) expect(byId.get(id)!.inputs.some(field => field.default !== inputs[field.key])).toBe(true);
  });

  it.each([...examples, ...boundaries])('%s computes %j', (id, inputs, expected) => {
    const calculator = byId.get(id)!;
    expect(Object.keys(inputs).sort()).toEqual(calculator.inputs.map(field => field.key).sort());
    expect(calculator.calculate(inputs)).toBeCloseTo(expected, 9);
  });

  it('accepts a fractional interframe mean while the keyframe size remains a byte count', () => {
    const gop = byId.get('media-gop-bitrate')!;
    expect(gop.inputs.find(field => field.key === 'inter')?.integer).toBeFalsy();
    expect(gop.inputs.find(field => field.key === 'intra')?.integer).toBe(true);
    expect(gop.calculate({ gop: 3, fps: 30, intra: 1000, inter: 500.5 })).toBeCloseTo(0.16008, 12);
  });

  it('returns zero at a decimal file budget boundary and rejects deficits beyond rounding error', () => {
    const budget = byId.get('media-video-budget')!;
    const full = { size: 2.3, duration: 100, overhead: 0, audio: 184 };
    expect(budget.calculate(full)).toBe(0);
    expect(() => budget.calculate({ ...full, audio: 184.000000001 })).toThrow(InputError);
    expect(budget.calculate({ ...full, audio: 183.999999999 })).toBeGreaterThan(0);
  });

  it('rejects absent drop-frame labels and inconsistent allocation inputs', () => {
    const index = byId.get('media-drop-frame-index')!;
    for (const frames of [0, 1]) expect(() => index.calculate({ hours: 0, minutes: 1, seconds: 0, frames })).toThrow(InputError);
    expect(() => byId.get('media-video-budget')!.calculate({ size: 1, duration: 10, overhead: 0, audio: 801 })).toThrow(InputError);
    expect(() => byId.get('media-rendition-spacing')!.calculate({ lowest: 900, highest: 800, levels: 3 })).toThrow(InputError);
  });
});
