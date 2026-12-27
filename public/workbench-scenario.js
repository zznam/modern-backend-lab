// Save inputs in the fragment and recalculate results on the receiving worksheet.
export function scenarioUrl(page, id, inputs, saved) {
  const { baseline, comparison } = saved ?? {};
  const url = new URL(page.origin);
  url.pathname = page.pathname;
  const query = new URLSearchParams(inputs);
  if (baseline) query.set('_base', new URLSearchParams(baseline).toString());
  if (comparison) {
    query.set('_vary', comparison.field);
    if (comparison.values) query.set('_values', comparison.values.join(','));
    else {
      const { from, to, points } = comparison.range;
      query.set('_range', [from, to, points].join(','));
    }
  }
  url.hash = id + '?' + query.toString();
  return url.href;
}

export function numericValue(raw) {
  return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) && Number.isFinite(Number(raw));
}

function checkedValue(field, raw) {
  const value = Number(raw);
  if (!numericValue(raw) || value < field.min || value > field.max || (field.integer && !Number.isSafeInteger(value))) {
    throw new Error(`The scenario has an invalid value for ${field.label}.`);
  }
  return value;
}

export function scenarioOverrides(fields, query) {
  if (query.length > 4096) throw new Error('The scenario link is too long.');
  const values = new Map();
  for (const [key, raw] of new URLSearchParams(query)) {
    const field = fields.find(input => input.key === key);
    if (!field) throw new Error('The scenario contains an unknown input.');
    if (values.has(key)) throw new Error(`The scenario repeats ${field.label}.`);
    values.set(key, checkedValue(field, raw));
  }
  return values;
}

function readComparison(fields, fieldKey, samples, range) {
  if (fieldKey === null && samples === null && range === null) return;
  const field = fields.find(input => input.key === fieldKey);
  const invalid = new Error('The scenario contains an invalid comparison.');
  if (!field || (samples === null) === (range === null)) throw invalid;
  if (samples !== null) {
    const parts = samples.split(',');
    if (parts.length < 2 || parts.length > 12) throw invalid;
    return { field: fieldKey, values: parts.map(raw => checkedValue(field, raw)) };
  }
  const parts = range.split(',');
  if (parts.length !== 3) throw invalid;
  const from = checkedValue(field, parts[0]);
  const to = checkedValue(field, parts[1]);
  const points = checkedValue({ label: 'Points', min: 2, max: 100, integer: true }, parts[2]);
  if (from >= to) throw invalid;
  return { field: fieldKey, range: { from, to, points } };
}

export function readScenario(fields, query) {
  if (query.length > 4096) throw new Error('The scenario link is too long.');
  const params = new URLSearchParams(query);
  function take(key) {
    const values = params.getAll(key);
    if (values.length > 1) throw new Error('The scenario repeats a saved setting.');
    params.delete(key);
    return values[0] ?? null;
  }
  const saved = take('_base');
  const baseline = saved === null ? undefined : Object.fromEntries(scenarioOverrides(fields, saved));
  if (baseline && !Object.keys(baseline).length) throw new Error('The scenario has an empty baseline.');
  const comparison = readComparison(fields, take('_vary'), take('_values'), take('_range'));
  return { overrides: scenarioOverrides(fields, params.toString()), baseline, comparison };
}
