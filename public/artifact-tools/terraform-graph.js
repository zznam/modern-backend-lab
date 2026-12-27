import { isObject } from './terraform-reader.js';

/** An address without its `[0]` and `["key"]` parts, which the configuration does not have. @param {string} address */
export const withoutKeys = address => address.replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, '');

/** Names used by an expression, including the ones in nested blocks. @returns {string[][]} */
function referenceLists(expression) {
  if (Array.isArray(expression)) return expression.flatMap(referenceLists);
  if (!isObject(expression)) return [];
  if (Array.isArray(expression.references)) return [expression.references.filter(item => typeof item === 'string')];
  return Object.values(expression).flatMap(referenceLists);
}

/**
 * Which resources use which, from the plan's configuration. Module inputs and outputs are followed.
 * Terraform leaves the definitions of locals out of the plan, so a use through a local cannot be seen.
 * @param {Record<string, any>} root
 */
export function dependents(root) {
  /** @type {Map<string, Set<string>>} */
  const users = new Map();
  const resources = new Set();
  const link = (used, user) => { if (!users.has(used)) users.set(used, new Set()); users.get(used)?.add(user); };
  /** @param {string} prefix @param {string[]} references @param {string} user */
  const use = (prefix, references, user) => {
    for (const reference of references) {
      const [, first, second, third] = /^([\w-]+)(?:\[[^\]]*\])?(?:\.([\w-]+)(?:\[[^\]]*\])?)?(?:\.([\w-]+))?/.exec(reference) ?? [];
      if (!second || ['local', 'each', 'count', 'path', 'terraform', 'self'].includes(first)) continue;
      if (first === 'var') link(`${prefix}var.${second}`, user);
      else if (first === 'module') {
        if (third) link(`${prefix}module.${second}.output.${third}`, user);
        // Terraform lists `module.net` after `module.net.id`. Alone, it means the whole module.
        else if (!references.some(other => other.startsWith(`module.${second}`) && /^[.[]./.test(other.slice(`module.${second}`.length)))) link(`${prefix}module.${second}.*`, user);
      } else link(prefix + (first === 'data' ? `data.${second}.${third}` : `${first}.${second}`), user);
    }
  };
  /** @param {any} module @param {string} prefix */
  const visit = (module, prefix) => {
    for (const resource of module?.resources ?? []) {
      const address = prefix + resource.address;
      resources.add(address);
      // Whoever uses a whole module uses each resource in it, and the modules in that one.
      const parts = prefix.split('.').slice(0, -1);
      for (let end = parts.length; end > 0; end -= 2) link(address, parts.slice(0, end).join('.') + '.*');
      if (prefix) link(prefix + 'depends_on', address);
      for (const block of [resource.expressions, resource.count_expression, resource.for_each_expression, resource.provisioners]) {
        for (const references of referenceLists(block)) use(prefix, references, address);
      }
      use(prefix, resource.depends_on ?? [], address);
    }
    for (const [name, output] of Object.entries(module?.outputs ?? {})) {
      for (const references of referenceLists(output?.expression)) use(prefix, references, `${prefix}output.${name}`);
      use(prefix, output?.depends_on ?? [], `${prefix}output.${name}`);
    }
    for (const [name, call] of Object.entries(module?.module_calls ?? {})) {
      const inner = `${prefix}module.${name}.`;
      // What a module waits for, the modules inside it wait for too.
      if (prefix) link(`${prefix}depends_on`, `${inner}depends_on`);
      for (const [input, expression] of Object.entries(call?.expressions ?? {})) {
        for (const references of referenceLists(expression)) use(prefix, references, `${inner}var.${input}`);
      }
      for (const block of [call?.count_expression, call?.for_each_expression]) for (const references of referenceLists(block)) use(prefix, references, `${inner}depends_on`);
      use(prefix, call?.depends_on ?? [], `${inner}depends_on`);
      visit(call?.module, inner);
    }
  };
  visit(root, '');
  /** Resources that use `address`, mapped to whether they name it themselves. @param {string} address */
  return address => {
    /** @type {Map<string, boolean>} */
    const found = new Map();
    const seen = new Set([address]);
    /** @type {[string, boolean][]} */
    const queue = [[address, true]];
    for (const [current, direct] of queue) for (const user of users.get(current) ?? []) {
      if (seen.has(user)) continue;
      seen.add(user);
      const isResource = resources.has(user);
      if (isResource) found.set(user, direct);
      queue.push([user, direct && !isResource]);
    }
    return found;
  };
}
