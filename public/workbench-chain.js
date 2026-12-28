import { get, element, format, copyLink } from './workbench-ui.js';
import { scenarioUrl } from './workbench-scenario.js';

export const MAX_CHAIN = 8;

function typedInputs(inputs, from) {
  return Object.fromEntries(Object.entries(inputs).filter(([key]) => !Object.hasOwn(from, key)));
}

/** The fragment holds each step as [calculator, inputs, links], without the inputs that links replace. */
export function chainFragment(steps) {
  const compact = steps.map(({ id, inputs, from }) => [id, typedInputs(inputs, from), from]);
  return '#chain?steps=' + encodeURIComponent(JSON.stringify(compact));
}
/** Checks the shape only. The server checks calculators, bounds, units and order. */
export function readChain(query) {
  if (query.length > 8192) throw new Error('The chain link is too long.');
  let parsed;
  try { parsed = JSON.parse(new URLSearchParams(query).get('steps')); } catch { throw new Error('The chain link is unreadable.'); }
  const plain = value => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(Number.isFinite);
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_CHAIN
    || !parsed.every(step => Array.isArray(step) && step.length === 3 && typeof step[0] === 'string' && plain(step[1]) && plain(step[2]))) {
    throw new Error('The chain link is unreadable.');
  }
  return parsed.map(([id, inputs, from]) => ({ id, inputs, from }));
}
/** Inputs that can take this unit, as [calculator, input] pairs. */
export function inputsFor(catalog, unit) {
  return catalog.flatMap(tool => tool.inputs.filter(input => input.unit === unit).map(input => [tool, input]));
}

