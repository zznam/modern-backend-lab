// Keep inputs in the fragment so a link can open a worksheet without changing its server route.
export function scenarioUrl(page, id, inputs) {
  const url = new URL(page.origin);
  url.pathname = page.pathname;
  url.hash = id + '?' + new URLSearchParams(inputs).toString();
  return url.href;
}

export function scenarioOverrides(fields, query) {
  if (query.length > 4096) throw new Error('The scenario link is too long.');
  const values = new Map();
  for (const [key, raw] of new URLSearchParams(query)) {
    const field = fields.find(input => input.key === key);
    if (!field) throw new Error('The scenario contains an unknown input.');
    if (values.has(key)) throw new Error(`The scenario repeats ${field.label}.`);
    const value = Number(raw);
    if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(value) ||
        value < field.min || value > field.max || (field.integer && !Number.isSafeInteger(value))) {
      throw new Error(`The scenario has an invalid value for ${field.label}.`);
    }
    values.set(key, value);
  }
  return values;
}
