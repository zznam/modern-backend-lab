import { AxeBuilder } from '@axe-core/playwright';
import { findLowContrast } from './contrast.js';
import { expect } from './fixtures.js';

/**
 * Accepted findings, by rule. Each needs the elements it covers and the reason it stays.
 * Everything else that axe rates serious or critical fails the test.
 */
export const EXCEPTIONS = [];

export const MOBILE = { width: 390, height: 844 };

/** Fails for each serious or critical finding in what the page shows now, or in one part of it. */
export async function expectAccessible(page, state, within = 'html') {
  // A half-finished transition has colors that nobody reads.
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished)));
  const { violations } = await new AxeBuilder({ page }).include(within).analyze();
  const findings = violations
    .filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .flatMap(({ id, help, nodes }) => nodes.map(({ target, any, html }) => {
      const element = target.flat().join(' ');
      const { fgColor, bgColor, contrastRatio } = any[0]?.data ?? {};
      return { id, element, text: `${id}: ${help}\n  ${element}\n  ${html.slice(0, 160)}${contrastRatio ? `\n  ${contrastRatio}:1, ${fgColor} on ${bgColor}` : ''}` };
    }))
    .filter(({ id, element }) => !EXCEPTIONS.some(exception => exception.rule === id && exception.element.test(element)));
  // Axe accepts a placeholder as a name, but that disappears as soon as someone types.
  const unlabeled = await page.locator('input:not([type="hidden"]), select, textarea').evaluateAll(controls => controls
    .filter(control => control.checkVisibility() && !control.labels?.length && !control.getAttribute('aria-label')?.trim() && !document.getElementById(control.getAttribute('aria-labelledby') ?? ''))
    .map(control => `missing label: ${control.outerHTML.slice(0, 160)}`));
  expect.soft([...findings.map(finding => finding.text), ...unlabeled, ...await page.evaluate(findLowContrast)], `Accessibility of ${state}`).toEqual([]);
}
