import { scenarioOverrides, scenarioUrl } from './workbench-scenario.js';

const get = id => document.getElementById(id);
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};

let catalog = [];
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

function clearResult(message) {
  request?.abort();
  lastResult = undefined;
  get('result').textContent = message;
  get('pin').disabled = true;
  get('share').hidden = true;
  get('scenario-url').value = '';
  get('copy-status').textContent = '';
  showComparison();
}

async function calculate() {
  clearResult('Calculating…');
  const controller = new AbortController();
  request = controller;
  const values = Object.fromEntries(selected.inputs.map(({ key }) => [key, get('field-' + key).valueAsNumber]));
  try {
    const response = await fetch('/api/workbench/' + selected.id, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: controller.signal, body: JSON.stringify(values),
    });
    const body = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(body.error || 'Calculation failed. Try again.');
    lastResult = body;
    get('result').replaceChildren(element('strong', format(body.value), 'value'), element('span', body.unit, 'unit'));
    get('pin').disabled = false;
    get('scenario-url').value = scenarioUrl(location, selected.id, body.inputs);
    get('share').hidden = false;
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
  if (scenarioError) clearResult(scenarioError + ' Reset inputs to run the example.');
  else calculate();
}

function navigate(focusHeading) {
  request?.abort();
  baseline = undefined;
  lastResult = undefined;
  const fragment = location.hash.slice(1);
  const separator = fragment.indexOf('?');
  const id = separator < 0 ? fragment : fragment.slice(0, separator);
  selected = catalog.find(tool => tool.id === id);
  document.title = (selected ? selected.name + ' · Engineering workbench' : 'Engineering workbench') + ' · Backend Lab';
  get('worksheet').hidden = !selected;
  get('directory').hidden = !!selected;
  if (selected) {
    renderWorksheet(selected, separator < 0 ? '' : fragment.slice(separator + 1));
  } else {
    renderDirectory();
    if (id) get('count').textContent = 'Calculator not found. Choose a calculator below.';
  }
  if (focusHeading) get(selected ? 'tool-name' : 'directory-title').focus();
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
