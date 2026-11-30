import { tool, fail } from './model.js';

// Classic text exposition with ASCII metric/label names, without exemplars.
const sample = '# HELP jobs_total Jobs processed\n# TYPE jobs_total counter\njobs_total{service="worker",zone="east"} 7\njobs_total{service="worker",zone="west"} 4';
const histogram = '# TYPE latency histogram\nlatency_bucket{le="1"} 3\nlatency_bucket{le="+Inf"} 4\nlatency_count 4\nlatency_sum 2.5';
const pair = sample + '\n---\n' + sample.replace(' 7\n', ' 2\n').replace('zone="west"', 'zone="north"');
const metricName = '[a-zA-Z_:][a-zA-Z0-9_:]*';
const labelsKey = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const numberToken = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Inf|NaN)$/;
const nameToken = new RegExp('^(' + metricName + ')');
const metadataLine = new RegExp('^#[ \\t]*(HELP|TYPE)[ \\t]+(' + metricName + ')(?:[ \\t]+(.*))?$');
const numeric = token => token === '+Inf' || token === 'Inf' ? Infinity : token === '-Inf' ? -Infinity : Number(token);
const parameter = (label, example) => ({ parameter: { label, example } });
const sorted = labels => Object.keys(labels).sort().map(key => [key, labels[key]]);
const seriesKey = s => JSON.stringify([s.name, sorted(s.labels)]);
const types = new Set(['counter', 'gauge', 'histogram', 'summary', 'untyped']);

