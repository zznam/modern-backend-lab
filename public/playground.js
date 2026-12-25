import { sharedSteps, stateDifferences } from './state-diff.js';
import { decodeTimeline, encodeTimeline } from './timeline-link.js';

const get = id => document.getElementById(id);
function node(tag, text, className) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}
let labs = [];
let maxSteps;
let lab;
let commands = [];
let steps = [];
let position = 0;
let request;
let needsRestore = false;
// A second timeline to compare with: its commands and latest state.
let other = null;
// Entries hold commands and the inspected step, never every state snapshot of a timeline.
const past = [];
const future = [];
function checkpoint() {
  if (needsRestore) return;
  past.push({ commands, position, other });
  if (past.length > 20) past.shift();
  future.length = 0;
}
function travel(from, to, label) {
  const target = from.at(-1);
  if (!target || request || needsRestore) return;
  run(target.commands, label, () => {
    // Commit the move only after the server validates and replays the target.
    to.push({ commands, position, other });
    from.pop();
    other = target.other;
    return target.position;
  });
}

function directory() {
  const query = get('search').value.toLowerCase().trim();
  const matches = labs.filter(item => [item.title, item.area, item.description, ...item.actions.map(a => a.title + ' ' + a.description)]
    .join(' ').toLowerCase().includes(query));
  get('matches').textContent = matches.length ? `${matches.length} of ${labs.length} simulators` : 'No matching simulators.';
  get('groups').replaceChildren();
  for (const area of new Set(matches.map(item => item.area))) {
    const group = node('section', '', 'group');
    group.append(node('h2', area));
    const cards = node('div', '', 'cards');
    for (const item of matches.filter(item => item.area === area)) {
      const link = node('a', '', 'card');
      link.href = '#' + item.id;
      link.append(node('h3', item.title), node('p', item.description));
      cards.append(link);
    }
    group.append(cards);
    get('groups').append(group);
  }
}

function currentAction() {
  return lab.actions.find(action => action.id === get('operation').value);
}
function fields() {
  const operation = currentAction();
  get('operation-description').textContent = operation.description;
  get('arguments').replaceChildren(...operation.fields.map(field => {
    const row = node('div', '');
    const control = document.createElement(field.type === 'choice' ? 'select' : 'input');
    if (field.type === 'choice') {
      for (const choice of field.choices) control.add(new Option(choice, choice));
    } else if (field.type === 'integer') {
      control.type = 'number'; control.min = field.min; control.max = field.max; control.step = '1';
    } else {
      control.type = 'text'; control.maxLength = field.maxLength;
    }
    control.id = 'arg-' + field.key;
    control.required = true;
    control.value = field.default;
    const label = node('label', field.label);
    label.htmlFor = control.id;
    row.append(label, control);
    return row;
  }));
}

