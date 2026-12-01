import { InputError } from '../http-validation.js';
import { count, field, section } from './definitions.js';
import type { Calculator } from './types.js';

const representation = section('Media representation');
const encoding = section('Encoding & packaging');
const playback = section('Playback & distribution');
const width = count('width', 'Luma or coded width', 'pixels', 1920, 1, 65_536);
const height = count('height', 'Luma or coded height', 'pixels', 1080, 1, 65_536);
const sampleRate = count('sampleRate', 'Audio sample rate', 'Hz', 48_000, 1, 768_000);
const gop = count('gop', 'Keyframe interval', 'frames', 60, 1, 100_000);

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

export const mediaCalculators: Calculator[] = [
  representation('media-pcm-duration', 'PCM capture capacity', 'Find the recording duration that fits in a fixed PCM payload buffer.',
    [count('bytes', 'Payload space', 'bytes', 57_600_000, 0, 2 ** 44), sampleRate,
      count('channels', 'Recorded channels', 'channels', 2, 1, 256), count('sampleBytes', 'Storage per channel sample', 'bytes', 2, 1, 8)],
    'Recordable duration', 's', ({ bytes, channels, sampleBytes, sampleRate }) => Math.floor(bytes / (channels * sampleBytes)) / sampleRate,
    'Stores complete multi-channel sample frames. Enter the stored width, such as three bytes for packed 24-bit audio. Headers are excluded.'),

  representation('media-yuv420-frame', 'Planar 4:2:0 frame size', 'Budget a decoded picture with full-resolution luma and two half-resolution chroma planes.',
    [width, height, count('sampleBytes', 'Storage per plane sample', 'bytes', 1, 1, 2)],
    'Unpadded picture', 'bytes', ({ width, height, sampleBytes }) => (width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)) * sampleBytes,
    'Chroma rounds up on each odd dimension. Samples occupy whole bytes, without row alignment, tiling or interplane padding.'),

  representation('media-display-aspect', 'Anamorphic display aspect', 'Recover the intended display width-to-height ratio from coded dimensions and nonsquare pixels.',
    [width, height, count('sampleWidth', 'Sample aspect numerator', 'parts', 1, 1, 65_535), count('sampleHeight', 'Sample aspect denominator', 'parts', 1, 1, 65_535)],
    'Display width per unit height', 'ratio', ({ width, height, sampleWidth, sampleHeight }) => width * sampleWidth / (height * sampleHeight),
    'Displays the full coded raster with the supplied sample aspect ratio. Cropping and rotation would change the displayed rectangle.'),

  representation('media-mix-attenuation', 'Coherent mix headroom', 'Estimate the attenuation needed to sum equal-level tracks under a peak ceiling.',
    [count('tracks', 'Tracks mixed together', 'tracks', 4, 1, 4096), field('trackPeak', 'Peak per track', 'dBFS', -6, -180, 0),
      field('ceiling', 'Output peak ceiling', 'dBFS', -1, -60, 0)],
    'Minimum attenuation', 'dB', ({ tracks, trackPeak, ceiling }) => Math.max(0, trackPeak + 20 * Math.log10(tracks) - ceiling),
    'All sample peaks coincide with the same polarity and add linearly. This is a worst-case sample peak, before limiting and reconstruction.'),

  representation('media-sample-alignment', 'Audio and video boundary alignment', 'Find the first video frame boundary that falls exactly on an audio sample boundary after a shared start.',
    [sampleRate, count('fpsNumerator', 'Frame rate numerator', 'parts', 30_000, 1, 1_000_000),
      count('fpsDenominator', 'Frame rate denominator', 'parts', 1001, 1, 100_000)],
    'Frames per exact alignment', 'frames', ({ sampleRate, fpsNumerator, fpsDenominator }) => fpsNumerator / gcd(fpsNumerator, sampleRate * fpsDenominator),
    'Uses integer sample clocks and a constant rational video frame rate. The alignment recurs at each multiple of this frame count.'),

  representation('media-clock-drift', 'Audio and video clock drift', 'Predict sync offset when two capture clocks run at different constant errors.',
    [field('elapsed', 'Elapsed reference time', 's', 3600, 0, 31_536_000), field('audioError', 'Audio clock error', 'ppm', 25, -10_000, 10_000),
      field('videoError', 'Video clock error', 'ppm', -10, -10_000, 10_000)],
    'Audio timeline lead', 'ms', ({ elapsed, audioError, videoError }) => elapsed * (audioError - videoError) / 1000,
    'Both timelines start together and timestamp nominal-rate samples. Positive output means the audio timeline advances farther. No clock correction occurs.'),

  encoding('media-seek-preroll', 'Keyframe seek preroll', 'Count earlier pictures to decode after seeking to the closest preceding keyframe.',
    [count('target', 'Target frame index', 'frames', 197, 0, 2 ** 40), gop],
    'Frames before target', 'frames', ({ target, gop }) => target % gop,
    'Frame zero starts a closed GOP with a fixed interval. Decode order matches presentation order. The target picture itself is excluded.'),

  encoding('media-gop-bitrate', 'Encoded GOP bitrate', 'Estimate average video payload rate from keyframe size, interframe size and GOP cadence.',
    [gop, field('fps', 'Frame rate', 'frames/s', 30, 0.001, 1000), count('intra', 'Keyframe size', 'bytes', 160_000, 1, 100_000_000),
      field('inter', 'Mean interframe size', 'bytes', 12_000, 0, 100_000_000)],
    'Video payload rate', 'Mbit/s', ({ gop, fps, intra, inter }) => (intra + (gop - 1) * inter) * fps * 8 / (gop * 1e6),
    'Each GOP contains one keyframe. Its remaining pictures have the supplied mean encoded size. Excludes audio, muxing and transport.'),

  encoding('media-pts-interval', 'Wrapped MPEG presentation timestamps', 'Recover the forward presentation interval between two 33-bit PTS readings.',
    [count('start', 'Starting PTS', 'ticks', 2 ** 33 - 45_000, 0, 2 ** 33 - 1), count('end', 'Ending PTS', 'ticks', 45_000, 0, 2 ** 33 - 1)],
    'Elapsed presentation time', 's', ({ start, end }) => (end >= start ? end - start : 2 ** 33 - start + end) / 90_000,
    'Both readings share one continuous 90 kHz timeline in presentation order. The interval is shorter than a full timestamp cycle. Equal readings mean zero elapsed time.'),

  encoding('media-rendition-spacing', 'Geometric bitrate ladder', 'Find the uniform bitrate multiplier between adjacent adaptive-streaming renditions.',
    [field('lowest', 'Lowest bitrate', 'kbit/s', 400, 0.001, 1_000_000), field('highest', 'Highest bitrate', 'kbit/s', 6400, 0.001, 1_000_000),
      count('levels', 'Renditions including both endpoints', 'levels', 5, 2, 100)],
    'Adjacent bitrate multiplier', '×', ({ lowest, highest, levels }) => {
      if (highest < lowest) throw new InputError('The highest bitrate must be at least the lowest bitrate.');
      return (highest / lowest) ** (1 / (levels - 1));
    }, 'Rendition targets form a geometric progression. Per-title quality measurements and bitrate rounding are outside this model.'),

  encoding('media-video-budget', 'Video bitrate for a file budget', 'Allocate the remaining payload bitrate to video after reserving container space and a constant audio track.',
    [field('size', 'Maximum file size', 'MB', 200, 0.001, 10_000_000), field('duration', 'Program duration', 's', 600, 0.001, 31_536_000),
      field('overhead', 'File budget reserved for container', '%', 2, 0, 100), field('audio', 'Total audio bitrate', 'kbit/s', 128, 0, 1_000_000)],
    'Available mean video bitrate', 'kbit/s', ({ size, duration, overhead, audio }) => {
      const payloadRate = size * (100 - overhead) * 80 / duration;
      const remaining = payloadRate - audio;
      const roundingTolerance = 4 * Number.EPSILON * Math.max(payloadRate, audio);
      if (Math.abs(remaining) <= roundingTolerance) return 0;
      if (remaining < 0) throw new InputError('The audio and container allocations exceed the file budget.');
      return remaining;
    }, 'MB and kbit/s are decimal. The reserve is a percentage of total file size. All tracks span the program duration.'),

  encoding('media-fragment-overhead', 'Fragment container overhead', 'Estimate the fraction of a packaged fragment occupied by its boxes and sample metadata.',
    [count('samples', 'Media samples per fragment', 'samples', 60, 1, 1_000_000), count('payload', 'Total encoded payload', 'bytes', 250_000, 0, 2 ** 40),
      count('header', 'Fixed fragment headers', 'bytes', 112, 1, 1_048_576), count('entry', 'Metadata per sample', 'bytes', 12, 0, 65_535)],
    'Container share', '%', ({ samples, payload, header, entry }) => {
      const metadata = header + samples * entry;
      return 100 * metadata / (payload + metadata);
    }, 'Use sizes from the selected fragment layout. Fixed bytes include box headers and each sample contributes an equal-width metadata entry.'),

  encoding('media-drop-frame-index', 'Drop-frame timecode index', 'Convert a 29.97 fps drop-frame timecode into a zero-based frame index.',
    [count('hours', 'Hours', 'h', 0, 0, 23), count('minutes', 'Minutes', 'min', 10, 0, 59), count('seconds', 'Seconds', 's', 0, 0, 59),
      count('frames', 'Frame label', 'frames', 0, 0, 29)],
    'Frame index since midnight', 'frames', ({ hours, minutes, seconds, frames }) => {
      if (minutes % 10 !== 0 && seconds === 0 && frames < 2) throw new InputError('Frame labels 00 and 01 are skipped at this minute boundary.');
      const totalMinutes = hours * 60 + minutes;
      const nominal = (totalMinutes * 60 + seconds) * 30 + frames;
      return nominal - 2 * (totalMinutes - Math.floor(totalMinutes / 10));
    }, 'At 30000/1001 fps the first two nominal frame labels are skipped every minute except multiples of ten. Actual video frames remain contiguous.'),

  playback('media-segment-stall', 'Playback stall on segment fetch', 'Estimate playback interruption while waiting for the next complete media segment.',
    [field('size', 'Segment payload', 'MB', 2, 0.001, 10_000), field('throughput', 'Payload goodput', 'Mbit/s', 6, 0.001, 100_000),
      field('firstByte', 'Delay before payload transfer', 'ms', 100, 0, 60_000), field('buffer', 'Playable buffer at request time', 's', 3, 0, 86_400)],
    'Stall duration', 's', ({ size, throughput, firstByte, buffer }) => Math.max(0, firstByte / 1000 + 8 * size / throughput - buffer),
    'The player consumes one second of buffer per second. The full segment must arrive before it can play. Payload goodput is constant after the first byte.'),

  playback('media-live-catchup', 'Live-edge catch-up time', 'Find how long a player must run faster than real time to reach a target live delay.',
    [field('delay', 'Current live delay', 's', 12, 0, 86_400), field('target', 'Target live delay', 's', 4, 0, 86_400),
      field('speedup', 'Playback speed above real time', '%', 5, 0.01, 300)],
    'Time at accelerated playback', 's', ({ delay, target, speedup }) => Math.max(0, delay - target) * 100 / speedup,
    'The live edge advances at normal speed and the player sustains the acceleration without stalls. A player already inside the target delay needs no catch-up.'),

  playback('media-dvr-range', 'Live DVR seek range', 'Find the playable seek span retained behind the latest permitted playback position.',
    [count('segments', 'Retained complete segments', 'segments', 120, 0, 1_000_000), field('segment', 'Duration of each segment', 's', 4, 0.001, 3600),
      field('holdback', 'Distance from live edge to latest safe position', 's', 12, 0, 86_400)],
    'Seekable span', 's', ({ segments, segment, holdback }) => Math.max(0, segments * segment - holdback),
    'Equal-duration contiguous segments end at the live edge. Holdback removes the newest interval. The timeline has no discontinuities or partial segments.'),

  playback('media-origin-traffic', 'Shielded CDN origin traffic', 'Translate total viewer payload demand into origin bandwidth using two levels of measured byte hits.',
    [field('demand', 'Viewer payload demand', 'Mbit/s', 20_000, 0, 1_000_000_000), field('edgeHit', 'Edge byte hit ratio', '%', 90, 0, 100),
      field('shieldHit', 'Shield byte hit ratio on edge misses', '%', 80, 0, 100)],
    'Origin payload bandwidth', 'Mbit/s', ({ demand, edgeHit, shieldHit }) => demand * (100 - edgeHit) * (100 - shieldHit) / 10_000,
    'Edge misses pass through one shield. Both hit ratios are byte-weighted over their own incoming traffic. Excludes cache-fill amplification and background refreshes.'),

  playback('media-preview-sheets', 'Scrubbing preview sprite sheets', 'Count image sheets needed for periodic thumbnail previews across a playback timeline.',
    [count('duration', 'Asset length', 'ms', 3_600_000, 0, 31_536_000_000), count('interval', 'Preview interval', 'ms', 10_000, 1, 86_400_000),
      count('columns', 'Columns per sheet', 'tiles', 5, 1, 1000), count('rows', 'Rows per sheet', 'tiles', 5, 1, 1000)],
    'Required sheets', 'sheets', ({ duration, interval, columns, rows }) => Math.ceil(Math.ceil(duration / interval) / (columns * rows)),
    'Take a thumbnail at time zero and every interval strictly before the end. Fill each sheet before opening the next. An empty asset has no previews.'),
];
