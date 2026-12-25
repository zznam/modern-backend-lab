function flatten(value, path, entries) {
  const children = value && typeof value === 'object' ? Object.entries(value) : [];
  if (!children.length && path) entries.set(path, JSON.stringify(value));
  for (const [key, child] of children) {
    flatten(child, Array.isArray(value) ? `${path}[${key}]` : path ? `${path}.${key}` : key, entries);
  }
  return entries;
}

/** Lists the paths where two states differ. A side without that path is null. */
export function stateDifferences(left, right) {
  const a = flatten(left, '', new Map());
  const b = flatten(right, '', new Map());
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter(path => a.get(path) !== b.get(path))
    .map(path => ({ path, left: a.get(path) ?? null, right: b.get(path) ?? null }));
}

/** Counts the commands two timelines share before they part. */
export function sharedSteps(left, right) {
  const same = (a, b) => a && b && a.action === b.action && stateDifferences(a.args ?? {}, b.args ?? {}).length === 0;
  let count = 0;
  while (count < left.length && same(left[count], right[count])) count++;
  return count;
}