function controls() {
  const busy = !!request;
  get('undo').disabled = busy || needsRestore || !past.length;
  get('redo').disabled = busy || needsRestore || !future.length;
  get('editor').disabled = busy || needsRestore || position !== steps.length || steps.length >= maxSteps;
  get('example').disabled = busy || needsRestore;
  get('import').disabled = busy;
  get('export').disabled = busy || !steps.length;
  get('share').disabled = busy || needsRestore || !steps.length;
  get('restart').disabled = busy || (!commands.length && !needsRestore);
  get('step').disabled = busy || needsRestore;
  get('rewind').disabled = busy;
  get('rewind').hidden = position === steps.length;
  get('branch').hidden = position === steps.length;
  get('branch').disabled = busy || needsRestore;
  get('switch-branch').disabled = get('discard-branch').disabled = busy || needsRestore;
  get('export-step').hidden = position === steps.length;
  get('export-step').disabled = busy || needsRestore;
  get('retry').hidden = !needsRestore || busy;
  get('challenge-start').disabled = busy || needsRestore;
  get('challenge-check').disabled = busy || needsRestore || !steps.length;
}
function stateAt(index) { return index ? steps[index - 1].state : lab.initialState; }
function inspect() {
  const state = stateAt(position);
  const step = steps[position - 1];
  get('observation').textContent = step?.observation || 'Initial state. Choose an operation or run the guided example.';
  get('state').textContent = JSON.stringify(state, null, 2);
  const violations = step?.violations ?? [];
  get('violations').hidden = !violations.length;
  get('violations').textContent = violations.length ? `This step broke a rule: ${violations.join('; ')}.` : '';
  get('changes').hidden = !step;
  get('inputs').hidden = !step || !Object.keys(step.args).length;
  if (step) {
    const operation = lab.actions.find(a => a.id === step.action);
    get('step-inputs').replaceChildren(...operation.fields.flatMap(field =>
      [node('dt', field.label), node('dd', String(step.args[field.key]))]));
    const before = stateAt(position - 1);
    const list = node('dl', '');
    for (const key of new Set([...Object.keys(before), ...Object.keys(state)])) {
      const prior = JSON.stringify(before[key]);
      const next = JSON.stringify(state[key]);
      if (prior !== next) list.append(node('dt', key), node('dd', 'Before · ' + (prior ?? '(absent)')), node('dd', 'After · ' + (next ?? '(absent)')));
    }
    get('diff').replaceChildren(list.childElementCount ? list : node('p', 'This operation observed the existing state.'));
  }
  controls();
}
const MAX_DIFFERENCES = 100;
function compareBranches() {
  get('branches').hidden = !other;
  if (!other) return;
  get('branch-table').hidden = !other.state;
  if (!other.state) {
    get('branch-summary').textContent = 'Replaying the other timeline…';
    return;
  }
  const names = new Map(lab.actions.map(a => [a.id, a.title]));
  const shared = sharedSteps(commands, other.commands);
  const next = list => list[shared] ? names.get(list[shared].action) : 'no further step';
  const differences = stateDifferences(stateAt(steps.length), other.state);
  get('branch-summary').textContent = `Both timelines share ${shared} ${shared === 1 ? 'step' : 'steps'}. `
    + `Then this one has ${next(commands)}, and the other has ${next(other.commands)}. `
    + (differences.length > MAX_DIFFERENCES ? `Showing ${MAX_DIFFERENCES} of ${differences.length} differences.`
      : differences.length ? '' : 'Their latest states are the same.');
  get('branch-table').hidden = !differences.length;
  get('branch-differences').replaceChildren(...differences.slice(0, MAX_DIFFERENCES).map(({ path, left, right }) => {
    const row = node('tr', '');
    const heading = node('th', path);
    heading.scope = 'row';
    row.append(heading, node('td', left ?? '(absent)'), node('td', right ?? '(absent)'));
    return row;
  }));
}
function timeline() {
  const names = new Map(lab.actions.map(a => [a.id, a.title]));
  const options = steps.map((step, index) => new Option(`${index + 1}. ${names.get(step.action)}${step.violations ? ' (rule broken)' : ''}`, index + 1));
  get('step').replaceChildren(new Option('0. Initial state', 0), ...options);
  get('step').value = position;
  inspect();
  compareBranches();
}

