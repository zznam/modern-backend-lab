// Small, complete package maps make each example easy to edit in the browser.
export const lock = packages => ({ name: 'orders', lockfileVersion: 3, packages });
export const sample = packages => JSON.stringify(lock(packages), null, 2);
export const digest = 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=';
export const graph = {
  '': { name: 'orders', dependencies: { app: '^1.0.0', codec: '^2.0.0' } },
  'node_modules/app': { version: '1.1.0', dependencies: { codec: '^1.0.0' } },
  'node_modules/app/node_modules/codec': { version: '1.9.0', license: 'MIT' },
  'node_modules/codec': { version: '2.2.0', license: 'ISC' },
};
export const links = {
  '': { name: 'orders', workspaces: ['packages/*'] },
  'packages/web': { name: '@orders/web', version: '1.2.0' },
  'node_modules/@orders/web': { resolved: 'packages/web', link: true },
};
