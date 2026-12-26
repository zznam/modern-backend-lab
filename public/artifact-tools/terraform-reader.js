import { fail, parseJson } from './model.js';

const SECRET = '(sensitive)';
const UNKNOWN = '(known after apply)';

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @param {string} label @returns {Record<string, any>} */
function object(value, label) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) fail(`${label} must be a JSON object.`);
  return value;
}
/** @param {unknown} value @param {string} label @returns {Record<string, any>[]} */
function list(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(isObject)) fail(`${label} must be an array of objects.`);
  return value;
}

/** Terraform marks sensitive and unknown values with a copy of the value's shape that has `true` in those places. */
const marked = mark => mark === true || (Boolean(mark) && typeof mark === 'object' && Object.values(mark).some(marked));

/** The strings and numbers under a mark. */
function markedValues(value, mark, found) {
  if (mark !== true && !marked(mark)) return;
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) markedValues(item, mark === true || mark[key], found);
  } else if (mark === true && (typeof value === 'string' || typeof value === 'number')) found.add(value);
}

/**
 * Hides the plan's sensitive values. Marks are not enough: a provider can return a password again
 * inside an unmarked attribute, such as a connection string, so text that contains one is hidden too.
 * @param {Set<string | number>} secrets
 */
function concealer(secrets) {
  const long = new Set();
  for (const secret of secrets) {
    const text = String(secret);
    if (text.trim().length < 4) continue;
    long.add(text).add(JSON.stringify(text).slice(1, -1));
  }
  const parts = [...long];
  const hidden = value => secrets.has(value) && (typeof value === 'string' ? value !== '' : Math.abs(value) >= 1000)
    || parts.some(part => String(value).includes(part));
  /** @param {any} value @param {any} [mark] @param {any} [unknown] */
  const conceal = (value, mark, unknown) => {
    if (mark === true) return SECRET;
    if (unknown === true) return UNKNOWN;
    if (Array.isArray(value)) {
      // Items of a set can be in another order in its marks, so one marked item hides the whole list.
      if (marked(mark)) return SECRET;
      return value.map((item, index) => conceal(item, false, unknown?.[index]));
    }
    // Terraform leaves an unknown attribute out of the value, and marks it.
    if (isObject(value) || isObject(unknown) && marked(unknown)) {
      const keys = new Set([...Object.keys(value ?? {}), ...Object.keys(unknown ?? {}).filter(key => marked(unknown[key]))]);
      return Object.fromEntries([...keys].map(key => [hidden(key) ? SECRET : key, conceal(value?.[key], mark?.[key], unknown?.[key])]));
    }
    return typeof value === 'string' || typeof value === 'number' ? hidden(value) ? SECRET : value : value ?? null;
  };
  return conceal;
}

const actionNames = new Map([
  ['no-op', 'no change'], ['create', 'create'], ['read', 'read'], ['update', 'update'], ['delete', 'destroy'], ['forget', 'forget'],
  ['delete,create', 'replace'], ['create,delete', 'replace'], ['create,forget', 'create and forget'],
]);
/** @param {Record<string, any>} change */
function actionOf(change) {
  const key = Array.isArray(change.actions) ? change.actions.join() : '';
  return actionNames.get(key) ?? fail(`Unknown change actions [${key.slice(0, 60)}].`);
}

/** Attribute path in the form Terraform prints it, such as `ingress[0].cidr_blocks`. @param {(string | number)[]} path */
export const pathText = path => path.reduce((text, part) => typeof part === 'number' ? `${text}[${part}]`
  : /^[\w-]+$/.test(part) ? text ? `${text}.${part}` : part : `${text}[${JSON.stringify(part)}]`, '').toString();

/** Every place with a mark. @returns {string[]} */
export function markedPaths(mark, path = []) {
  if (mark === true) return [pathText(path) || '(whole value)'];
  if (!mark || typeof mark !== 'object') return [];
  return Object.entries(mark).flatMap(([key, item]) => markedPaths(item, [...path, Array.isArray(mark) ? Number(key) : key]));
}

