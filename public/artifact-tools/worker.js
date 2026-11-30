import { findTool } from './catalog.js';
import { execute } from './model.js';

self.onmessage = ({ data }) => {
  try {
    const definition = findTool(data.id);
    if (!definition) throw new Error('Unknown tool.');
    self.postMessage({ output: execute(definition, data.source, data.parameter) });
  } catch (error) {
    self.postMessage({ error: error.message || 'Could not process this input.' });
  }
};
