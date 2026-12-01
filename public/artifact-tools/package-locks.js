import { fail, parseJson, tool } from './model.js';
import { binDirectory, flag, fromText, grouped, license, linkTarget, mapEntries, object, optionalText,
  order, physical, readLock, requestedLocation, resolvedDeclarations, targetOf } from './lockfile-reader.js';
import { digest, graph, links, lock, sample } from './lockfile-examples.js';

const param = (label, example) => ({ parameter: { label, example } });
const paths = entries => entries.map(entry => entry.path);
const unique = values => [...new Set(values)].sort(order);
const report = (id, title, description, packages, run, options) =>
  tool('lockfile-' + id, title, description, sample(packages), (source, p) => run(fromText(source), p), options);

function choiceList(value, field) {
  if (value === undefined) return [];
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item || item === '!')) fail(field + ' must contain platform names.');
  return list;
}

function matchesPlatform(list, value) {
  if (list.length === 1 && list[0] === 'any') return true;
  if (list.includes('!' + value)) return false;
  return list.every(item => item.startsWith('!')) || list.includes(value);
}

function platformReport(lock, parameter) {
  const target = parseJson(parameter);
  if (!object(target) || Object.keys(target).some(key => !['os', 'cpu', 'libc'].includes(key)) ||
      ![target.os, target.cpu].every(value => typeof value === 'string' && value.trim()) ||
      (Object.hasOwn(target, 'libc') && (typeof target.libc !== 'string' || !target.libc.trim()))) {
    fail('Specify os and cpu as strings, with an optional libc.');
  }
  return physical(lock).filter(({ meta }) => ['os', 'cpu', 'libc'].some(key => Object.hasOwn(meta, key))).map(entry => {
    const mismatch = [], unknown = [];
    for (const field of ['os', 'cpu', 'libc']) {
      if (!Object.hasOwn(entry.meta, field)) continue;
      const list = choiceList(entry.meta[field], field);
      if (!target[field]) unknown.push(field);
      else if (!matchesPlatform(list, target[field])) mismatch.push(field);
    }
    return { path: entry.path, optional: flag(entry.meta, 'optional'), matches: mismatch.length ? false : unknown.length ? null : true, mismatch, unknown };
  });
}

function fetchHost(meta) {
  const source = optionalText(meta.resolved, 'resolved');
  if (!source || !/^https?:\/\//i.test(source)) return null;
  try { return new URL(source).host; } catch { fail('Malformed HTTP(S) URL in resolved metadata.'); }
}

const digestBytes = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 };
function integrityRow(entry) {
  const value = optionalText(entry.meta.integrity, 'integrity');
  if (!value?.trim()) return { path: entry.path, algorithms: [], status: 'missing' };
  const algorithms = [];
  let unrecognized = false;
  for (const token of value.trim().split(/\s+/)) {
    const [hash, ...options] = token.split('?');
    if (options.some(option => !/^[\x21-\x7e]+$/.test(option))) {
      unrecognized = true;
      continue;
    }
    const match = /^(sha(?:1|256|384|512))-([A-Za-z0-9+/]+={0,2})$/.exec(hash);
    try {
      if (!match || atob(match[2]).length !== digestBytes[match[1]]) unrecognized = true;
      else algorithms.push(match[1]);
    } catch { unrecognized = true; }
  }
  return { path: entry.path, algorithms: unique(algorithms), status: unrecognized ? 'unrecognized token' : 'recorded' };
}

function binCollisions(lock) {
  const commands = [];
  for (const entry of lock.entries.filter(item => item.installName)) {
    const target = targetOf(lock, entry);
    if (!target || target.meta.bin === undefined) continue;
    const bin = target.meta.bin;
    const name = target.name ?? entry.installName;
    const entries = typeof bin === 'string' ? [[name.split('/').at(-1), bin]] : mapEntries(bin, 'bin');
    for (const [command, executable] of entries) {
      if (!command || /[/\\]/.test(command) || command === '.' || command === '..') fail('Bin commands must be simple filenames.');
      commands.push({ location: binDirectory(entry) + '/' + command, provider: entry.path, executable });
    }
  }
  return grouped(commands, item => item.location).filter(([, items]) => items.length > 1)
    .map(([location, items]) => ({ location, providers: items.map(({ provider, executable }) => ({ provider, executable })) }));
}

