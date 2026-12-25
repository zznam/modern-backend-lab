import { experimentFields, findExperiment } from '../experiments/registry.js';

export function fieldsForExperiment(id: string) {
  const definition = findExperiment(id);
  return definition && experimentFields(definition);
}
