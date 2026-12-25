/**
 * Picks the renderer of a lab result and loads it on demand. Every renderer module exports
 * `render({ data, durationMs })` and returns the markup of the metric cards and of the stage.
 *
 * A new lab normally needs no renderer: the standard result shape and any other object are covered.
 */
const OWN_RENDERER = new Set(['event-loop', 'locking-benchmark', 'cache-stampede', 'consistent-hashing', 'load-stress-benchmark']);

export function rendererFor(topic, data) {
  if (data?.summary && data.metrics && data.steps && data.model) return 'lab-result';
  return OWN_RENDERER.has(topic) ? topic : 'any-result';
}

export async function renderResult(topic, data, durationMs) {
  const { render } = await import(`./${rendererFor(topic, data)}.js`);
  return render({ data, durationMs });
}

export { renderComparison } from './comparison.js';
