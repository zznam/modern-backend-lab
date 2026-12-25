export const MAX_CHAIN = 8;

/** The fragment holds each step as [calculator, inputs, links], without the inputs that links replace. */
export function chainFragment(steps) {
  const compact = steps.map(({ id, inputs, from }) => [id, Object.fromEntries(Object.entries(inputs).filter(([key]) => !Object.hasOwn(from, key))), from]);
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

/** @template {string} Id
 * @param {Id} id
 * @returns {WorkbenchElement<Id>} */
const get = id => /** @type {WorkbenchElement<Id>} */ (document.getElementById(id));
const element = (tag, text = '', className) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};

export function chainView(catalog, format) {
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
      const sources = results.length ? steps.slice(0, index).flatMap((_, source) => tools.get(steps[source].id).output.unit === input.unit ? [source] : []) : [];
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
        for (const source of linked && !sources.length ? [step.from[input.key]] : sources) choice.add(new Option(`Use the result of step ${source + 1}`, source));
        choice.value = linked ? String(step.from[input.key]) : '';
        choice.addEventListener('change', () => {
          collect();
          if (choice.value === '') {
            step.inputs[input.key] = results[index]?.inputs[input.key] ?? input.default;
            delete step.from[input.key];
          } else step.from[input.key] = Number(choice.value);
          run().then(() => (get(choice.id) ?? get(id)).focus());
        });
        row.append(choice);
      }
      item.append(row);
    }
    const result = results[index];
    item.append(element('p', result ? `${result.label}: ${format(result.value)} ${result.unit}` : `${tool.output.label}: not calculated`, 'chain-result'));
    return item;
  }
  function render() {
    get('chain-steps').replaceChildren(...steps.map(renderStep));
    get('chain-remove').disabled = steps.length < 2;
    get('chain-share').hidden = !results.length;
    const last = results.at(-1);
    const targets = last && steps.length < MAX_CHAIN ? inputsFor(catalog, last.unit) : [];
    get('chain-add').hidden = !targets.length;
    get('chain-next').replaceChildren(...targets.map(([tool, input]) => new Option(`${tool.name}: ${input.label}`, `${tool.id} ${input.key}`)));
    get('chain-end').hidden = !last || targets.length > 0;
    get('chain-end').textContent = steps.length >= MAX_CHAIN ? `A chain can have up to ${MAX_CHAIN} steps.` : last ? `No calculator takes ${last.unit} as an input.` : '';
  }
  async function run() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    get('chain-status').textContent = 'Calculating…';
    try {
      const body = { steps: steps.map(({ id, inputs, from }) => ({ id, from, inputs: Object.fromEntries(Object.entries(inputs).filter(([key]) => !Object.hasOwn(from, key))) })) };
      const response = await fetch('/api/workbench/chain', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]), body: JSON.stringify(body),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.error || 'Could not calculate this chain.');
      results = result.steps;
      get('chain-status').textContent = `Calculated ${results.length} ${results.length === 1 ? 'step' : 'steps'}.`;
      const fragment = chainFragment(steps);
      history.replaceState(null, '', fragment);
      get('chain-url').value = location.origin + location.pathname + fragment;
    } catch (error) {
      if (controller.signal.aborted) return;
      results = [];
      get('chain-status').textContent = error.name === 'TimeoutError' ? 'The calculation timed out. Try again.' : error.message;
    }
    render();
  }

  get('chain-form').addEventListener('submit', event => { event.preventDefault(); collect(); run(); });
  get('chain-form').addEventListener('input', event => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'number') return;
    get('chain-status').textContent = 'Inputs changed. Calculate to update the results.';
    get('chain-share').hidden = true;
  });
  get('chain-append').addEventListener('click', () => {
    collect();
    const [id, key] = get('chain-next').value.split(' ');
    steps.push({ id, inputs: {}, from: { [key]: steps.length - 1 } });
    run();
  });
  get('chain-remove').addEventListener('click', () => { collect(); steps.pop(); run(); });
  get('chain-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(get('chain-url').value); get('chain-status').textContent = 'Link copied.'; }
    catch { get('chain-url').focus(); get('chain-url').select(); get('chain-status').textContent = 'Link selected. Use your device’s copy command.'; }
  });
  return {
    open(query) {
      results = [];
      try {
        steps = readChain(query);
        const unknown = steps.find(step => !tools.has(step.id));
        if (unknown) throw new Error('The chain uses an unknown calculator.');
      } catch (error) {
        request?.abort();
        steps = [];
        render();
        get('chain-status').textContent = error.message;
        return;
      }
      run();
    },
    close() { request?.abort(); },
  };
}
