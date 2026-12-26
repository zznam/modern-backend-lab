import { checkInputs, limits } from './artifact-tools/model.js';
import { searchCatalog } from './artifact-tools/search.js';

const get = id => document.getElementById(id);
function node(tag, text, className) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}

const drafts = new Map();
let catalog = [];
let selected;
let sourceText = '';
let output;
let worker;
let timer;
let revision = 0;

function directory() {
  const query = get('search').value.trim().toLowerCase();
  const group = get('group').value;
  const matches = searchCatalog(catalog, query, group);
  get('matches').textContent = matches.length ? `${matches.length} of ${catalog.length} tools` : 'No tools match these filters.';
  get('show-all').hidden = !query && !group;
  const sections = [];
  for (const name of new Set(matches.map(entry => entry.group))) {
    const section = node('section', '', 'group');
    const cards = node('div', '', 'cards');
    for (const entry of matches.filter(entry => entry.group === name)) {
      const link = node('a', '', 'card');
      link.href = '#' + entry.id;
      link.append(node('h3', entry.title), node('p', entry.description));
      cards.append(link);
    }
    section.append(node('h2', name), cards);
    sections.push(section);
  }
  get('groups').replaceChildren(...sections);
}

function stopWorker() {
  clearTimeout(timer);
  worker?.terminate();
  worker = undefined;
  get('run').disabled = false;
}
function invalidate(message) {
  revision++;
  stopWorker();
  output = undefined;
  get('output').hidden = true;
  get('output').textContent = '';
  get('copy').disabled = get('download').disabled = true;
  get('status').textContent = message;
}
function navigate(focus) {
  if (selected) drafts.set(selected.id, { source: sourceText, parameter: get('parameter').value });
  invalidate('Run the tool to see its output.');
  selected = catalog.find(entry => entry.id === location.hash.slice(1));
  get('workspace').hidden = !selected;
  get('directory').hidden = !!selected;
  document.title = (selected ? selected.title + ' · ' : '') + 'Artifact toolkit · Backend Lab';
  if (selected) {
    get('tool-title').textContent = selected.title;
    get('collection').textContent = selected.group;
    get('description').textContent = selected.description;
    get('format').textContent = selected.format.toUpperCase();
    get('limits').textContent = `UTF-8 text, up to ${(selected.sourceLimit ?? limits.source) / 1024} KiB. Processing stays in this tab.`;
    get('parameter-box').hidden = !selected.parameter;
    get('parameter-label').textContent = selected.parameter?.label ?? '';
    const draft = drafts.get(selected.id);
    sourceText = draft?.source ?? selected.example;
    get('source').value = sourceText;
    get('parameter').value = draft?.parameter ?? selected.parameter?.example ?? '';
    get('file').value = '';
    const choices = catalog.filter(entry => entry.group === selected.group && entry.id !== selected.id);
    get('next-tool').replaceChildren(new Option('Choose a tool', ''),
      ...choices.map(entry => new Option(entry.title, entry.id)));
    get('open-next').disabled = true;
  } else {
    directory();
    if (location.hash.length > 1) get('matches').textContent = 'Unknown tool. Choose one from the directory.';
  }
  if (focus) get(selected ? 'tool-title' : 'directory-title').focus();
}

