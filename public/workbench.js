import { sweepChart } from './sweep-chart.js';
import { chainFragment, chainView, inputsFor } from './workbench-chain.js';
import { scenarioOverrides, scenarioUrl } from './workbench-scenario.js';

/** @template {string} Id
 * @param {Id} id
 * @returns {WorkbenchElement<Id>} */
const get = id => /** @type {WorkbenchElement<Id>} */ (document.getElementById(id));
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};

/** @typedef {Omit<import('../src/workbench/types.js').Calculator, 'calculate'> & { domain: string }} CatalogEntry */
/** @type {CatalogEntry[]} */
let catalog = [];
let chain;
/** @type {CatalogEntry | undefined} */
let selected;
let lastResult;
let baseline;
let request;

function renderDirectory() {
  const query = get('search').value.trim().toLowerCase();
  const domain = get('domain').value;
  const matches = catalog.filter(tool => {
    const terms = [tool.name, tool.group, tool.domain, tool.description, tool.output.unit,
      ...tool.inputs.flatMap(input => [input.label, input.unit])];
    return (!domain || tool.domain === domain) && terms.join(' ').toLowerCase().includes(query);
  });
  const groups = new Map();
  for (const tool of matches) {
    if (!groups.has(tool.group)) groups.set(tool.group, []);
    groups.get(tool.group).push(tool);
  }
  get('groups').replaceChildren();
  for (const [group, tools] of groups) {
    const section = document.createElement('section');
    section.className = 'group';
    section.append(element('h2', group));
    const cards = element('div', '', 'cards');
    for (const tool of tools) {
      const link = element('a', '', 'card');
      link.href = '#' + tool.id;
      link.append(element('h3', tool.name), element('p', tool.description));
      cards.append(link);
    }
    section.append(cards);
    get('groups').append(section);
  }
  get('count').textContent = matches.length
    ? `${matches.length} ${matches.length === 1 ? 'calculator' : 'calculators'}`
    : 'No calculators match these filters.';
  get('clear').hidden = matches.length > 0;
}

function format(value) {
  const magnitude = Math.abs(value);
  if (magnitude > 0 && (magnitude < 0.00001 || magnitude >= 1e15)) return value.toExponential(5);
  return value.toLocaleString(undefined, { maximumSignificantDigits: 12 });
}

function showComparison() {
  get('comparison').hidden = !baseline;
  get('unpin').hidden = !baseline;
  if (!baseline) return;
  get('baseline-info').textContent = `Baseline · ${format(baseline.value)} ${baseline.unit}`;
  const delta = lastResult && lastResult.value - baseline.value;
  const differenceUnit = baseline.unit === '%'
    ? (Math.abs(delta) === 1 ? 'percentage point' : 'percentage points') : baseline.unit;
  get('delta').textContent = lastResult
    ? `Change · ${delta > 0 ? '+' : ''}${format(delta)} ${differenceUnit}` : '';
}

let comparisonRequest;
function clearComparison() {
  comparisonRequest?.abort();
  get('compare-results').replaceChildren();
  get('compare-status').textContent = '';
}
function selectField() {
  clearComparison();
  const field = selected.inputs.find(input => input.key === get('vary').value);
  get('samples').value = '';
  get('samples').placeholder = String(lastResult.inputs[field.key]);
  // Start with a range around the current value, inside the limits of the input.
  const current = lastResult.inputs[field.key];
  const span = Math.abs(current) || 1;
  const whole = value => field.integer ? Math.round(value) : value;
  let from = Math.max(field.min, whole(current - span / 2));
  const to = Math.min(field.max, Math.max(whole(current + span), from + 1));
  if (from >= to) from = field.min;
  get('sweep-from').value = String(from);
  get('sweep-to').value = String(to);
  get('sample-range').textContent = `Current ${field.label}: ${lastResult.inputs[field.key]} ${field.unit}. Enter ${field.integer ? 'whole numbers' : 'numbers'} from ${field.min} to ${field.max}.`;
}