function readLabels(line, start, n) {
  const labels = Object.create(null);
  let i = start + 1;
  const label = /\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\["\\n])*)"\s*/y;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (line[i] === '}') return { labels, end: i + 1 };
    label.lastIndex = i;
    const match = label.exec(line);
    if (!match) break;
    if (Object.hasOwn(labels, match[1])) fail('Repeated label on line ' + n + '.');
    labels[match[1]] = match[2].replace(/\\(["\\n])/g, (_, char) => char === 'n' ? '\n' : char);
    i = label.lastIndex;
    if (line[i] === '}') return { labels, end: i + 1 };
    if (line[i++] !== ',') break;
  }
  fail('Invalid quoted label set on line ' + n + '.');
}
function parseScrape(source) {
  const families = new Map(), samples = [];
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim(), n = index + 1;
    if (!line) continue;
    if (line.startsWith('#')) {
      if (!/^#[ \t]*(?:HELP|TYPE)(?:[ \t]|$)/.test(line)) continue;
      const match = metadataLine.exec(line);
      if (!match) fail('Invalid metric metadata on line ' + n + '.');
      const [, directive, name, value = ''] = match;
      if (!families.has(name)) families.set(name, { name });
      const family = families.get(name), key = directive.toLowerCase();
      if (Object.hasOwn(family, key)) fail('Duplicate ' + directive + ' for ' + name + '.');
      if (key === 'type' && !types.has(value)) fail('Unsupported metric TYPE on line ' + n + '.');
      family[key] = key === 'help' ? value.replace(/\\([\\n])/g, (_, ch) => ch === 'n' ? '\n' : ch) : value;
      continue;
    }
    const match = nameToken.exec(line);
    if (!match) fail('Invalid ASCII metric name on line ' + n + '.');
    const name = match[1];
    let next = name.length;
    while (line[next] === ' ' || line[next] === '\t') next++;
    const { labels, end } = line[next] === '{' ? readLabels(line, next, n) : { labels: {}, end: next };
    const tail = line.slice(end);
    const parts = tail.trim().split(/\s+/);
    if (!numberToken.test(parts[0]) || parts.length > 2 || (parts.length === 2 && !/^[+-]?\d+$/.test(parts[1]))) {
      fail('Expected a sample value and optional integer timestamp on line ' + n + '.');
    }
    samples.push({ name, labels, value: parts[0], ...(parts.length === 2 ? { timestamp: parts[1] } : {}) });
  }
  if (!families.size && !samples.length) fail('Paste classic metric samples or HELP/TYPE metadata.');
  return { samples, families };
}
function quoteLabel(value) { return '"' + value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"') + '"'; }
function serialize(samples, families) {
  const groups = new Map();
  for (const family of families) groups.set(family.name, { family, samples: [] });
  for (const s of samples) {
    let group = groups.get(s.name);
    if (!group) {
      const suffix = /_(?:sum|count|bucket)$/.exec(s.name);
      const base = suffix && groups.get(s.name.slice(0, suffix.index));
      if (base && belongs(s.name, base.family)) group = base;
      else {
        group = { family: { name: s.name }, samples: [] };
        groups.set(s.name, group);
      }
    }
    group.samples.push(s);
  }
  const out = [];
  for (const { family: f, samples: rows } of groups.values()) {
    if (f.help !== undefined) out.push('# HELP ' + f.name + ' ' + f.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n'));
    if (f.type !== undefined) out.push('# TYPE ' + f.name + ' ' + f.type);
    for (const s of rows) {
      const labels = sorted(s.labels).map(([key, value]) => key + '=' + quoteLabel(value)).join(',');
      out.push(s.name + (labels ? '{' + labels + '}' : '') + ' ' + s.value + (s.timestamp === undefined ? '' : ' ' + s.timestamp));
    }
  }
  return out.join('\n') + '\n';
}
function belongs(name, family) {
  if (name === family.name) return true;
  const suffix = name.slice(family.name.length);
  return name.startsWith(family.name) && ((family.type === 'histogram' && ['_bucket', '_count', '_sum'].includes(suffix)) ||
    (family.type === 'summary' && ['_sum', '_count'].includes(suffix)));
}
function uniqueSamples(rows) {
  const map = new Map();
  for (const s of rows) {
    const key = seriesKey(s);
    if (map.has(key)) fail('Duplicate series in scrape: ' + s.name + '.');
    map.set(key, s);
  }
  return map;
}
function compareScrapes(source) {
  const lines = source.split(/\r?\n/);
  const dividers = lines.flatMap((line, i) => line.trim() === '---' ? [i] : []);
  if (dividers.length !== 1) fail('Separate exactly two scrapes with a line containing ---.');
  const parts = [lines.slice(0, dividers[0]).join('\n'), lines.slice(dividers[0] + 1).join('\n')];
  return parts.map(part => {
    const scrape = parseScrape(part);
    return { ...scrape, series: uniqueSamples(scrape.samples) };
  });
}
function histogramIssues({ samples, families }) {
  const findings = [], groups = new Map(), owners = new Map();
  for (const family of families.values()) if (family.type === 'histogram') {
    owners.set(family.name + '_bucket', family.name);
    owners.set(family.name + '_count', family.name);
  }
  for (const s of samples) {
    const family = owners.get(s.name);
    if (!family) continue;
    const isBucket = s.name === family + '_bucket';
    const labels = Object.fromEntries(sorted(s.labels).filter(([key]) => !isBucket || key !== 'le'));
    const key = JSON.stringify([family, labels]);
    if (!groups.has(key)) groups.set(key, { family, labels, buckets: [], count: null });
    const group = groups.get(key), value = numeric(s.value);
    if (!Number.isSafeInteger(value) || value < 0) fail('Histogram counts must be nonnegative safe integers.');
    if (!isBucket) {
      if (group.count !== null) fail('Duplicate histogram count.');
      group.count = value; continue;
    }
    const le = s.labels.le;
    if (le === undefined || !numberToken.test(le) || Number.isNaN(numeric(le))) fail('Each histogram bucket needs a numeric le label.');
    group.buckets.push({ le: numeric(le), value });
  }
  for (const { family, labels, buckets, count } of groups.values()) {
    const issue = message => findings.push({ family, labels, issue: message });
    buckets.sort((a, b) => a.le - b.le);
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].le === buckets[i - 1].le) issue('duplicate bucket boundary');
      if (buckets[i].value < buckets[i - 1].value) issue('decreasing cumulative count');
    }
    if (buckets.at(-1)?.le !== Infinity) issue('missing +Inf bucket');
    else if (count !== null && count !== buckets.at(-1).value) issue('count differs from +Inf bucket');
    if (count === null) issue('missing count series');
  }
  return findings;
}
const single = (id, title, description, run, options) => tool(id, title, description + ' Input uses classic ASCII-name metric exposition.', sample,
  (source, p) => run(parseScrape(source), p), options);

export const metricTools = [
  single('metric-sample-json', 'Parse metric samples', 'Extract each metric name, label map, raw numeric value and optional timestamp, preserving numeric spellings.', s => s.samples),
  single('metric-doc-catalog', 'Extract metric documentation', 'Turn HELP and TYPE declarations into a sorted dictionary with documentation text and family types.',
    ({ families }) => [...families.values()].sort((a, b) => a.name.localeCompare(b.name))),
  single('metric-duplicate-series', 'Find repeated metric series', 'Identify repeated name/label combinations regardless of label order, reporting their sample positions.',
    ({ samples }) => {
      const seen = new Map(), duplicates = [];
      samples.forEach((s, i) => {
        const key = seriesKey(s);
        if (seen.has(key)) duplicates.push({ name: s.name, labels: s.labels, firstSample: seen.get(key), repeatedSample: i + 1 });
        else seen.set(key, i + 1);
      });
      return duplicates;
    }),
  single('metric-label-shapes', 'Audit metric label shapes', 'Find sample names exposing multiple sets of label keys; list each distinct shape for review.',
    ({ samples }) => {
      const metrics = new Map();
      for (const s of samples) {
        if (!metrics.has(s.name)) metrics.set(s.name, new Map());
        const keys = Object.keys(s.labels).sort();
        metrics.get(s.name).set(JSON.stringify(keys), keys);
      }
      return [...metrics].filter(([, shapes]) => shapes.size > 1).map(([name, shapes]) => ({ name, shapes: [...shapes.values()] }));
    }),
  single('metric-label-values', 'Discover label values', 'List the distinct observed values for one label, grouped by metric name.',
    ({ samples }, label) => {
      if (!labelsKey.test(label)) fail('Enter one valid label name.');
      const values = new Map();
      for (const s of samples) if (Object.hasOwn(s.labels, label)) {
        if (!values.has(s.name)) values.set(s.name, new Set());
        values.get(s.name).add(s.labels[label]);
      }
      return [...values].map(([name, entries]) => ({ name, values: [...entries].sort() }));
    }, parameter('Label name', 'zone')),
  single('metric-rename-label', 'Rename a metric label', 'Rename one label across samples. Reject destination-key conflicts and resulting duplicate series; emit canonical text with HELP/TYPE.',
    ({ samples, families }, p) => {
      const names = p.split(',').map(s => s.trim());
      if (names.length !== 2 || !names.every(n => labelsKey.test(n)) || names[0] === names[1]) fail('Enter two different label names separated by a comma.');
      const [old, next] = names;
      const rows = samples.map(s => {
        if (!Object.hasOwn(s.labels, old)) return s;
        if (Object.hasOwn(s.labels, next)) fail('Destination label already exists in ' + s.name + '.');
        return { ...s, labels: Object.fromEntries(Object.entries(s.labels).map(([k, v]) => [k === old ? next : k, v])) };
      });
      uniqueSamples(rows);
      return serialize(rows, families.values());
    }, { ...parameter('Old label, new label', 'zone,region'), format: 'text' }),
  single('metric-extract-family', 'Extract a metric family', 'Keep one family with its metadata and associated classic histogram or summary components.',
    ({ samples, families }, name) => {
      const family = families.get(name) ?? { name };
      const selected = samples.filter(s => belongs(s.name, family));
      if (!selected.length && !families.has(name)) fail('Metric family not found.');
      return serialize(selected, [family]);
    }, { ...parameter('Family name', 'jobs_total'), format: 'text' }),
  tool('metric-series-churn', 'Diff scrape membership', 'Compare two classic ASCII-name metric scrapes separated by a line containing ---. List added and removed series.',
    pair, source => {
      const [before, after] = compareScrapes(source);
      const only = (a, b) => [...a.series].filter(([key]) => !b.series.has(key)).map(([, s]) => ({ name: s.name, labels: s.labels }));
      return { added: only(after, before), removed: only(before, after) };
    }),
  tool('metric-counter-resets', 'Detect observed counter drops', 'Compare shared series declared TYPE counter in both classic scrapes. Separate snapshots with ---. Finite values use double precision.',
    pair, source => {
      const [before, after] = compareScrapes(source), changes = [];
      for (const [key, current] of after.series) {
        const prior = before.series.get(key);
        if (!prior || before.families.get(prior.name)?.type !== 'counter' || after.families.get(current.name)?.type !== 'counter') continue;
        const a = numeric(prior.value), b = numeric(current.value);
        if (Number.isFinite(a) && Number.isFinite(b) && b < a) changes.push({ name: current.name, labels: current.labels, before: prior.value, after: current.value });
      }
      return changes;
    }),
  tool('metric-histogram-audit', 'Check histogram buckets', 'Audit declared classic histogram series for cumulative ordering, unique bounds, +Inf, and count consistency.',
    histogram, source => histogramIssues(parseScrape(source))),
];