const same = (a, b) => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
};

/**
 * What differs between two values, with sensitive ones hidden. A value counts as sensitive when either side says so.
 * @param {ReturnType<typeof concealer>} conceal
 * @param {{value: any, mark?: any}} before
 * @param {{value: any, mark?: any, unknown?: any}} after
 * @param {(string | number)[]} [path]
 * @returns {{path: string, before: any, after: any}[]}
 */
export function differences(conceal, before, after, path = []) {
  if (!marked(after.unknown) && same(before.value ?? null, after.value ?? null)) return [];
  const mark = before.mark === true || after.mark === true;
  if (!mark && (isObject(before.value) || path.length === 0) && (isObject(after.value) || path.length === 0)) {
    const [left, right] = [before.value ?? {}, after.value ?? {}];
    const unknown = isObject(after.unknown) ? after.unknown : {};
    const keys = new Set([...Object.keys(left), ...Object.keys(right), ...Object.keys(unknown).filter(key => marked(unknown[key]))]);
    return [...keys].sort().flatMap(key => differences(conceal, { value: left[key], mark: before.mark?.[key] },
      { value: right[key], mark: after.mark?.[key], unknown: unknown[key] }, [...path, conceal(key)]));
  }
  const both = mark || marked(before.mark) || marked(after.mark);
  return [{ path: pathText(path), before: both ? SECRET : conceal(before.value), after: both ? SECRET : conceal(after.value, false, after.unknown) }];
}

/** @param {Record<string, any>} raw @param {string} label */
function readChange(raw, label) {
  const address = typeof raw.address === 'string' && raw.address ? raw.address : fail(`${label} needs an address.`);
  if (!isObject(raw.change)) fail(`${label} ${address} needs a change.`);
  const change = /** @type {Record<string, any>} */ (raw.change);
  const mode = raw.mode === 'data' ? 'data' : 'managed';
  return {
    address: raw.deposed ? `${address} (deposed ${String(raw.deposed)})` : address,
    /** @type {string} */ module: raw.module_address ?? '',
    mode, type: String(raw.type ?? ''), name: String(raw.name ?? ''), provider: String(raw.provider_name ?? 'unknown'),
    /** @type {string | null} */ previousAddress: raw.previous_address ?? null,
    action: actionOf(change), createFirst: change.actions[0] === 'create' && change.actions[1] === 'delete',
    reason: explain(raw.action_reason), change,
  };
}

const reasons = {
  replace_because_tainted: 'an earlier apply left it tainted',
  replace_because_cannot_update: 'the provider cannot change this attribute in place',
  replace_by_request: 'the plan was made with -replace',
  replace_by_triggers: 'replace_triggered_by names something that changes',
  delete_because_no_resource_config: 'its resource block is gone from the configuration',
  delete_because_no_module: 'its module is gone from the configuration',
  delete_because_wrong_repetition: 'the block switched between count, for_each and neither',
  delete_because_count_index: 'its index is outside the new count',
  delete_because_each_key: 'its key is gone from for_each',
  delete_because_no_move_target: 'a moved block points to an address that is not configured',
  read_because_config_unknown: 'its arguments are known only after apply',
  read_because_dependency_pending: 'something it depends on changes first',
  read_because_check_nested: 'it belongs to a check block',
};
/** @returns {string | null} */
function explain(reason) {
  if (reason === undefined || reason === null) return null;
  return reasons[reason] ?? String(reason);
}

