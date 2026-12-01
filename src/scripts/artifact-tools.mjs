import { catalog, findTool } from '../../public/artifact-tools/catalog.js';
import { execute } from '../../public/artifact-tools/model.js';
import { searchCatalog } from '../../public/artifact-tools/search.js';

const usage = 'Use groups, list [collection], search <keywords>, describe <tool-id>, example <tool-id>, or run <tool-id> [parameter] with input on stdin.';
async function readInput(maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(`Input exceeds ${maxBytes / 1024} KiB.`);
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
function printTools(entries) {
  for (const entry of entries) process.stdout.write([entry.id, entry.group, entry.title].join('\t') + '\n');
}

async function main([command, ...args]) {
  const [id, parameter, ...extra] = args;
  if (command === 'groups' && args.length === 0) {
    const counts = new Map();
    for (const { group } of catalog) counts.set(group, (counts.get(group) ?? 0) + 1);
    for (const [group, count] of counts) process.stdout.write(`${group}\t${count}\n`);
    return;
  }
  if (command === 'list' && args.length <= 1) {
    const entries = id === undefined ? catalog : catalog.filter(entry => entry.group.toLowerCase() === id.toLowerCase());
    if (!entries.length) throw new Error('Unknown collection. Use groups to list the available names.');
    printTools(entries);
    return;
  }
  if (command === 'search' && args.join(' ').trim()) {
    printTools(searchCatalog(catalog, args.join(' ')));
    return;
  }
  if (!['describe', 'example', 'run'].includes(command) || !id || extra.length || (command !== 'run' && parameter !== undefined)) {
    throw new Error(usage);
  }
  const entry = findTool(id);
  if (!entry) throw new Error('Unknown tool: ' + id);
  if (command === 'describe') {
    process.stdout.write(JSON.stringify(catalog.find(item => item.id === id), null, 2) + '\n');
    return;
  }
  if (command === 'example') {
    process.stdout.write(execute(entry, entry.example, entry.parameter?.example));
    return;
  }
  if (entry.parameter && parameter === undefined) throw new Error('Provide a parameter: ' + entry.parameter.label);
  process.stdout.write(execute(entry, await readInput(entry.sourceLimit), parameter));
}
main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
