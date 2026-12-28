import { chainFragment, chainView, inputsFor } from './workbench-chain.js';
import { readScenario, scenarioUrl } from './workbench-scenario.js';
import { comparisonView } from './workbench-comparison.js';
import { get, element, format, copyLink } from './workbench-ui.js';

/** @type {CatalogEntry[]} */
let catalog = [];
let chain;
/** @type {CatalogEntry | undefined} */
let selected;
let lastResult;
let baseline;
let request;
const comparisons = comparisonView((key, input) => {
  const control = get(`field-${key}`);
  control.value = String(input);
  control.focus();
  calculate();
}, updateShare);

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

function updateShare() {
  get('copy-status').textContent = '';
  get('share').hidden = !lastResult;
  if (!lastResult) {
    get('scenario-url').value = '';
    return;
  }
  const comparison = comparisons.selection;
  get('scenario-url').value = scenarioUrl(location, selected.id, lastResult.inputs, { baseline: baseline?.inputs, comparison });
  const included = ['the worksheet inputs'];
  if (baseline) included.push('the pinned baseline');
  if (comparison) included.push(comparison.range ? 'the plotted range' : 'the comparison values');
  get('share-description').textContent = `This link includes ${new Intl.ListFormat('en').format(included)}. Opening it recalculates the results.`;
}

function showBaseline() {
  get('comparison').hidden = !baseline;
  get('unpin').hidden = !baseline;
  if (!baseline) return;
  get('baseline-info').textContent = `Baseline · ${format(baseline.value)} ${baseline.unit}`;
  const delta = lastResult && lastResult.value - baseline.value;
  const differenceUnit = baseline.unit === '%'
    ? (Math.abs(delta) === 1 ? 'percentage point' : 'percentage points') : baseline.unit;
  get('delta').textContent = lastResult
    ? `Change · ${delta > 0 ? '+' : ''}${format(delta)} ${differenceUnit}` : '';
  const changed = lastResult ? selected.inputs.filter(({ key }) => baseline.inputs[key] !== lastResult.inputs[key]) : [];
  get('baseline-changes').replaceChildren(...changed.map(({ key, label, unit }) =>
    element('li', `${label} changed from ${format(baseline.inputs[key])} to ${format(lastResult.inputs[key])} ${unit}`)));
  get('restore-baseline').hidden = !!lastResult && !changed.length;
}

function clearResult(message) {
  request?.abort();
  lastResult = undefined;
  comparisons.close();
  get('result').textContent = message;
  get('pin').disabled = true;
  get('feed').hidden = true;
  showBaseline();
}

async function evaluateInputs(id, inputs, signal) {
  const response = await fetch('/api/workbench/' + id, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal, body: JSON.stringify(inputs),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Calculation failed. Try again.');
  return body;
}

/** @param {ReturnType<typeof readScenario>} [saved] */
async function calculate(saved) {
  clearResult('Calculating…');
  const controller = new AbortController();
  request = controller;
  const values = Object.fromEntries(selected.inputs.map(({ key }) => [key, get(`field-${key}`).valueAsNumber]));
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const [body, restored] = await Promise.all([
      evaluateInputs(selected.id, values, signal),
      saved?.baseline && evaluateInputs(selected.id, saved.baseline, signal),
    ]);
    if (controller.signal.aborted) return;
    if (restored) baseline = restored;
    lastResult = body;
    comparisons.open(selected, body, saved?.comparison);
    get('result').replaceChildren(element('strong', format(body.value), 'value'), element('span', body.unit, 'unit'));
    get('pin').disabled = false;
    const targets = inputsFor(catalog, body.unit);
    get('feed').hidden = !targets.length;
    get('feed-target').replaceChildren(...targets.map(([tool, input]) => new Option(`${tool.name}: ${input.label}`, `${tool.id} ${input.key}`)));
    showBaseline();
  } catch (error) {
    if (!controller.signal.aborted) clearResult(error.name === 'TimeoutError'
      ? 'The calculation timed out. Try again.' : error.message || 'Calculation failed. Try again.');
  }
}

function renderWorksheet(tool, query) {
  get('tool-name').textContent = tool.name;
  get('description').textContent = tool.description;
  get('topic').textContent = tool.domain + ' / ' + tool.group;
  get('assumption').textContent = tool.assumption;
  get('output-label').textContent = tool.output.label;
  let saved;
  let scenarioError;
  try { saved = readScenario(tool.inputs, query); }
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
    if (saved?.overrides.has(input.key)) control.value = saved.overrides.get(input.key);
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
  else calculate(saved);
}

function navigate(focusHeading) {
  request?.abort();
  baseline = undefined;
  lastResult = undefined;
  comparisons.close();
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
get('pin').addEventListener('click', () => { baseline = lastResult; showBaseline(); updateShare(); });
get('unpin').addEventListener('click', () => { baseline = undefined; showBaseline(); updateShare(); });
get('restore-baseline').addEventListener('click', () => {
  for (const { key } of selected.inputs) get(`field-${key}`).value = String(baseline.inputs[key]);
  get('parameters').querySelector('input').focus();
  calculate();
});
get('share-comparison').addEventListener('click', () => {
  get('share').open = true;
  get('scenario-url').focus();
  get('scenario-url').select();
});
get('copy-link').addEventListener('click', () => copyLink(get('scenario-url'), get('copy-status')));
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
    chain = chainView(catalog);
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