function comparisonTable(field, result) {
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  const deltaUnit = result.unit === '%' ? 'percentage points' : result.unit;
  for (const label of [field.label, result.label, 'Change', 'Apply']) head.append(element('th', label));
  const body = table.createTBody();
  for (const { input, value, delta } of result.rows) {
    const row = body.insertRow();
    row.append(element('th', input + ' ' + field.unit), element('td', value === null ? 'No valid result' : format(value) + ' ' + result.unit),
      element('td', value === null ? '' : (delta > 0 ? '+' : '') + format(delta) + ' ' + deltaUnit));
    const use = element('button', 'Use');
    use.setAttribute('aria-label', 'Use ' + input + ' ' + field.unit);
    use.addEventListener('click', () => {
      const control = get(`field-${field.key}`);
      control.value = String(input);
      control.focus();
      calculate();
    });
    row.insertCell().append(use);
  }
  return table;
}
function renderComparison(field, result) {
  get('compare-results').replaceChildren(comparisonTable(field, result));
  get('compare-status').textContent = `${result.rows.length} results compared with ${format(result.reference)} ${result.unit}.`;
}

function renderSweep(field, result) {
  const details = document.createElement('details');
  details.append(element('summary', 'Show these points as a table'), comparisonTable(field, result));
  get('compare-results').replaceChildren(sweepChart(result.rows, {
    inputLabel: field.label, inputUnit: field.unit, resultLabel: result.label, resultUnit: result.unit, format,
  }), details);
  get('compare-status').textContent = `Plotted ${result.rows.length} points.`;
}
get('vary').addEventListener('change', selectField);
get('samples').addEventListener('input', clearComparison);
get('sweep').addEventListener('submit', event => {
  event.preventDefault();
  if (!lastResult) return;
  clearComparison();
  const [from, to, points] = ['from', 'to', 'points'].map(name => get(`sweep-${name}`).valueAsNumber);
  compare({ range: { from, to, points } }, renderSweep);
});
get('variants').addEventListener('submit', event => {
  event.preventDefault();
  if (!lastResult) return;
  clearComparison();
  const samples = get('samples').value.split(',').map(value => value.trim());
  if (samples.length < 2 || samples.length > 12 || samples.some(value =>
    !/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)))) {
    get('compare-status').textContent = 'Enter 2 to 12 numbers separated by commas.';
    return;
  }
  compare({ values: samples.map(Number) }, renderComparison);
});
async function compare(choice, render) {
  const field = selected.inputs.find(input => input.key === get('vary').value);
  const controller = new AbortController();
  comparisonRequest = controller;
  get('compare-status').textContent = 'Comparing…';
  try {
    const response = await fetch('/api/workbench/' + selected.id + '/compare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      body: JSON.stringify({ field: field.key, inputs: lastResult.inputs, ...choice }),
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(result.error || 'Could not compare these values.');
    render(field, result);
  } catch (error) {
    if (!controller.signal.aborted) get('compare-status').textContent = error.name === 'TimeoutError'
      ? 'Comparison timed out. Try again.' : error.message;
  }
}

function clearResult(message) {
  clearComparison();
  get('compare').hidden = true;
  request?.abort();
  lastResult = undefined;
  get('result').textContent = message;
  get('pin').disabled = true;
  get('share').hidden = true;
  get('feed').hidden = true;
  get('scenario-url').value = '';
  get('copy-status').textContent = '';
  showComparison();
}

async function calculate() {
  clearResult('Calculating…');
  const controller = new AbortController();
  request = controller;
  const values = Object.fromEntries(selected.inputs.map(({ key }) => [key, get(`field-${key}`).valueAsNumber]));
  try {
    const response = await fetch('/api/workbench/' + selected.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: controller.signal, body: JSON.stringify(values),
    });
    const body = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(body.error || 'Calculation failed. Try again.');
    lastResult = body;
    get('compare').hidden = false;
    selectField();
    get('result').replaceChildren(element('strong', format(body.value), 'value'), element('span', body.unit, 'unit'));
    get('pin').disabled = false;
    get('scenario-url').value = scenarioUrl(location, selected.id, body.inputs);
    get('share').hidden = false;
    const targets = inputsFor(catalog, body.unit);
    get('feed').hidden = !targets.length;
    get('feed-target').replaceChildren(...targets.map(([tool, input]) => new Option(`${tool.name}: ${input.label}`, `${tool.id} ${input.key}`)));
    showComparison();
  } catch (error) {
    if (!controller.signal.aborted) get('result').textContent = error.message || 'Calculation failed. Try again.';
  }
}