/** @param {unknown} value */
function plan(value) {
  if (!isObject(value) || typeof value.format_version !== 'string') fail('Paste the output of `terraform show -json <plan file>`.');
  const raw = /** @type {Record<string, any>} */ (value);
  if (!/^[01]\./.test(raw.format_version)) fail('This plan uses a newer JSON format. Versions 0 and 1 are supported.');
  if (raw.values !== undefined && raw.resource_changes === undefined && raw.planned_values === undefined) fail('This is a state, not a plan. Run `terraform show -json` on a saved plan file.');
  const configuration = object(object(raw.configuration, 'configuration').root_module, 'configuration.root_module');
  const resources = list(raw.resource_changes, 'resource_changes').map(item => readChange(item, 'Resource change'));
  const drift = list(raw.resource_drift, 'resource_drift').map(item => readChange(item, 'Resource drift'));
  const outputs = Object.entries(object(raw.output_changes, 'output_changes')).map(([name, change]) => {
    const item = object(change, `Output ${name}`);
    const sensitive = marked(item.before_sensitive) || marked(item.after_sensitive) || object(configuration.outputs, 'outputs')[name]?.sensitive === true;
    return { name, action: actionOf(item), sensitive, change: sensitive ? { ...item, before_sensitive: true, after_sensitive: true } : item };
  });
  const declared = object(configuration.variables, 'variables');
  const variables = Object.entries(object(raw.variables, 'variables')).map(([name, item]) => ({
    // Only the configuration says which variables are sensitive. Without it, assume that all are.
    name, value: item?.value, sensitive: !isObject(declared[name]) || declared[name].sensitive === true, described: isObject(declared[name]),
  }));

  /** @type {Set<string | number>} */
  const secrets = new Set();
  for (const { change } of [...resources, ...drift, ...outputs]) {
    markedValues(change.before, change.before_sensitive, secrets);
    markedValues(change.after, change.after_sensitive, secrets);
  }
  for (const variable of variables) if (variable.sensitive && variable.described) markedValues(variable.value, true, secrets);
  const collect = (/** @type {any} */ values) => {
    for (const output of Object.values(object(values?.outputs, 'outputs'))) markedValues(output?.value, output?.sensitive === true, secrets);
    const visit = module => {
      for (const resource of list(module?.resources, 'Module resources')) markedValues(resource.values, resource.sensitive_values, secrets);
      for (const child of list(module?.child_modules, 'Child modules')) visit(child);
    };
    visit(values?.root_module);
  };
  collect(raw.planned_values);
  collect(raw.prior_state?.values);
  return { raw, configuration, resources, drift, outputs, variables, secrets, conceal: concealer(secrets) };
}
/** @typedef {ReturnType<typeof plan>} Plan */
/** @typedef {ReturnType<typeof readChange>} Change */

function parse(source) {
  // The parser's own message quotes the text around the error, and that text can be a password.
  try { return parseJson(source); }
  catch (error) { return fail(error.message.startsWith('Invalid JSON.') ? 'Invalid JSON. Paste the whole output of `terraform show -json <plan file>`.' : error.message); }
}
/** @param {string} source */
export const readPlan = source => plan(parse(source));
/** @param {string} source */
export function readTwoPlans(source) {
  const value = parse(source);
  if (!isObject(value) || !isObject(value.before) || !isObject(value.after)) fail('Use an object with two plans: {"before": <plan>, "after": <plan>}.');
  const [before, after] = [plan(value.before), plan(value.after)];
  // A value that only one plan marks is hidden in both.
  return { before, after, conceal: concealer(new Set([...before.secrets, ...after.secrets])) };
}

/** The attributes that a change touches. @param {Plan} source @param {Change | Plan['outputs'][number]} item */
export function attributes({ conceal }, { change }) {
  return differences(conceal, { value: change.before, mark: change.before_sensitive },
    { value: change.after, mark: change.after_sensitive, unknown: change.after_unknown });
}
/** One side of a change with sensitive values hidden. @param {Plan} source @param {Change} item @param {'before' | 'after'} side */
export function visible({ conceal }, { change }, side) {
  const other = side === 'before' ? change.after_sensitive : change.before_sensitive;
  if (other === true) return SECRET;
  const mark = change[side + '_sensitive'];
  // Either side's mark hides an attribute on both.
  const merged = mark === true || !isObject(other) ? mark
    : { ...(isObject(mark) ? mark : {}), ...Object.fromEntries(Object.entries(other).filter(([, item]) => marked(item)).map(([key]) => [key, true])) };
  return conceal(change[side], merged, side === 'after' ? change.after_unknown : undefined);
}
