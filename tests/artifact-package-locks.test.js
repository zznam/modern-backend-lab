import { describe, expect, it } from 'vitest';
import { execute } from '../public/artifact-tools/model.js';
import { packageLockTools } from '../public/artifact-tools/package-locks.js';

const tools = new Map(packageLockTools.map(tool => [tool.id, tool]));
const run = (id, doc, parameter) => JSON.parse(execute(tools.get('lockfile-' + id), JSON.stringify(doc), parameter));
const lock = packages => ({ lockfileVersion: 2, packages, dependencies: { ignoredLegacyTree: { version: '0.0.1' } } });
const sha256 = 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=';
const fixture = lock({
  '': { name: 'root', dependencies: { app: '^1', codec: '^3', '@example/cli': '*' } },
  'node_modules/app': { version: '1.0.0', dependencies: { codec: '^2' }, peerDependencies: { theme: '^3' } },
  'node_modules/app/node_modules/codec': { version: '2.3.0', license: 'MIT' },
  'node_modules/codec': { version: '3.0.0', license: { type: 'ISC' } },
  'node_modules/old-codec': { name: 'codec', version: '2.3.0', license: 'MIT' },
  'packages/cli': { name: '@example/cli', version: '1.0.0', devDependencies: { codec: '^3' } },
  'node_modules/@example/cli': { resolved: 'packages/cli', link: true },
});

