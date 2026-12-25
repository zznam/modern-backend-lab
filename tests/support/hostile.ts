import { Window } from 'happy-dom';

const PAYLOAD = `<img src=x onerror=alert(1)>"'&</div>`;

/** Replaces every string and number inside a result, and adds hostile property names. Arrays keep their shape. */
export function makeHostile(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map(item => makeHostile(item));
  if (value && typeof value === 'object') {
    const copy = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, makeHostile(item, name)]));
    return { ...copy, ['<img src=y onerror=alert(2)>']: PAYLOAD };
  }
  // Only the known state names choose a style, so one hostile state per result is enough.
  return typeof value === 'boolean' || value === null || value === undefined ? value : `${PAYLOAD}${key}`;
}

/** Parses markup as a browser would, and returns the elements and attributes that data managed to add. */
export function injected(markup: unknown): string[] {
  const window = new Window();
  window.document.body.innerHTML = String(markup);
  const found = [...window.document.querySelectorAll('*')].flatMap(element => [
    ...(['IMG', 'SCRIPT', 'IFRAME'].includes(element.tagName) ? [element.tagName] : []),
    ...[...element.attributes].map(attribute => attribute.name).filter(name => name.startsWith('on') || name === 'style' || name === 'src'),
  ]);
  void window.happyDOM.close();
  return found;
}
