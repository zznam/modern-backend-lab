import { catalog, findTool } from '../../public/artifact-tools/catalog.js';
import { execute, limits } from '../../public/artifact-tools/model.js';

const usage = 'Use list, describe <tool-id>, example <tool-id>, or run <tool-id> [parameter] with input on stdin.';
async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > limits.source) throw new Error('Input exceeds 32 KiB.');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
async function main([command, id, parameter, ...extra]) {
  if (command === 'list' && id === undefined) {
    process.stdout.write(catalog.map(entry => [entry.id, entry.group, entry.title].join('\t')).join('\n') + '\n');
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
  process.stdout.write(execute(entry, await readInput(), parameter));
}
main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