function dependencyLookup(lock, parameter) {
  const entry = requestedLocation(lock, parameter);
  const target = targetOf(lock, entry) ?? fail('The link needs an indexed non-link target for lookup.');
  return resolvedDeclarations(lock, target);
}

function directConsumers(lock, parameter) {
  const target = requestedLocation(lock, parameter);
  const consumers = [];
  for (const owner of lock.entries.filter(entry => !entry.link)) {
    for (const dependency of resolvedDeclarations(lock, owner)) {
      if (dependency.installedPath === target.path || dependency.targetPath === target.path) {
        consumers.push({ owner: owner.path, kind: dependency.kind, name: dependency.name, spec: dependency.spec });
      }
    }
  }
  return consumers;
}

function snapshotVersion(entry) {
  if (!entry) return null;
  return { name: entry.name, version: entry.version, link: entry.link, resolved: optionalText(entry.meta.resolved, 'resolved'),
    integrity: optionalText(entry.meta.integrity, 'integrity'), license: license(entry.meta) };
}

function snapshotDiff(source) {
  const pair = parseJson(source);
  if (!object(pair)) fail('Provide before and after lockfiles in one object.');
  const before = readLock(pair.before), after = readLock(pair.after);
  const changes = [];
  for (const path of unique([...before.byPath.keys(), ...after.byPath.keys()])) {
    const left = snapshotVersion(before.byPath.get(path)), right = snapshotVersion(after.byPath.get(path));
    if (!left || !right) changes.push({ path, change: left ? 'removed' : 'added', metadata: left ?? right });
    else {
      const changesAtPath = Object.entries(left).filter(([field, value]) => right[field] !== value)
        .map(([field, previous]) => ({ field, before: previous, after: right[field] }));
      if (changesAtPath.length) changes.push({ path, change: 'changed', fields: changesAtPath });
    }
  }
  return changes;
}

function omitReport(lock, parameter) {
  const flags = parameter.split(',').map(part => part.trim());
  if (flags.some(value => !['dev', 'optional', 'peer'].includes(value))) fail('Choose comma-separated dev, optional or peer flags.');
  const omit = new Set(flags);
  return physical(lock).filter(entry =>
    ['dev', 'optional', 'peer'].some(key => omit.has(key) && flag(entry.meta, key)) ||
    (omit.has('dev') && omit.has('optional') && flag(entry.meta, 'devOptional'))).map(entry => entry.path);
}

function bundled(lock) {
  return physical(lock).filter(entry => flag(entry.meta, 'inBundle')).map(entry => {
    let parent = entry.path;
    while (parent) {
      const index = parent.lastIndexOf('/node_modules/');
      parent = index < 0 ? '' : parent.slice(0, index);
      const record = lock.byPath.get(parent);
      if (record && !flag(record.meta, 'inBundle')) return { path: entry.path, owner: parent };
    }
    return { path: entry.path, owner: null };
  });
}

const binaryPackages = {
  'node_modules/suite': { version: '1.0.0', bin: { inspect: 'inspect.js' } },
  'node_modules/trace': { version: '2.0.0', bin: { inspect: 'bin/inspect' } },
  'node_modules/suite/node_modules/preview': { version: '3.0.0', bin: { inspect: 'cli.js' } },
};
const duplicateArtifacts = {
  'node_modules/codec': { version: '1.0.0', integrity: digest },
  'node_modules/web/node_modules/codec': { version: '1.0.0', integrity: digest },
};
const omitPackages = {
  'node_modules/linter': { version: '2.0.0', dev: true },
  'node_modules/image-native': { version: '1.2.3', optional: true },
  'node_modules/shared': { version: '1.0.0', devOptional: true },
};
const encoder = new TextEncoder();

