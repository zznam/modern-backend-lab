import { fail, parseJson } from './model.js';

export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const order = (left, right) => left < right ? -1 : left > right ? 1 : 0;
export const byPath = (a, b) => order(a.path, b.path);

export function optionalText(value, field) {
  if (value === undefined) return null;
  if (typeof value !== 'string') fail(field + ' must be text.');
  return value;
}

export function license(meta) {
  return optionalText(object(meta.license) ? meta.license.type : meta.license, 'license');
}

export function flag(meta, key) {
  if (meta[key] !== undefined && typeof meta[key] !== 'boolean') fail(key + ' must be a boolean.');
  return meta[key] === true;
}

export function mapEntries(value, field) {
  if (value === undefined) return [];
  if (!object(value)) fail(field + ' must be a JSON object.');
  const entries = Object.entries(value);
  if (entries.some(([, spec]) => typeof spec !== 'string')) fail(field + ' values must be text.');
  return entries.sort(([a], [b]) => order(a, b));
}

// Only canonical, POSIX-style lockfile locations are supported. Leading ".." is
// valid for local dependencies outside the project. No path is opened on disk.
function checkPath(path) {
  if (path === '') return;
  const parts = path.split('/');
  if (path.length > 1024 || parts.length > 48) fail('Package locations allow up to 1024 characters and 48 segments.');
  if (/^[A-Za-z]:/.test(path) || path.includes('\\') || /[\u0000-\u001f]/.test(path) || parts.some((part, i) =>
    !part || part === '.' || (part === '..' && i > 0 && parts[i - 1] !== '..'))) {
    fail('Use canonical relative package paths with forward slashes.');
  }
}

export function readLock(value) {
  if (!object(value) || ![2, 3].includes(value.lockfileVersion) || !object(value.packages)) {
    fail('Provide an npm lockfileVersion 2 or 3 with a packages object.');
  }
  const records = Object.entries(value.packages);
  if (records.length > 4096) fail('A report supports up to 4096 package locations per lockfile.');
  const entries = records.map(([path, meta]) => {
    checkPath(path);
    if (!object(meta)) fail('Each package location must contain an object.');
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path);
    const installName = match?.[1] ?? null;
    const name = optionalText(meta.name, 'name') ?? installName;
    const version = optionalText(meta.version, 'version');
    const link = flag(meta, 'link');
    return { path, installName, name, version, link, meta };
  }).sort(byPath);
  const externalDepth = entries.reduce((max, entry) => {
    const prefix = entry.path.match(/^(?:\.\.(?:\/|$))+/)?.[0];
    return Math.max(max, prefix ? prefix.replace(/\/$/, '').split('/').length : 0);
  }, 0);
  return { entries, byPath: new Map(entries.map(entry => [entry.path, entry])), externalDepth };
}

export const fromText = source => readLock(parseJson(source));
export const physical = lock => lock.entries.filter(entry => entry.installName && !entry.link);

export function linkTarget(entry) {
  const resolved = optionalText(entry.meta.resolved, 'resolved');
  return resolved?.replace(/^file:/, '') ?? null;
}

export function targetOf(lock, entry) {
  if (!entry.link) return entry;
  const target = lock.byPath.get(linkTarget(entry));
  return target && !target.link ? target : null;
}

export function grouped(items, select) {
  const groups = new Map();
  for (const item of items) {
    const key = select(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups].sort(([a], [b]) => a === b ? 0 : a === null ? -1 : b === null ? 1 : order(a, b));
}

export function requestedLocation(lock, parameter) {
  const path = parameter.trim();
  if (!path) fail('Supply a package location, or . for the project root.');
  return lock.byPath.get(path === '.' ? '' : path) ?? fail('That package location is absent from the lockfile.');
}

const declarationFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'];
export function declarations(owner) {
  return declarationFields.flatMap(kind => mapEntries(owner.meta[kind], kind).map(([name, spec]) => {
    if (!/^(?:@[^@/\\.][^/\\]*\/)?[^@./\\][^/\\]*$/.test(name) || name.length > 214) fail('Invalid dependency package name.');
    return { kind, name, spec };
  }));
}

function findInstalled(lock, from, name) {
  let cursor = from;
  while (true) {
    const basename = cursor.slice(cursor.lastIndexOf('/') + 1);
    if (basename !== 'node_modules') {
      const path = (cursor ? cursor + '/' : '') + 'node_modules/' + name;
      const found = lock.byPath.get(path);
      if (found) return found;
    }
    if (!cursor || /^(?:\.\.\/)*\.\.$/.test(cursor)) {
      const depth = cursor ? cursor.split('/').length : 0;
      if (depth >= lock.externalDepth) return null;
      cursor = cursor ? cursor + '/..' : '..';
      continue;
    }
    const slash = cursor.lastIndexOf('/');
    cursor = slash < 0 ? '' : cursor.slice(0, slash);
  }
}

export function resolvedDeclarations(lock, owner) {
  return declarations(owner).map(declaration => {
    const installed = findInstalled(lock, owner.path, declaration.name);
    const target = installed && targetOf(lock, installed);
    return { ...declaration, installedPath: installed?.path ?? null, targetPath: target?.path ?? null, version: target?.version ?? null };
  });
}

export function binDirectory(entry) {
  return entry.path.slice(0, entry.path.length - entry.installName.length) + '.bin';
}