const storageKey = () => 'backend-playground-v1:' + lab.id;
const otherKey = () => 'backend-playground-other-v1:' + lab.id;
function save() {
  try {
    if (commands.length) sessionStorage.setItem(storageKey(), JSON.stringify(commands));
    else sessionStorage.removeItem(storageKey());
    if (other) sessionStorage.setItem(otherKey(), JSON.stringify(other.commands));
    else sessionStorage.removeItem(otherKey());
    get('save-note').textContent = 'This tab keeps your timeline when you reload.';
  } catch {
    get('save-note').textContent = 'Tab storage is unavailable. This timeline is kept in memory.';
  }
}
async function replayCommands(list, signal) {
  const response = await fetch('/api/playground/' + lab.id + '/replay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), body: JSON.stringify({ commands: list }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Replay failed. Try again.');
  return result;
}
function hints(shown) {
  const { hints: all } = lab.challenge;
  get('challenge-hints').replaceChildren(...all.slice(0, shown).map(text => node('li', text)));
  get('challenge-hint').hidden = shown >= all.length;
}
async function checkSolution() {
  const opened = lab;
  const checked = commands;
  get('challenge-check').disabled = true;
  get('challenge-result').textContent = 'Checking…';
  let message;
  try {
    const response = await fetch('/api/playground/' + lab.id + '/challenge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ commands }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The check failed. Try again.');
    const used = `${result.steps} of ${result.maxSteps} steps`;
    message = result.solved ? `Solved with ${used}.`
      : result.reached ? `You reached the goal, but used ${used}. Try a shorter way.` : `Not solved yet. You used ${used}.`;
  } catch (error) {
    message = error.name === 'TimeoutError' ? 'The check timed out. Try again.' : error.message;
  }
  // The learner may have moved on while the server was checking.
  if (lab === opened && commands === checked) get('challenge-result').textContent = message;
  if (lab) controls();
}
async function run(commandSource, verb = 'Ran', commit = checkpoint) {
  const controller = new AbortController();
  request = controller;
  controls();
  get('status').textContent = 'Replaying operations…';
  try {
    const next = await commandSource;
    if (controller.signal.aborted) return;
    const result = await replayCommands(next, controller.signal);
    if (controller.signal.aborted) return;
    const restoredPosition = commit();
    commands = next;
    steps = result.steps;
    position = restoredPosition ?? steps.length;
    needsRestore = false;
    save();
    timeline();
    get('challenge-result').textContent = '';
    get('manual-link').hidden = true;
    get('status').textContent = `${verb} ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}.`
      + (steps.length === maxSteps ? ' Timeline limit reached. Continue from an earlier step or start over.' : '');
  } catch (error) {
    if (!controller.signal.aborted) get('status').textContent = error.name === 'TimeoutError'
      ? 'Replay timed out. Your timeline is safe to retry.' : error.message;
  } finally {
    if (request === controller) { request = undefined; controls(); }
  }
}
function restore() {
  let saved;
  let savedOther;
  try {
    savedOther = sessionStorage.getItem(otherKey());
    // Branching from the initial state leaves this timeline empty, but not the other one.
    saved = sessionStorage.getItem(storageKey()) ?? (savedOther && '[]');
  } catch { get('save-note').textContent = 'Tab storage is unavailable.'; }
  if (!saved) return;
  needsRestore = true;
  let parsed;
  let parsedOther;
  try {
    [parsed, parsedOther] = [saved, savedOther ?? '[]'].map(text => JSON.parse(text));
    if (![parsed, parsedOther].every(list => Array.isArray(list) && list.length <= maxSteps)) throw new Error();
  } catch {
    get('status').textContent = 'The saved timeline is unreadable. Start over to clear it.';
    controls();
    return;
  }
  return run(parsed, 'Restored', () => {
    if (parsedOther.length) restoreOther(parsedOther);
  });
}
/** Replays the other timeline, whose state is needed only for the comparison. */
async function restoreOther(list) {
  const opened = lab;
  // Hold the commands at once, so an edit made meanwhile cannot drop them from storage.
  other = { commands: list, state: null };
  try {
    const result = await replayCommands(list, AbortSignal.timeout(15000));
    if (lab !== opened || other?.commands !== list) return;
    other.state = result.state;
    compareBranches();
  } catch {
    if (lab === opened) get('branch-summary').textContent = 'The other timeline could not be replayed. Switch to it to try again.';
  }
}
/** Opens a shared timeline on top of the saved one, so Undo returns to it. */
async function openShared(payload) {
  const opened = lab;
  // Reloading should restore the learner's latest timeline, not open the link again.
  history.replaceState(null, '', '#' + lab.id);
  await restore();
  if (lab !== opened || request) return;
  if (needsRestore) {
    get('status').textContent += ' Then open the shared link again.';
    return;
  }
  await run(decodeTimeline(payload, maxSteps), 'Opened a shared timeline with');
}
function navigate(focus) {
  request?.abort();
  request = undefined;
  past.length = future.length = 0;
  const [id, query] = location.hash.slice(1).split('?');
  const shared = new URLSearchParams(query).get('timeline');
  lab = labs.find(item => item.id === id);
  get('directory').hidden = !!lab;
  get('lab').hidden = !lab;
  document.title = (lab ? lab.title + ' · ' : '') + 'Systems playground · Backend Lab';
  if (lab) {
    commands = []; steps = []; position = 0; needsRestore = false; other = null;
    get('area').textContent = lab.area;
    get('lab-title').textContent = lab.title;
    get('description').textContent = lab.description;
    get('status').textContent = '';
    get('save-note').textContent = 'This tab keeps your timeline when you reload.';
    get('operation').replaceChildren(...lab.actions.map(a => new Option(a.title, a.id)));
    get('invariants').replaceChildren(...lab.invariants.map(name => node('li', name)));
    get('challenge-title').textContent = lab.challenge.title;
    get('challenge-goal').textContent = `${lab.challenge.goal} Step limit after the setup: ${lab.challenge.maxSteps}.`;
    get('challenge-result').textContent = '';
    hints(0);
    get('manual-link').hidden = true;
    fields(); timeline();
    if (shared === null) restore(); else openShared(shared);
  } else {
    directory();
    if (location.hash.length > 1) get('matches').textContent = 'Simulator not found. Choose one below.';
  }
  if (focus) get(lab ? 'lab-title' : 'directory-title').focus();
}
get('operation-form').addEventListener('submit', event => {
  event.preventDefault();
  if (get('editor').disabled) return;
  const operation = currentAction();
  const args = Object.fromEntries(operation.fields.map(field => {
    const input = get('arg-' + field.key);
    return [field.key, field.type === 'integer' ? input.valueAsNumber : input.value];
  }));
  run([...commands, { action: operation.id, args }]);
});
get('operation').addEventListener('change', fields);
get('example').addEventListener('click', () => {
  if (!commands.length || confirm('Replace this timeline with the guided example?')) run(lab.example);
});
get('challenge-start').addEventListener('click', () => {
  if (!commands.length || confirm('Replace this timeline with the challenge setup?')) run(lab.challenge.start, 'Set up the challenge with');
});
get('challenge-check').addEventListener('click', checkSolution);
get('challenge-hint').addEventListener('click', () => hints(get('challenge-hints').childElementCount + 1));
function exportTimeline(selectedSteps, filename) {
  const timeline = { version: 1, simulator: lab.id, commands: selectedSteps.map(({ action, args }) => ({ action, args })) };
  const file = new Blob([JSON.stringify(timeline, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
get('export').addEventListener('click', () => exportTimeline(steps, lab.id + '-timeline.json'));
get('export-step').addEventListener('click', () => {
  exportTimeline(steps.slice(0, position), `${lab.id}-through-step-${position}.json`);
});
async function readTimeline(file, simulatorId) {
  if (file.size > 128 * 1024) throw new Error('Timeline files must be 128 KiB or smaller.');
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { throw new Error('Choose a readable JSON timeline file.'); }
  if (data?.version !== 1 || !Array.isArray(data.commands) || typeof data.simulator !== 'string') {
    throw new Error('Choose a version 1 playground timeline.');
  }
  if (data.simulator !== simulatorId) {
    const sourceLab = labs.find(item => item.id === data.simulator);
    throw new Error(sourceLab ? 'Open ' + sourceLab.title + ' to import this timeline.' : 'Unknown simulator in timeline.');
  }
  if (data.commands.length > maxSteps) throw new Error(`A timeline can contain up to ${maxSteps} steps.`);
  return data.commands;
}
get('import').addEventListener('click', () => get('timeline-file').click());
get('timeline-file').addEventListener('change', () => {
  const file = get('timeline-file').files[0];
  get('timeline-file').value = '';
  if (!file || ((commands.length || needsRestore) && !confirm('Replace this timeline with the imported steps?'))) return;
  run(readTimeline(file, lab.id), 'Imported');
});
get('share').addEventListener('click', async () => {
  const fragment = await encodeTimeline(lab.id, commands);
  if (!fragment) {
    get('status').textContent = 'This timeline is too long for a link. Use Export timeline to share a file.';
    return;
  }
  const link = location.origin + location.pathname + fragment;
  try {
    await navigator.clipboard.writeText(link);
    get('status').textContent = 'Copied a link to this timeline.';
  } catch {
    get('manual-link').hidden = false;
    get('manual-link').value = link;
    get('manual-link').select();
    get('status').textContent = 'Copy the selected link.';
  }
});
get('step').addEventListener('change', () => { position = Number(get('step').value); inspect(); });
get('rewind').addEventListener('click', () => {
  if (!confirm('Discard later steps and continue from this point?')) return;
  checkpoint();
  commands = commands.slice(0, position);
  steps = steps.slice(0, position);
  save(); timeline();
  get('status').textContent = 'Ready to continue from the selected step.';
});
get('branch').addEventListener('click', () => {
  if (other && !confirm('Replace the other timeline? Only two are kept.')) return;
  checkpoint();
  other = { commands, state: stateAt(steps.length) };
  commands = commands.slice(0, position);
  steps = steps.slice(0, position);
  save(); timeline();
  get('status').textContent = 'Started a second timeline. The original is kept for comparison.';
});
get('switch-branch').addEventListener('click', () => {
  run(other.commands, 'Switched timelines. Replayed', () => {
    checkpoint();
    other = { commands, state: stateAt(steps.length) };
  });
});
get('discard-branch').addEventListener('click', () => {
  if (!confirm('Discard the other timeline?')) return;
  checkpoint();
  other = null;
  save(); compareBranches(); controls();
  get('status').textContent = 'Discarded the other timeline.';
});
get('restart').addEventListener('click', () => {
  if (!confirm('Clear this simulator’s timeline and start over?')) return;
  checkpoint();
  commands = []; steps = []; position = 0; needsRestore = false;
  save(); timeline();
  get('status').textContent = 'Started a new timeline.';
});
get('undo').addEventListener('click', () => travel(past, future, 'Undid edit. Restored'));
get('redo').addEventListener('click', () => travel(future, past, 'Redid edit. Restored'));
get('retry').addEventListener('click', restore);
get('search').addEventListener('input', directory);
document.querySelector('.skip').addEventListener('click', event => { event.preventDefault(); get('main').focus(); });

async function load() {
  get('loading').textContent = 'Loading simulators…';
  try {
    const response = await fetch('/api/playground', { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error();
    ({ labs, maxSteps } = await response.json());
    get('loading').hidden = true;
    navigate(false);
    window.addEventListener('hashchange', () => navigate(true));
  } catch {
    const retry = node('button', 'Retry');
    retry.addEventListener('click', load, { once: true });
    get('loading').replaceChildren('Could not load the simulators. ', retry);
  }
}
load();
