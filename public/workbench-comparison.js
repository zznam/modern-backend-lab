import { sweepChart } from './sweep-chart.js';
import { get, element, format } from './workbench-ui.js';
import { numericValue } from './workbench-scenario.js';

function comparisonTable(field, result, apply) {
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  const deltaUnit = result.unit === '%' ? 'percentage points' : result.unit;
  for (const label of [field.label, result.label, 'Change', 'Apply']) head.append(element('th', label));
  const body = table.createTBody();
  for (const { input, value, delta } of result.rows) {
    const row = body.insertRow();
    row.append(element('th', input + ' ' + field.unit), element('td', value === null ? 'No valid result' : format(value) + ' ' + result.unit),
      element('td', value === null ? '' : (delta > 0 ? '+' : '') + format(delta) + ' ' + deltaUnit));
    const action = row.insertCell();
    if (value === null) continue;
    const use = element('button', 'Use');
    use.setAttribute('aria-label', 'Use ' + input + ' ' + field.unit);
    use.addEventListener('click', () => apply(field.key, input));
    action.append(use);
  }
  return table;
}
function renderComparison(field, result, apply) {
  get('compare-results').replaceChildren(comparisonTable(field, result, apply));
  get('compare-status').textContent = `${result.rows.length} results compared with ${format(result.reference)} ${result.unit}.`;
}

function renderSweep(field, result, apply) {
  const details = document.createElement('details');
  details.append(element('summary', 'Show these points as a table'), comparisonTable(field, result, apply));
  get('compare-results').replaceChildren(sweepChart(result.rows, {
    inputLabel: field.label, inputUnit: field.unit, resultLabel: result.label, resultUnit: result.unit, format,
    apply: input => apply(field.key, input),
  }), details);
  get('compare-status').textContent = `Plotted ${result.rows.length} points.`;
}
/** Publish only a completed comparison for the worksheet currently on screen. */
export function comparisonView(apply, onChange) {
  let selected;
  let lastResult;
  let comparisonRequest;
  let selection;
  function clearComparison() {
    comparisonRequest?.abort();
    get('compare-results').replaceChildren();
    get('compare-status').textContent = '';
    selection = undefined;
    get('share-comparison').hidden = true;
    onChange();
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

  get('vary').addEventListener('change', selectField);
  get('samples').addEventListener('input', clearComparison);
  get('sweep').addEventListener('input', clearComparison);
  get('sweep').addEventListener('submit', event => {
    event.preventDefault();
    if (!lastResult) return;
    clearComparison();
    const [from, to, points] = ['from', 'to', 'points'].map(name => get(`sweep-${name}`).valueAsNumber);
    compare({ field: get('vary').value, range: { from, to, points } });
  });
  get('variants').addEventListener('submit', event => {
    event.preventDefault();
    if (!lastResult) return;
    clearComparison();
    const samples = get('samples').value.split(',').map(value => value.trim());
    if (samples.length < 2 || samples.length > 12 || !samples.every(numericValue)) {
      get('compare-status').textContent = 'Enter 2 to 12 numbers separated by commas.';
      return;
    }
    compare({ field: get('vary').value, values: samples.map(Number) });
  });
  async function compare(choice) {
    const field = selected.inputs.find(input => input.key === get('vary').value);
    const controller = new AbortController();
    comparisonRequest = controller;
    get('compare-status').textContent = 'Comparing…';
    try {
      const response = await fetch('/api/workbench/' + selected.id + '/compare', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        body: JSON.stringify({ inputs: lastResult.inputs, ...choice }),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.error || 'Could not compare these values.');
      const render = choice.range ? renderSweep : renderComparison;
      render(field, result, apply);
      selection = choice;
      get('share-comparison').hidden = false;
      onChange();
    } catch (error) {
      if (!controller.signal.aborted) get('compare-status').textContent = error.name === 'TimeoutError'
        ? 'Comparison timed out. Try again.' : error.message;
    }
  }

  function open(tool, result, saved) {
    selected = tool;
    lastResult = result;
    get('compare').hidden = false;
    if (saved) get('vary').value = saved.field;
    selectField();
    if (!saved) return;
    get('compare').open = true;
    if (saved.values) get('samples').value = saved.values.join(', ');
    else {
      for (const [key, value] of Object.entries(saved.range)) get(`sweep-${key}`).value = String(value);
    }
    compare(saved);
  }

  function close() {
    lastResult = undefined;
    get('compare').hidden = true;
    clearComparison();
  }

  return { open, close, get selection() { return selection; } };
}