export const packageLockTools = [
  report('inventory', 'List physical package installs', 'List installed names, recorded package identities, versions and locations from packages in npm lockfiles v2/v3. Link stubs and project records are excluded.',
    graph, lock => physical(lock).map(({ path, installName, name, version }) => ({ path, installName, name, version }))),

  report('version-spread', 'Find packages with multiple versions', 'Group physical installs by recorded package name and show the locations of each distinct known version.',
    graph, lock => grouped(physical(lock).filter(entry => entry.version !== null), entry => entry.name).flatMap(([name, entries]) => {
      const versions = grouped(entries, entry => entry.version);
      return versions.length > 1 ? [{ name, versions: versions.map(([version, items]) => ({ version, paths: paths(items) })) }] : [];
    })),

  report('local-links', 'Trace local package links', 'Resolve link records to their root-relative package entry. Links can represent workspaces or other local packages. Unindexed or indirect targets remain visible.',
    links, lock => lock.entries.filter(entry => entry.link).map(entry => {
      const path = linkTarget(entry);
      const target = lock.byPath.get(path);
      return { path: entry.path, target: path, status: !target ? 'unindexed' : target.link ? 'indirect link' : 'indexed',
        name: target?.name ?? null, version: target?.version ?? null };
    })),

  report('licenses', 'Count recorded license expressions', 'Group physical installs by their exact recorded license string or legacy license.type. Missing licenses form a separate group.',
    graph, lock => grouped(physical(lock), entry => license(entry.meta)).map(([expression, entries]) =>
      ({ expression, installs: entries.length, packages: unique(entries.map(entry => entry.name)) }))),

  report('install-scripts', 'Locate packages with install scripts', 'Locate package records marked hasInstallScript and show whether they are project, local-source or installed records. Script bodies are not available in this flag.',
    { ...links, 'node_modules/codec': { version: '1.2.0', hasInstallScript: true } }, lock =>
      lock.entries.filter(entry => !entry.link && flag(entry.meta, 'hasInstallScript')).map(({ path, name, version, installName }) =>
        ({ path, name, version, role: !path ? 'project' : installName ? 'installed' : 'local source' }))),

  report('platform', 'Check locked platform restrictions', 'Evaluate recorded os, cpu and libc allow/deny lists on physical installs for a target. Omitted libc yields an unknown result when needed.',
    { 'node_modules/image-linux': { optional: true, os: ['linux'], cpu: ['x64'], libc: ['glibc'] },
      'node_modules/image-mac': { optional: true, os: ['darwin'] } }, platformReport, param('Target platform JSON', '{"os":"linux","cpu":"x64","libc":"glibc"}')),

  report('integrity', 'Inspect recorded digest metadata', 'Check SHA-1/256/384/512 digest syntax and byte lengths on physical installs. SRI ?options must be nonempty printable ASCII. Missing or unsupported tokens are flagged. Verification needs the artifact bytes.',
    { 'node_modules/parser': { version: '2.0.0', integrity: digest }, 'node_modules/fixture': { version: '0.1.0' } },
    lock => physical(lock).map(integrityRow)),

  report('download-hosts', 'Group package downloads by host', 'Count physical package locations by the host and port of an explicit HTTP(S) resolved URL. Other sources and missing URLs are excluded.',
    { 'node_modules/parser': { resolved: 'https://registry.npmjs.org/parser/-/parser-2.0.0.tgz' },
      'node_modules/catalog': { resolved: 'https://packages.example.com:8443/catalog.tgz' } },
    lock => grouped(physical(lock), entry => fetchHost(entry.meta)).filter(([host]) => host !== null)
      .map(([host, entries]) => ({ host, installs: entries.length, packages: unique(entries.map(entry => entry.name)) }))),

  report('dependency-locations', 'Resolve a package’s declared dependencies', 'Look up each declaration from its owner using nearest ancestor node_modules in the lockfile, following a direct owner link. Reports recorded placements without checking semver.',
    graph, dependencyLookup, param('Owner location (. for project)', 'node_modules/app')),

  report('bin-conflicts', 'Find colliding executable names', 'Report command names claimed by multiple providers in the same node_modules/.bin directory. Includes indexed direct links and string or object bin declarations.',
    binaryPackages, binCollisions),

  report('node-engines', 'Map Node.js engine requirements', 'Group physical installs by their declared engines.node text. An unspecified constraint appears as null. Expressions stay in their original form.',
    { 'node_modules/parser': { engines: { node: '>=18' } }, 'node_modules/preview': { engines: { node: '>=22' } }, 'node_modules/fixture': {} },
    lock => grouped(physical(lock), entry => {
      const engines = entry.meta.engines;
      if (engines !== undefined && !object(engines)) fail('engines must be an object.');
      return optionalText(engines?.node, 'engines.node');
    }).map(([constraint, entries]) => ({ constraint, installs: entries.length, paths: paths(entries) }))),

  report('deprecations', 'Collect package deprecation notices', 'Extract nonempty recorded deprecation messages with the package name, installed version and exact location.',
    { 'node_modules/writer': { version: '1.0.0', deprecated: 'Upgrade to writer 2 for streaming support.' }, 'node_modules/router': { version: '3.0.0' } },
    lock => physical(lock).flatMap(({ path, name, version, meta }) => {
      const message = optionalText(meta.deprecated, 'deprecated');
      return message?.trim() ? [{ path, name, version, message }] : [];
    })),

  report('metadata-bytes', 'Rank lockfile metadata by byte cost', 'Measure compact UTF-8 JSON bytes for each packages entry value and return the largest N. Totals exclude the path keys, formatting and installed package contents.',
    graph, (lock, parameter) => {
      if (!/^(?:[1-9]\d?|100)$/.test(parameter.trim())) fail('Choose a top count from 1 to 100.');
      const rows = lock.entries.map(entry => ({ path: entry.path, bytes: encoder.encode(JSON.stringify(entry.meta)).length }));
      return { totalValueBytes: rows.reduce((n, row) => n + row.bytes, 0),
        largest: rows.sort((a, b) => b.bytes - a.bytes || order(a.path, b.path)).slice(0, Number(parameter)) };
    }, param('Largest entries (1–100)', '3')),

  tool('lockfile-snapshot-diff', 'Compare locked package snapshots', 'Compare before and after lockfiles by location for added and removed entries or changes to name, version, link flag, resolution, integrity and license.',
    JSON.stringify({ before: lock({ 'node_modules/codec': { version: '1.0.0', license: 'MIT' } }),
      after: lock({ 'node_modules/codec': { version: '2.0.0', license: 'ISC' } }) }, null, 2), snapshotDiff),

  report('omit-flags', 'Preview omitted install records', 'List physical packages whose recorded dev, optional or peer flags match the requested omissions. A devOptional-only record matches when both dev and optional are selected. This is a flag projection.',
    omitPackages, omitReport, param('Omit flags (comma-separated)', 'dev,optional')),

  report('repeated-artifacts', 'Identify repeated locked artifacts', 'Find physical copies with matching package name, version and exact, supported integrity string. This inventory does not determine whether peers allow deduplication.',
    duplicateArtifacts, lock => {
      const candidates = physical(lock).filter(entry => entry.version !== null && integrityRow(entry).status === 'recorded');
      return grouped(candidates, e => JSON.stringify([e.name, e.version, e.meta.integrity])).filter(([, entries]) => entries.length > 1)
        .map(([, entries]) => ({ name: entries[0].name, version: entries[0].version, integrity: entries[0].meta.integrity, paths: paths(entries) }));
    }),

  report('direct-consumers', 'Find consumers of a locked installation', 'Find owners whose declarations resolve to the selected install path or indexed link target, using nearest ancestor node_modules. Results include the declaration kind and requested spec.',
    graph, directConsumers, param('Selected package location', 'node_modules/app/node_modules/codec')),

  report('bundled-owners', 'Trace bundled packages to their container', 'Find physical entries marked inBundle and identify their nearest recorded non-bundled containing package. The empty owner path represents the project root.',
    { '': { name: 'orders' }, 'node_modules/kit': { version: '1.0.0' }, 'node_modules/kit/node_modules/codec': { version: '2.0.0', inBundle: true } }, bundled),
];
