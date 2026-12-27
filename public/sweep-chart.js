const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 280;
const MARGIN = { top: 14, right: 18, bottom: 46, left: 78 };

function draw(tag, attributes, text) {
  const item = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, value);
  if (text !== undefined) item.textContent = text;
  return item;
}
/** Round tick positions inside the range. */
export function ticks(low, high, target = 5) {
  const rough = (high - low) / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map(factor => factor * power).find(size => size >= rough) ?? 10 * power;
  const list = [];
  for (let i = Math.ceil(low / step); i * step <= high + step * 1e-9 && list.length < 20; i++) list.push(Number((i * step).toPrecision(12)));
  return list;
}

/**
 * A line of result against input. The slider under it moves the marked point with the keyboard, and
 * its text gives screen readers the same reading. Points without a finite result break the line.
 */
export function sweepChart(rows, { inputLabel, inputUnit, resultLabel, resultUnit, format, apply }) {
  const host = document.createElement('div');
  host.className = 'sweep-chart';
  const title = document.createElement('p');
  title.className = 'sweep-title';
  title.textContent = `${resultLabel} (${resultUnit})`;
  const plot = document.createElement('div');
  const slider = document.createElement('input');
  Object.assign(slider, { type: 'range', id: 'sweep-point', min: '0', max: String(rows.length - 1), step: '1', value: '0' });
  const label = document.createElement('label');
  label.htmlFor = slider.id;
  label.textContent = 'Read a point';
  const reading = document.createElement('p');
  reading.className = 'sweep-reading';
  reading.id = 'sweep-reading';
  const use = document.createElement('button');
  use.type = 'button';
  use.textContent = 'Use selected point';
  use.setAttribute('aria-describedby', reading.id);
  use.addEventListener('click', () => apply(rows[Number(slider.value)].input));
  host.append(title, plot, label, slider, reading, use);
  const finite = rows.filter(row => row.value !== null);
  if (finite.length < rows.length) {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = `× marks ${rows.length - finite.length} of ${rows.length} inputs that have no valid result.`;
    host.append(note);
  }
  const describe = row => `${format(row.input)} ${inputUnit}: ${row.value === null ? 'no valid result' : `${format(row.value)} ${resultUnit}`}`;
  let width = 0;
  let cursor;
  const [first, last] = [rows[0].input, rows.at(-1).input];
  let [low, high] = finite.length ? [Math.min(...finite.map(row => row.value)), Math.max(...finite.map(row => row.value))] : [0, 1];
  if (low === high) { const pad = Math.abs(low) / 2 || 1; low -= pad; high += pad; }
  const x = value => MARGIN.left + (value - first) / (last - first) * (width - MARGIN.left - MARGIN.right);
  const y = value => HEIGHT - MARGIN.bottom - (value - low) / (high - low) * (HEIGHT - MARGIN.top - MARGIN.bottom);
  const floor = HEIGHT - MARGIN.bottom;

  function mark() {
    const row = rows[Number(slider.value)];
    use.disabled = row.value === null;
    slider.setAttribute('aria-valuetext', describe(row));
    reading.textContent = describe(row);
    if (!cursor) return;
    cursor.replaceChildren(draw('line', { x1: x(row.input), x2: x(row.input), y1: MARGIN.top, y2: floor, class: 'sweep-crosshair' }));
    if (row.value !== null) cursor.append(draw('circle', { cx: x(row.input), cy: y(row.value), r: 5, class: 'sweep-dot' }));
  }
  function render() {
    width = Math.max(260, plot.clientWidth);
    const svg = draw('svg', { viewBox: `0 0 ${width} ${HEIGHT}`, width, height: HEIGHT, 'aria-hidden': 'true' });
    const compact = value => Math.abs(value) >= 1e4 || (value !== 0 && Math.abs(value) < 1e-3)
      ? value.toLocaleString(undefined, { notation: Math.abs(value) >= 1e4 ? 'compact' : 'scientific', maximumSignificantDigits: 4 }) : String(value);
    for (const tick of ticks(low, high)) {
      svg.append(draw('line', { x1: MARGIN.left, x2: width - MARGIN.right, y1: y(tick), y2: y(tick), class: 'sweep-grid' }),
        draw('text', { x: MARGIN.left - 8, y: y(tick) + 4, 'text-anchor': 'end' }, compact(tick)));
    }
    for (const tick of ticks(first, last, width < 480 ? 3 : 6)) svg.append(draw('text', { x: x(tick), y: floor + 18, 'text-anchor': 'middle' }, compact(tick)));
    svg.append(draw('text', { x: (MARGIN.left + width - MARGIN.right) / 2, y: HEIGHT - 6, 'text-anchor': 'middle' }, `${inputLabel} (${inputUnit})`));
    let path = '';
    let open = false;
    for (const row of rows) {
      if (row.value === null) {
        svg.append(draw('text', { x: x(row.input), y: floor - 3, 'text-anchor': 'middle', class: 'sweep-missing' }, '×'));
        open = false;
        continue;
      }
      path += `${open ? 'L' : 'M'}${x(row.input).toFixed(2)} ${y(row.value).toFixed(2)}`;
      open = true;
    }
    if (path) svg.append(draw('path', { d: path, class: 'sweep-line' }));
    cursor = draw('g', {});
    svg.append(cursor);
    svg.addEventListener('pointermove', event => {
      const at = event.clientX - svg.getBoundingClientRect().left;
      const nearest = rows.reduce((best, row, i) => Math.abs(x(row.input) - at) < Math.abs(x(rows[best].input) - at) ? i : best, 0);
      slider.value = String(nearest);
      mark();
    });
    plot.replaceChildren(svg);
    mark();
  }
  slider.addEventListener('input', mark);
  // The width is known only once the chart is on the page, and it changes with the window.
  new ResizeObserver(() => { if (plot.clientWidth && Math.max(260, plot.clientWidth) !== width) render(); }).observe(plot);
  mark();
  return host;
}
