/**
 * Picks the renderer of a lab result and loads it on demand. Every renderer module exports
 * `render({ data, durationMs })` and returns the markup of the metric cards and of the stage.
 *
 * A new lab normally needs no renderer: the standard result shape and any other object are covered.
 */
const RENDERERS = {
  // Written out in full, so the build can see each import and rewrite it.
  'event-loop': () => import('./event-loop.js'),
  'locking-benchmark': () => import('./locking-benchmark.js'),
  'cache-stampede': () => import('./cache-stampede.js'),
  'consistent-hashing': () => import('./consistent-hashing.js'),
  'load-stress-benchmark': () => import('./load-stress-benchmark.js'),
  'lab-result': () => import('./lab-result.js'),
  'any-result': () => import('./any-result.js'),
};

export function rendererFor(topic, data) {
  if (data?.summary && data.metrics && data.steps && data.model) return 'lab-result';
  return Object.hasOwn(RENDERERS, topic) ? topic : 'any-result';
}

export async function renderResult(topic, data, durationMs) {
  const { render } = await RENDERERS[rendererFor(topic, data)]();
  return render({ data, durationMs });
}

export { renderComparison } from './comparison.js';
