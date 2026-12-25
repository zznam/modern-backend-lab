import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { injected, makeHostile } from './support/hostile.js';
// @ts-expect-error The browser modules are plain JavaScript.
import { html } from '../public/renderers/html.js';
// @ts-expect-error The browser modules are plain JavaScript.
import { renderComparison, rendererFor, renderResult } from '../public/renderers/index.js';

it('escapes every value, keeps nested markup and leaves out missing values', () => {
  const hostile = `<b>"'&`;
  expect(String(html`<p title="${hostile}">${[hostile, html`<i>${1}</i>`]}${null}${undefined}</p>`))
    .toBe('<p title="&lt;b&gt;&quot;&#39;&amp;">&lt;b&gt;&quot;&#39;&amp;<i>1</i></p>');
});

it('notices markup that was not escaped', () => {
  expect(injected((makeHostile({ a: 'x' }) as { a: string }).a)).toEqual(expect.arrayContaining(['IMG', 'onerror']));
});

it('chooses the standard view by shape, a lab view by name, and shows anything else', async () => {
  const standard = { summary: 's', metrics: [], steps: [], model: 'm' };
  expect(rendererFor('event-loop', standard)).toBe('lab-result');
  expect(rendererFor('event-loop', {})).toBe('event-loop');
  expect(rendererFor('../../evil', {})).toBe('any-result');
  for (const data of [{}, null, { list: [1, 2], nested: { a: 1 }, none: null }, { analysis: { cause: '<b>x</b>' } }]) {
    const { metrics, stage } = await renderResult('unknown', data, 3);
    expect(String(metrics)).toContain('3 ms');
    expect(String(stage)).not.toContain('<b>x');
  }
});

it('escapes the settings and metrics of a run comparison', () => {
  const run = makeHostile({ settings: [{ key: 'a', label: 'b', value: 'c' }], metrics: [{ label: 'd', value: 'e' }] });
  expect(injected(renderComparison(undefined, run))).toEqual([]);
  expect(injected(renderComparison(run, run))).toEqual([]);
});

it('has no style attribute in any page or script', () => {
  const root = new URL('../public/', import.meta.url);
  const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => /\.(js|html)$/.test(file));
  expect(files.length).toBeGreaterThan(20);
  for (const file of files) expect(readFileSync(new URL(file, root), 'utf8'), file).not.toMatch(/\sstyle=["'$]/);
});