export function chainView(catalog) {
  const tools = new Map(catalog.map(tool => [tool.id, tool]));
  let steps = [];
  let results = [];
  let request;

  /** Reads the visible fields, so an edit is kept when another control redraws the list. */
  function collect() {
    steps.forEach((step, index) => {
      for (const input of tools.get(step.id).inputs) {
        const control = get(`chain-${index}-${input.key}`);
        if (control) step.inputs[input.key] = control.valueAsNumber;
      }
    });
  }
  function renderStep(step, index) {
    const tool = tools.get(step.id);
    const item = element('li', '', 'panel chain-step');
    item.append(element('h2', `${index + 1}. ${tool.name}`));
    for (const input of tool.inputs) {
      const row = element('div', '', 'field');
      const id = `chain-${index}-${input.key}`;
      const label = element('label', `${input.label} (${input.unit})`);
      const linked = Object.hasOwn(step.from, input.key);
      label.htmlFor = linked ? id + '-source' : id;
      row.append(label);
      const sources = steps.slice(0, index).flatMap((earlier, source) => tools.get(earlier.id).output.unit === input.unit ? [source] : []);
      if (!linked) {
        const control = document.createElement('input');
        Object.assign(control, { id, type: 'number', required: true, min: input.min, max: input.max, step: input.integer ? '1' : 'any' });
        control.value = step.inputs[input.key] ?? input.default;
        row.append(control);
      }
      if (linked || sources.length) {
        const choice = document.createElement('select');
        choice.id = id + '-source';
        if (!linked) choice.setAttribute('aria-label', `Source of ${input.label}`);
        choice.add(new Option('Use a typed value', ''));
        for (const source of sources) choice.add(new Option(`Use the result of step ${source + 1}`, String(source)));
        if (linked && !sources.includes(step.from[input.key])) {
          choice.add(new Option(`Invalid source (step ${step.from[input.key] + 1})`, String(step.from[input.key])));
        }
        choice.value = linked ? String(step.from[input.key]) : '';
        choice.addEventListener('change', () => {
          collect();
          if (choice.value === '') {
            step.inputs[input.key] = results[index]?.inputs[input.key] ?? input.default;
            delete step.from[input.key];
          } else step.from[input.key] = Number(choice.value);
          redraw();
          (get(choice.id) ?? get(id)).focus();
        });
        row.append(choice);
        if (linked) {
          const value = element('p', '', 'chain-linked-value');
          value.id = id + '-value';
          value.dataset.key = input.key;
          choice.setAttribute('aria-describedby', value.id);
          row.append(value);
        }
      }
      item.append(row);
    }
    const worksheet = element('a', `Open step ${index + 1} as a worksheet`, 'chain-worksheet');
    item.append(element('p', '', 'chain-result'), worksheet);
    return item;
  }
  // Only structural changes replace controls. A response must never move the cursor or undo edits.
  function redraw() {
    get('chain-steps').replaceChildren(...steps.map(renderStep));
    get('chain-remove').disabled = steps.length < 2;
    get('chain-form').hidden = steps.length === 0;
    if (steps.length) run();
    else invalidate();
  }
  function showResults() {
    get('chain-steps').querySelectorAll('.chain-step').forEach((item, index) => {
      const result = results[index];
      item.querySelector('.chain-result').textContent = result ? `${result.label}: ${format(result.value)} ${result.unit}`
        : `${tools.get(steps[index].id).output.label}: not calculated`;
      const link = item.querySelector('a');
      link.hidden = !result;
      if (result) link.href = scenarioUrl(location, result.id, result.inputs);
      else link.removeAttribute('href');
      item.querySelectorAll('.chain-linked-value').forEach(node => {
        const source = results[steps[index].from[node.getAttribute('data-key')]];
        node.toggleAttribute('hidden', !source);
        node.textContent = source ? `${format(source.value)} ${source.unit}` : '';
      });
    });
    get('chain-share').hidden = !results.length;
    const last = results.at(-1);
    const targets = last && steps.length < MAX_CHAIN ? inputsFor(catalog, last.unit) : [];
    get('chain-add').hidden = !targets.length;
    get('chain-next').replaceChildren(...targets.map(([tool, input]) => new Option(`${tool.name}: ${input.label}`, `${tool.id} ${input.key}`)));
    get('chain-end').hidden = !last || targets.length > 0;
    get('chain-end').textContent = steps.length >= MAX_CHAIN ? `A chain can have up to ${MAX_CHAIN} steps.` : last ? `No calculator takes ${last.unit} as an input.` : '';
  }
  function invalidate() {
    request?.abort();
    results = [];
    get('chain-url').value = '';
    showResults();
  }
  async function run() {
    invalidate();
    const controller = new AbortController();
    request = controller;
    get('chain-status').textContent = 'Calculating…';
    try {
      const body = { steps: steps.map(({ id, inputs, from }) => ({ id, from, inputs: typedInputs(inputs, from) })) };
      const response = await fetch('/api/workbench/chain', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]), body: JSON.stringify(body),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.error || 'Could not calculate this chain.');
      results = result.steps;
      get('chain-status').textContent = `Calculated ${results.length} ${results.length === 1 ? 'step' : 'steps'}.`;
      // Save all effective values, including untouched defaults, so a future example change
      // cannot alter an older link. Linked inputs still come from their source step.
      const fragment = chainFragment(results);
      history.replaceState(null, '', fragment);
      get('chain-url').value = location.origin + location.pathname + fragment;
    } catch (error) {
      if (controller.signal.aborted) return;
      results = [];
      get('chain-status').textContent = error.name === 'TimeoutError' ? 'The calculation timed out. Try again.' : error.message;
    }
    showResults();
  }

  get('chain-form').addEventListener('submit', event => { event.preventDefault(); collect(); run(); });
  get('chain-form').addEventListener('input', event => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'number') return;
    get('chain-status').textContent = 'Inputs changed. Calculate to update the results.';
    invalidate();
  });
  get('chain-append').addEventListener('click', () => {
    collect();
    const [id, key] = get('chain-next').value.split(' ');
    steps.push({ id, inputs: {}, from: { [key]: steps.length - 1 } });
    redraw();
  });
  get('chain-remove').addEventListener('click', () => { collect(); steps.pop(); redraw(); });
  get('chain-copy').addEventListener('click', () => copyLink(get('chain-url'), get('chain-status')));
  return {
    open(query) {
      try {
        steps = readChain(query);
        const unknown = steps.find(step => !tools.has(step.id));
        if (unknown) throw new Error('The chain uses an unknown calculator.');
      } catch (error) {
        steps = [];
        redraw();
        get('chain-status').textContent = error.message;
        return;
      }
      redraw();
    },
    close() { request?.abort(); },
  };
}