describe('npm package-lock reports', () => {
  it('publishes 18 distinct tools with executable standalone examples', () => {
    expect(tools.size).toBe(18);
    for (const entry of tools.values()) {
      expect(JSON.parse(execute(entry, entry.example, entry.parameter?.example))).toBeDefined();
    }
  });

  it('lists physical installs, preserving recorded npm alias names and ignoring project, local and link records', () => {
    expect(run('inventory', fixture)).toEqual([
      { path: 'node_modules/app', installName: 'app', name: 'app', version: '1.0.0' },
      { path: 'node_modules/app/node_modules/codec', installName: 'codec', name: 'codec', version: '2.3.0' },
      { path: 'node_modules/codec', installName: 'codec', name: 'codec', version: '3.0.0' },
      { path: 'node_modules/old-codec', installName: 'old-codec', name: 'codec', version: '2.3.0' },
    ]);
  });

  it('groups aliased names across known versions without counting duplicate versions as drift', () => {
    expect(run('version-spread', fixture)).toEqual([{ name: 'codec', versions: [
      { version: '2.3.0', paths: ['node_modules/app/node_modules/codec', 'node_modules/old-codec'] },
      { version: '3.0.0', paths: ['node_modules/codec'] },
    ] }]);
    expect(run('version-spread', lock({ 'node_modules/x': {}, 'node_modules/y/node_modules/x': { version: '1' } }))).toEqual([]);
  });

  it('resolves local links and reports missing and indirect targets', () => {
    expect(run('local-links', lock({ ...fixture.packages, 'node_modules/broken': { link: true, resolved: '../nope' },
      'node_modules/other': { link: true, resolved: 'file:node_modules/@example/cli' } }))).toEqual([
      { path: 'node_modules/@example/cli', target: 'packages/cli', status: 'indexed', name: '@example/cli', version: '1.0.0' },
      { path: 'node_modules/broken', target: '../nope', status: 'unindexed', name: null, version: null },
      { path: 'node_modules/other', target: 'node_modules/@example/cli', status: 'indirect link', name: '@example/cli', version: null },
    ]);
  });

  it('counts exact expressions, legacy license.type and unstated licenses', () => {
    expect(run('licenses', fixture)).toEqual([
      { expression: null, installs: 1, packages: ['app'] }, { expression: 'ISC', installs: 1, packages: ['codec'] },
      { expression: 'MIT', installs: 2, packages: ['codec'] },
    ]);
  });

  it('distinguishes project, local package and physical install script records', () => {
    expect(run('install-scripts', lock({
      '': { name: 'app', hasInstallScript: true }, 'packages/dashboard': { hasInstallScript: true },
      'node_modules/pkg': { hasInstallScript: true }, 'node_modules/dashboard': { link: true, hasInstallScript: true },
    })).map(row => [row.path, row.role])).toEqual([['', 'project'], ['node_modules/pkg', 'installed'], ['packages/dashboard', 'local source']]);
  });

  it('checks positive and negative lists, single any, and absent libc', () => {
    const packages = lock({
      'node_modules/a': { os: ['linux', '!linux'], libc: 'glibc', optional: true },
      'node_modules/b': { os: ['!darwin'], cpu: 'any', libc: 'musl' }, 'node_modules/c': { cpu: ['arm64'] },
    });
    expect(run('platform', packages, '{"os":"linux","cpu":"arm64"}')).toEqual([
      { path: 'node_modules/a', matches: false, optional: true, mismatch: ['os'], unknown: ['libc'] },
      { path: 'node_modules/b', matches: null, optional: false, mismatch: [], unknown: ['libc'] },
      { path: 'node_modules/c', matches: true, optional: false, mismatch: [], unknown: [] },
    ]);
    expect(run('platform', packages, '{"os":"linux","cpu":"x64","libc":"musl"}').map(row => row.matches)).toEqual([false, true, false]);
  });

  it('identifies missing, wrong-length, mixed and recognizable digest records', () => {
    const result = run('integrity', lock({
      'node_modules/a': { integrity: sha256 }, 'node_modules/b': { integrity: 'sha256-YQ==' },
      'node_modules/c': {}, 'node_modules/d': { integrity: sha256 + ' other-YQ==' },
    }));
    expect(result.map(row => [row.status, row.algorithms])).toEqual([
      ['recorded', ['sha256']], ['unrecognized token', []], ['missing', []], ['unrecognized token', ['sha256']],
    ]);
  });

  it('validates digest bytes separately from SRI option segments', () => {
    const sha512 = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
    const metadata = [sha512 + '?artifact', sha256 + '?tag=one?type:tar', sha256 + '?', sha256 + '??kind',
      sha256 + '?tag?', sha256 + '?café', sha256 + '?a\u007fb', 'sha512-YQ==?artifact', 'sha256-bad===?kind',
      sha256 + '?kind ' + sha512 + '??type'];
    const packages = Object.fromEntries(metadata.map((integrity, index) => ['node_modules/p' + index, { integrity }]));
    const rows = run('integrity', lock(packages));
    expect(rows.map(row => [row.status, row.algorithms])).toEqual([
      ['recorded', ['sha512']], ['recorded', ['sha256']], ['unrecognized token', []], ['unrecognized token', []],
      ['unrecognized token', []], ['unrecognized token', []], ['unrecognized token', []], ['unrecognized token', []],
      ['unrecognized token', []], ['unrecognized token', ['sha256']],
    ]);
  });

  it('counts HTTP(S) resolved hosts and excludes other locator types and credentials', () => {
    expect(run('download-hosts', lock({
      'node_modules/a': { resolved: 'https://account:secret@pkgs.example:8080/a.tgz?private=1' },
      'node_modules/b': { resolved: 'http://PKGS.example:8080/b' },
      'node_modules/c': { resolved: 'git+ssh://git.example/project' }, 'node_modules/d': {},
    }))).toEqual([{ host: 'pkgs.example:8080', installs: 2, packages: ['a', 'b'] }]);
    expect(() => run('download-hosts', lock({ 'node_modules/a': { resolved: 'https://:bad' } }))).toThrow(/Malformed/);
  });

  it('resolves nearest physical and linked targets and leaves absent declarations visible', () => {
    expect(run('dependency-locations', fixture, 'node_modules/app')).toEqual([
      { kind: 'dependencies', name: 'codec', spec: '^2', installedPath: 'node_modules/app/node_modules/codec', targetPath: 'node_modules/app/node_modules/codec', version: '2.3.0' },
      { kind: 'peerDependencies', name: 'theme', spec: '^3', installedPath: null, targetPath: null, version: null },
    ]);
    expect(run('dependency-locations', fixture, 'node_modules/@example/cli')).toEqual([
      { kind: 'devDependencies', name: 'codec', spec: '^3', installedPath: 'node_modules/codec', targetPath: 'node_modules/codec', version: '3.0.0' },
    ]);
    expect(run('dependency-locations', fixture, '.')[0]).toMatchObject({ name: '@example/cli', targetPath: 'packages/cli' });
    expect(run('dependency-locations', lock({ '../project': { dependencies: { foo: '1' } }, '../../node_modules/foo': { version: '1' } }), '../project')[0])
      .toMatchObject({ installedPath: '../../node_modules/foo' });
  });

  it('finds bin conflicts including linked scoped string bins while honoring nested .bin directories', () => {
    expect(run('bin-conflicts', lock({
      ...fixture.packages, 'packages/cli': { name: '@example/cli', bin: './main.js' }, 'node_modules/diagnostics': { bin: { cli: 'bin/inspect' } },
      'node_modules/app/node_modules/check': { bin: { cli: 'bin/check' } },
    }))).toEqual([{ location: 'node_modules/.bin/cli', providers: [
      { provider: 'node_modules/@example/cli', executable: './main.js' }, { provider: 'node_modules/diagnostics', executable: 'bin/inspect' },
    ] }]);
  });

  it('groups exact constraints and collects location-specific deprecation messages', () => {
    const packages = lock({
      'node_modules/a': { engines: { node: '>=20 || ^18.18' }, deprecated: 'Use b instead.' },
      'node_modules/b': { engines: { npm: '>8' }, deprecated: '' },
    });
    expect(run('node-engines', packages)).toEqual([
      { constraint: null, installs: 1, paths: ['node_modules/b'] }, { constraint: '>=20 || ^18.18', installs: 1, paths: ['node_modules/a'] },
    ]);
    expect(run('deprecations', packages)).toEqual([{ path: 'node_modules/a', name: 'a', version: null, message: 'Use b instead.' }]);
  });

  it('measures compact UTF-8 metadata bytes, excludes keys, and ranks with deterministic ties', () => {
    const value = { name: 'café' };
    const bytes = Buffer.byteLength(JSON.stringify(value));
    expect(run('metadata-bytes', lock({ 'path/a': {}, 'path/b': {}, 'path/c': value }), '2')).toEqual({
      totalValueBytes: bytes + 4, largest: [{ path: 'path/c', bytes }, { path: 'path/a', bytes: 2 }],
    });
    expect(() => run('metadata-bytes', fixture, '1.5')).toThrow(/top count/);
  });

  it('compares shared snapshot locations, additions and removals without reacting to metadata key order', () => {
    const before = lock({ 'node_modules/a': { version: '1', license: 'ISC', resolved: 'file:x' }, 'node_modules/b': {} });
    const after = { ...lock({ 'node_modules/a': { resolved: 'file:y', version: '2', license: 'MIT' }, 'node_modules/c': {} }), lockfileVersion: 3 };
    expect(run('snapshot-diff', { before, after })).toEqual([
      { path: 'node_modules/a', change: 'changed', fields: [
        { field: 'version', before: '1', after: '2' }, { field: 'resolved', before: 'file:x', after: 'file:y' },
        { field: 'license', before: 'ISC', after: 'MIT' },
      ] },
      { path: 'node_modules/b', change: 'removed', metadata: { name: 'b', version: null, link: false, resolved: null, integrity: null, license: null } },
      { path: 'node_modules/c', change: 'added', metadata: { name: 'c', version: null, link: false, resolved: null, integrity: null, license: null } },
    ]);
    expect(run('snapshot-diff', { before, after: before })).toEqual([]);
  });

  it('handles devOptional as requiring both omit flags and keeps independent peer flags', () => {
    const packages = lock({ 'node_modules/a': { dev: true }, 'node_modules/b': { devOptional: true },
      'node_modules/c': { optional: true }, 'node_modules/d': { peer: true } });
    expect(run('omit-flags', packages, 'dev')).toEqual(['node_modules/a']);
    expect(run('omit-flags', packages, 'dev, optional')).toEqual(['node_modules/a', 'node_modules/b', 'node_modules/c']);
    expect(run('omit-flags', packages, 'peer')).toEqual(['node_modules/d']);
  });

  it('reports repeated matching identities only with supported integrity metadata', () => {
    const item = { version: '1.2', integrity: sha256 };
    expect(run('repeated-artifacts', lock({
      'node_modules/parser': item, 'node_modules/app/node_modules/parser': item, 'node_modules/alias': { ...item, name: 'parser' },
      'node_modules/other': item, 'node_modules/local/node_modules/parser': { version: '1.2' }, 'node_modules/unverified/node_modules/parser': { version: '1.2', integrity: 'bogus' },
    }))).toEqual([{ name: 'parser', version: '1.2', integrity: sha256,
      paths: ['node_modules/alias', 'node_modules/app/node_modules/parser', 'node_modules/parser'] }]);
  });

  it('returns location-specific direct consumers, including those addressing a selected workspace target', () => {
    expect(run('direct-consumers', fixture, 'node_modules/codec')).toEqual([
      { owner: '', name: 'codec', spec: '^3', kind: 'dependencies' }, { owner: 'packages/cli', name: 'codec', spec: '^3', kind: 'devDependencies' },
    ]);
    expect(run('direct-consumers', fixture, 'packages/cli')).toEqual([{ owner: '', name: '@example/cli', spec: '*', kind: 'dependencies' }]);
  });

  it('identifies outer owners across nested bundled entries and keeps missing owner metadata explicit', () => {
    const paths = { 'node_modules/kit': {}, 'node_modules/kit/node_modules/a': { inBundle: true },
      'node_modules/kit/node_modules/a/node_modules/b': { inBundle: true }, 'node_modules/c': { inBundle: true } };
    expect(run('bundled-owners', lock(paths)).map(row => row.owner)).toEqual([null, 'node_modules/kit', 'node_modules/kit']);
    expect(run('bundled-owners', lock({ ...paths, '': {} }))[0].owner).toBe('');
  });

  it('validates lockfile versions, parameter schemas, path shapes and relevant field types', () => {
    for (const doc of [{ lockfileVersion: 1, packages: {} }, { lockfileVersion: 3 }, lock({ bad: [] }), lock({ '/abs': {} }),
      lock({ './x': {} }), lock({ 'x/../y': {} }), lock({ 'C:/x': {} }), lock({ x: { link: 'yes' } })]) {
      expect(() => run('inventory', doc)).toThrow();
    }
    expect(() => run('dependency-locations', fixture, 'absent')).toThrow(/absent/);
    expect(() => run('platform', fixture, '{"os":"linux"}')).toThrow(/os and cpu/);
    expect(() => run('bin-conflicts', lock({ 'node_modules/x': { bin: { 'bad/name': 'x' } } }))).toThrow(/filenames/);
    expect(() => run('omit-flags', fixture, 'all')).toThrow(/flags/);
    expect(() => run('snapshot-diff', { after: fixture })).toThrow(/lockfileVersion/);
    expect(() => run('licenses', lock({ 'node_modules/x': { license: 123 } }))).toThrow(/license/);
    expect(() => run('node-engines', lock({ 'node_modules/x': { engines: '>=10' } }))).toThrow(/engines/);
  });

  it('resolves prototype-like package names using only recorded declarations and paths', () => {
    const packages = JSON.parse('{"":{"dependencies":{"__proto__":"*","constructor":"*"}},"node_modules/__proto__":{"version":"1"}}');
    expect(run('dependency-locations', lock(packages), '.').map(row => [row.name, row.version])).toEqual([['__proto__', '1'], ['constructor', null]]);
  });
});
