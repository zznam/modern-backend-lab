import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../public/curriculum.js', import.meta.url), 'utf8');
const data = runInNewContext(`${script}\nJSON.stringify({ sections: TOPIC_SECTIONS, guides: TOPIC_GUIDES, paths: LEARNING_PATHS,
  advanced: ADVANCED_TOPICS })`);

/** The browser's teaching data. Functions, such as getParams, are left out. */
export const curriculum: {
  sections: { title: string; topics: [id: string, icon: string, label: string][] }[];
  guides: Record<string, any>; advanced: Record<string, any>; paths: Record<string, { topics: string[] }>;
} = JSON.parse(data);
/** Every lab ID in the order the dashboard lists them. */
export const topicIds: string[] = curriculum.sections.flatMap(section => section.topics.map(([id]) => id));
// Suites generate one test per lab, so an empty list would pass without testing anything.
if (!topicIds.length) throw new Error('The curriculum lists no labs');