function renderWorksheet(tool, query) {
  get('tool-name').textContent = tool.name;
  get('description').textContent = tool.description;
  get('topic').textContent = tool.domain + ' / ' + tool.group;
  get('assumption').textContent = tool.assumption;
  get('output-label').textContent = tool.output.label;
  let overrides = new Map();
  let scenarioError;
  try { overrides = scenarioOverrides(tool.inputs, query); }
  catch (error) { scenarioError = error.message; }
  const fields = tool.inputs.map(input => {
    const wrapper = element('div', '', 'field');
    const control = document.createElement('input');
    control.id = 'field-' + input.key;
    control.type = 'number';
    control.required = true;
    control.min = input.min;
    control.max = input.max;
    control.step = input.integer ? '1' : 'any';
    control.defaultValue = input.default;
    if (overrides.has(input.key)) control.value = overrides.get(input.key);
    const label = element('label', input.unit ? `${input.label} (${input.unit})` : input.label);
    label.htmlFor = control.id;
    wrapper.append(label, control);
    return wrapper;
  });
  get('fields').replaceChildren(...fields);
  get('share').open = false;
  get('compare').open = false;
  get('vary').replaceChildren(...tool.inputs.map(field => new Option(field.label, field.key)));
  if (scenarioError) clearResult(scenarioError + ' Reset inputs to run the example.');
  else calculate();
}

function navigate(focusHeading) {
  clearComparison();
  request?.abort();
  baseline = undefined;
  lastResult = undefined;
  const fragment = location.hash.slice(1);
  const separator = fragment.indexOf('?');
  const id = separator < 0 ? fragment : fragment.slice(0, separator);
  const chained = id === 'chain';
  chain.close();
  selected = catalog.find(tool => tool.id === id);
  document.title = (selected || chained ? (selected?.name ?? 'Calculator chain') + ' · Engineering workbench' : 'Engineering workbench') + ' · Backend Lab';
  get('worksheet').hidden = !selected;
  get('directory').hidden = !!selected || chained;
  get('chain').hidden = !chained;
  if (selected) {
    renderWorksheet(selected, separator < 0 ? '' : fragment.slice(separator + 1));
  } else if (chained) {
    chain.open(separator < 0 ? '' : fragment.slice(separator + 1));
  } else {
    renderDirectory();
    if (id) get('count').textContent = 'Calculator not found. Choose a calculator below.';
  }
  if (focusHeading) get(selected ? 'tool-name' : chained ? 'chain-title' : 'directory-title').focus();
}

document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  get('main').focus();
});
get('parameters').addEventListener('submit', event => {
  event.preventDefault();
  calculate();
});
get('parameters').addEventListener('input', () => clearResult('Inputs changed. Calculate to update the result.'));
get('reset-inputs').addEventListener('click', () => {
  if (location.hash.includes('?')) history.replaceState(null, '', '#' + selected.id);
  get('parameters').reset();
  calculate();
});
get('pin').addEventListener('click', () => { baseline = lastResult; showComparison(); });
get('unpin').addEventListener('click', () => { baseline = undefined; showComparison(); });
get('copy-link').addEventListener('click', async () => {
  const field = get('scenario-url');
  const link = field.value;
  try {
    await navigator.clipboard.writeText(link);
    if (field.value === link) get('copy-status').textContent = 'Link copied.';
  } catch {
    if (field.value !== link) return;
    field.focus();
    field.select();
    get('copy-status').textContent = 'Link selected. Use your device’s copy command.';
  }
});
get('feed').addEventListener('submit', event => {
  event.preventDefault();
  if (!lastResult) return;
  const [id, key] = get('feed-target').value.split(' ');
  location.hash = chainFragment([{ id: selected.id, inputs: lastResult.inputs, from: {} }, { id, inputs: {}, from: { [key]: 0 } }]);
});
get('search').addEventListener('input', renderDirectory);
get('domain').addEventListener('change', renderDirectory);
get('clear').addEventListener('click', () => {
  get('search').value = '';
  get('domain').value = '';
  renderDirectory();
  get('search').focus();
});

async function load() {
  get('loading').textContent = 'Loading calculators…';
  try {
    const response = await fetch('/api/workbench');
    if (!response.ok) throw new Error();
    ({ calculators: catalog } = await response.json());
    for (const domain of new Set(catalog.map(tool => tool.domain))) {
      get('domain').add(new Option(domain, domain));
    }
    chain = chainView(catalog, format);
    get('loading').hidden = true;
    navigate(false);
    window.addEventListener('hashchange', () => navigate(true));
  } catch {
    const retry = element('button', 'Retry');
    retry.addEventListener('click', load, { once: true });
    get('loading').replaceChildren('Could not load the calculator directory. ', retry);
  }
}
load();
