/**
 * Finds visible text with too little contrast. Runs in the page.
 *
 * Axe leaves out text on gradients and text scrolled out of view. This looks at all of it, and
 * measures a gradient at each of its colors, taking the worst. It does not see what a positioned
 * element puts behind text of another branch of the document; axe covers most of those.
 */
export function findLowContrast() {
  const parse = value => {
    const numbers = (value.match(/-?[\d.]+(?:e-?\d+)?%?/g) ?? []).map(number => number.endsWith('%') ? parseFloat(number) / 100 : parseFloat(number));
    if (/^rgba?\(/.test(value)) return [numbers[0], numbers[1], numbers[2], numbers[3] ?? 1];
    if (/^color\(srgb /.test(value)) return [numbers[0] * 255, numbers[1] * 255, numbers[2] * 255, numbers[3] ?? 1];
    throw new Error(`Cannot read the color ${value}`);
  };
  const over = (top, below) => [0, 1, 2].map(index => top[index] * top[3] + below[index] * (1 - top[3])).concat(1);
  const luminance = color => {
    const [r, g, b] = color.map(channel => channel / 255).map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (light + 0.05) / (dark + 0.05); };

  /** Every color that can be behind the element's text. */
  const backgrounds = element => {
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const image = style.backgroundImage.includes('gradient(') ? style.backgroundImage.match(/(?:rgba?|color)\([^()]*\)/g).map(parse) : null;
      // A clipped or sized gradient may cover only part of the element.
      if (image) layers.push(style.backgroundRepeat === 'no-repeat' && style.backgroundSize !== 'auto' ? [...image, [0, 0, 0, 0]] : image);
      const color = parse(style.backgroundColor);
      if (color[3] > 0) layers.push([color]);
      if (color[3] === 1) break;
    }
    const schemes = getComputedStyle(document.documentElement).colorScheme.split(' ');
    // With both schemes the system decides. With one, the page did.
    const dark = schemes.includes('dark') && (!schemes.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
    const canvas = dark ? [18, 18, 18, 1] : [255, 255, 255, 1];
    return layers.reverse().reduce((colors, layer) => colors.flatMap(below => layer.map(top => over(top, below))), [canvas]);
  };

  const findings = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    // Symbols on their own are decoration here. Names and text carry the meaning.
    if (!/[\p{L}\p{N}]/u.test(walker.currentNode.data)) continue;
    const element = walker.currentNode.parentElement;
    const box = element.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1 || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
    if (element.closest('script, style, svg, :disabled, [aria-disabled="true"], [aria-hidden="true"]')) continue;
    const style = getComputedStyle(element);
    let opacity = 1;
    for (let node = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
    const color = parse(style.color);
    const size = parseFloat(style.fontSize);
    const needed = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    const worst = Math.min(...backgrounds(element).map(background => contrast(over([color[0], color[1], color[2], color[3] * opacity], background), background)));
    if (worst < needed - 0.005) {
      const name = element.tagName.toLowerCase() + (element.id && `#${element.id}`) + [...element.classList].map(value => `.${value}`).join('');
      findings.add(`low contrast ${worst.toFixed(2)}:1, needs ${needed}: ${name} in ${element.parentElement?.className || element.parentElement?.tagName} "${walker.currentNode.data.trim().slice(0, 30)}" ${style.color}`);
    }
  }
  return [...findings];
}
