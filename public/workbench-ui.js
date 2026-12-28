/** @template {string} Id
 * @param {Id} id
 * @returns {WorkbenchElement<Id>} */
export const get = id => /** @type {WorkbenchElement<Id>} */ (document.getElementById(id));
export const element = (tag, text = '', className) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};

export function format(value) {
  const magnitude = Math.abs(value);
  if (magnitude > 0 && (magnitude < 0.00001 || magnitude >= 1e15)) return value.toExponential(5);
  return value.toLocaleString(undefined, { maximumSignificantDigits: 12 });
}

/** Avoid reporting an outdated copy after another calculation changes the link. */
export async function copyLink(field, status) {
  const link = field.value;
  try {
    await navigator.clipboard.writeText(link);
    if (field.value === link) status.textContent = 'Link copied.';
  } catch {
    if (field.value !== link) return;
    field.focus();
    field.select();
    status.textContent = 'Link selected. Use your device’s copy command.';
  }
}