get('editor').addEventListener('submit', event => {
  event.preventDefault();
  if (get('run').disabled) return;
  invalidate('Processing…');
  try { checkInputs(sourceText, get('parameter').value, selected.sourceLimit); }
  catch (error) { get('status').textContent = error.message; return; }
  const current = revision;
  try {
    worker = new Worker('/artifact-tools/worker.js', { type: 'module' });
    get('run').disabled = true;
    worker.onmessage = ({ data }) => {
      if (current !== revision) return;
      stopWorker();
      if (data.error) { get('status').textContent = data.error; return; }
      output = data.output;
      get('output').textContent = output;
      get('output').hidden = false;
      get('status').textContent = output.length ? 'Output ready.' : 'Completed with empty output.';
      get('copy').disabled = get('download').disabled = false;
    };
    worker.onerror = () => {
      if (current === revision) invalidate('Could not start the tool. Try again.');
    };
    timer = setTimeout(() => invalidate('Processing timed out. Try a smaller input.'), 10000);
    worker.postMessage({ id: selected.id, source: sourceText, parameter: get('parameter').value });
  } catch { invalidate('Could not start the tool. Try again.'); }
});
get('source').addEventListener('input', () => {
  sourceText = get('source').value;
  invalidate('Input changed. Run the tool again.');
});
get('parameter').addEventListener('input', () => invalidate('Input changed. Run the tool again.'));
get('next-tool').addEventListener('change', () => {
  get('open-next').disabled = !get('next-tool').value;
});
get('open-next').addEventListener('click', () => {
  const target = catalog.find(entry => entry.id === get('next-tool').value);
  if (!target) return;
  const draft = drafts.get(target.id);
  if (draft && draft.source !== target.example && draft.source !== sourceText &&
      !confirm('Replace the saved input for ' + target.title + '?')) return;
  drafts.set(target.id, { source: sourceText, parameter: draft?.parameter ?? target.parameter?.example ?? '' });
  location.hash = target.id;
});
get('example').addEventListener('click', () => {
  const param = selected.parameter?.example ?? '';
  if ((sourceText !== selected.example || get('parameter').value !== param) &&
    !confirm('Replace the current input and parameters with the example?')) return;
  sourceText = selected.example;
  get('source').value = sourceText;
  get('parameter').value = param;
  invalidate('Example loaded.');
});
get('choose').addEventListener('click', () => get('file').click());
get('file').addEventListener('change', async () => {
  const file = get('file').files[0];
  if (!file) return;
  get('file').value = '';
  invalidate('Reading file…');
  get('run').disabled = true;
  const current = revision;
  try {
    const maxBytes = selected.sourceLimit ?? limits.source;
    if (file.size > maxBytes) throw new Error(`Input exceeds ${maxBytes / 1024} KiB.`);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (current !== revision) return;
    sourceText = content;
    get('source').value = sourceText;
    get('status').textContent = 'Opened ' + file.name + '.';
  } catch (error) {
    if (current === revision) get('status').textContent = error instanceof TypeError ? 'Choose a UTF-8 text file.' : error.message;
  } finally {
    if (current === revision) get('run').disabled = false;
  }
});
get('copy').addEventListener('click', async () => {
  const current = revision;
  try {
    await navigator.clipboard.writeText(output);
    if (current === revision) get('status').textContent = 'Copied output.';
  } catch {
    if (current !== revision) return;
    const range = document.createRange();
    range.selectNodeContents(get('output'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    get('status').textContent = 'Output selected. Use your device’s copy command.';
  }
});
get('download').addEventListener('click', () => {
  const extension = { markdown: 'md', text: 'txt' }[selected.format] ?? selected.format;
  const url = URL.createObjectURL(new Blob([output], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = selected.id + '.' + extension;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
get('search').addEventListener('input', directory);
get('group').addEventListener('change', directory);
get('show-all').addEventListener('click', () => {
  get('search').value = get('group').value = '';
  directory();
  get('search').focus();
});
document.querySelector('.skip').addEventListener('click', event => { event.preventDefault(); get('main').focus(); });

window.addEventListener('backend-lab:before-update', event => {
  if (selected) drafts.set(selected.id, { source: sourceText, parameter: get('parameter').value });
  const changed = catalog.some(entry => {
    const draft = drafts.get(entry.id);
    return draft && (draft.source !== entry.example || draft.parameter !== (entry.parameter?.example ?? ''));
  });
  if (changed) event.preventDefault();
});

async function load() {
  get('loading').textContent = 'Loading tools…';
  try {
    const response = await fetch('/api/artifact-tools', { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error();
    ({ tools: catalog } = await response.json());
    for (const group of new Set(catalog.map(entry => entry.group))) get('group').add(new Option(group, group));
    navigate(false);
    get('loading').hidden = true;
    window.addEventListener('hashchange', () => navigate(true));
  } catch {
    const retry = node('button', 'Retry');
    retry.addEventListener('click', load, { once: true });
    get('loading').replaceChildren('Could not load the tool directory. ', retry);
  }
}
load();
