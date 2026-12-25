/** Markup that `html` built, so it can be nested without being escaped again. */
class Markup {
  constructor(text) { this.text = text; }
  toString() { return this.text; }
}

function escape(value) {
  if (value instanceof Markup) return value.text;
  if (Array.isArray(value)) return value.map(escape).join('');
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

/**
 * Builds markup from a template and escapes every value placed in it. This is the only way a renderer
 * puts data on the page, so a renderer cannot forget to escape. Always quote attribute values.
 */
export function html(strings, ...values) {
  return new Markup(strings.reduce((text, part, index) => text + escape(values[index - 1]) + part));
}
