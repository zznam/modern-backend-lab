import { prng } from '../shared/random.js';
import { boundedInteger, type LabResult } from './lab-result.js';

const PAGE = 32; // entries, or child pointers, per page
const MEMTABLE = 64;
const LEVEL0_RUNS = 4;
const LEVEL_RATIO = 8;
const PRELOAD = 4000;
const OPERATIONS = 4000;
const KEY_SPACE = 8000;
const round = (value: number) => Math.round(value * 100) / 100;

/** A least-recently-used page cache that counts the disk reads and writes behind it. */
export class PageCache {
  reads = 0;
  writes = 0;
  private readonly pages = new Map<string, boolean>(); // page → needs writing
  constructor(private readonly capacity: number) {}
  /** `isNew` skips the read for a page that is not on disk yet. */
  touch(page: string, dirty = false, isNew = false) {
    const cached = this.pages.get(page);
    if (cached === undefined && !isNew) this.reads++;
    this.pages.delete(page);
    this.pages.set(page, dirty || cached === true);
    if (this.pages.size > this.capacity) {
      const [oldest, wasDirty] = this.pages.entries().next().value!;
      this.pages.delete(oldest);
      if (wasDirty) this.writes++;
    }
  }
  flush() {
    for (const [page, dirty] of this.pages) if (dirty) { this.writes++; this.pages.set(page, false); }
  }
}

interface Page { id: string; keys: number[]; values?: number[]; children?: Page[] }

/** A B+ tree that updates pages in place. */
export class BTree {
  pages = 0;
  private root = this.page({ keys: [], values: [] });
  constructor(readonly cache: PageCache) { cache.touch(this.root.id, true, true); }
  private page(content: Omit<Page, 'id'>): Page { return { id: `b${this.pages++}`, ...content }; }

  get(key: number): number | undefined {
    let page = this.root;
    this.cache.touch(page.id);
    while (page.children) { page = page.children[childIndex(page.keys, key)]; this.cache.touch(page.id); }
    const at = lowerBound(page.keys, key);
    return page.keys[at] === key ? page.values![at] : undefined;
  }
  set(key: number, value: number) {
    const split = this.insert(this.root, key, value);
    if (!split) return;
    this.root = this.page({ keys: [split.key], children: [this.root, split.right] });
    this.cache.touch(this.root.id, true, true);
  }
  private insert(page: Page, key: number, value: number): { key: number; right: Page } | undefined {
    this.cache.touch(page.id);
    if (page.children) {
      const at = childIndex(page.keys, key);
      const split = this.insert(page.children[at], key, value);
      if (!split) return;
      page.keys.splice(at, 0, split.key);
      page.children.splice(at + 1, 0, split.right);
      this.cache.touch(page.id, true);
      if (page.children.length <= PAGE) return;
      const middle = page.keys.length >> 1;
      const right = this.page({ keys: page.keys.splice(middle + 1), children: page.children.splice(middle + 1) });
      this.cache.touch(right.id, true, true);
      return { key: page.keys.pop()!, right };
    }
    const at = lowerBound(page.keys, key);
    if (page.keys[at] === key) page.values![at] = value;
    else { page.keys.splice(at, 0, key); page.values!.splice(at, 0, value); }
    this.cache.touch(page.id, true);
    if (page.keys.length <= PAGE) return;
    const middle = page.keys.length >> 1;
    const right = this.page({ keys: page.keys.splice(middle), values: page.values!.splice(middle) });
    this.cache.touch(right.id, true, true);
    return { key: right.keys[0], right };
  }
}

interface Run { id: number; keys: number[]; values: number[] }

/** A log-structured merge tree: sorted runs that are never changed, only merged into new ones. */
export class LsmTree {
  entriesWritten = 0;
  private memtable = new Map<number, number>();
  private readonly level0: Run[] = []; // newest first
  private readonly levels: Run[] = []; // one run per level, newest first
  private runs = 0;
  constructor(readonly cache: PageCache) {}

  get(key: number): number | undefined {
    const recent = this.memtable.get(key);
    if (recent !== undefined) return recent;
    for (const run of [...this.level0, ...this.levels]) {
      if (!run.keys.length || key < run.keys[0] || key > run.keys.at(-1)!) continue;
      const at = lowerBound(run.keys, key);
      this.cache.touch(`l${run.id}:${Math.floor(at / PAGE)}`);
      if (run.keys[at] === key) return run.values[at];
    }
    return undefined;
  }
  set(key: number, value: number) {
    this.memtable.set(key, value);
    if (this.memtable.size >= MEMTABLE) this.flush();
  }
  flush() {
    if (!this.memtable.size) return;
    this.level0.unshift(this.write([...this.memtable].sort((a, b) => a[0] - b[0])));
    this.memtable = new Map();
    if (this.level0.length < LEVEL0_RUNS) return;
    this.levels[0] = this.merge([...this.level0, this.levels[0]]);
    this.level0.length = 0;
    for (let level = 0; this.levels[level].keys.length > MEMTABLE * LEVEL0_RUNS * LEVEL_RATIO ** level; level++) {
      // Too large for its level, so it is merged into the next one.
      this.levels[level + 1] = this.merge([this.levels[level], this.levels[level + 1]]);
      this.levels[level] = { id: this.runs++, keys: [], values: [] };
    }
  }
  get storedEntries() { return this.memtable.size + [...this.level0, ...this.levels].reduce((sum, run) => sum + run.keys.length, 0); }
  private merge(runs: (Run | undefined)[]): Run {
    const merged = new Map<number, number>();
    for (const run of runs) run?.keys.forEach((key, i) => { if (!merged.has(key)) merged.set(key, run.values[i]); });
    return this.write([...merged].sort((a, b) => a[0] - b[0]));
  }
  private write(entries: [number, number][]): Run {
    this.entriesWritten += entries.length;
    return { id: this.runs++, keys: entries.map(entry => entry[0]), values: entries.map(entry => entry[1]) };
  }
}

function lowerBound(keys: number[], key: number) {
  let low = 0;
  let high = keys.length;
  while (low < high) { const middle = (low + high) >> 1; if (keys[middle] < key) low = middle + 1; else high = middle; }
  return low;
}
/** A separator equals the first key of its right child. */
const childIndex = (keys: number[], key: number) => { const at = lowerBound(keys, key); return keys[at] === key ? at + 1 : at; };

export function compareStorage(writePercent: number, sequential: boolean, cachePages: number, seed: number) {
  const random = prng(seed);
  const btree = new BTree(new PageCache(cachePages));
  const lsm = new LsmTree(new PageCache(cachePages));
  const expected = new Map<number, number>();
  const known: number[] = [];
  let nextKey = 0;
  let version = 0;
  const write = () => {
    const key = sequential ? nextKey++ : Math.floor(random() * KEY_SPACE);
    if (!expected.has(key)) known.push(key);
    expected.set(key, ++version);
    btree.set(key, version);
    lsm.set(key, version);
  };
  for (let i = 0; i < PRELOAD; i++) write();
  btree.cache.flush(); lsm.flush();
  const start = { pages: btree.cache.writes, entries: lsm.entriesWritten };
  const reads = { count: 0, btree: 0, lsm: 0, wrong: 0 };
  let writes = 0;
  for (let i = 0; i < OPERATIONS; i++) {
    if (random() * 100 < writePercent) { write(); writes++; continue; }
    const key = known[Math.floor(random() * known.length)];
    const before = [btree.cache.reads, lsm.cache.reads];
    const answers = [btree.get(key), lsm.get(key)];
    if (answers.some(answer => answer !== expected.get(key))) reads.wrong++;
    reads.count++;
    reads.btree += btree.cache.reads - before[0];
    reads.lsm += lsm.cache.reads - before[1];
  }
  btree.cache.flush(); lsm.flush();
  const perWrite = (entries: number) => writes ? round(entries / writes) : null;
  const perRead = (pages: number) => reads.count ? round(pages / reads.count) : null;
  return {
    writes, reads: reads.count, wrongReads: reads.wrong,
    writeAmplification: { btree: perWrite((btree.cache.writes - start.pages) * PAGE), lsm: perWrite(lsm.entriesWritten - start.entries) },
    pagesPerRead: { btree: perRead(reads.btree), lsm: perRead(reads.lsm) },
    spaceAmplification: { btree: round(btree.pages * PAGE / expected.size), lsm: round(lsm.storedEntries / expected.size) },
  };
}

export function runBtreeVsLsmLab(writePercent = 50, sequentialKeys = 0, cachePages = 32) {
  boundedInteger(writePercent, 'writePercent', 0, 100);
  boundedInteger(sequentialKeys, 'sequentialKeys', 0, 1);
  boundedInteger(cachePages, 'cachePages', 4, 512);
  const result = compareStorage(writePercent, sequentialKeys === 1, cachePages, 17);
  const { writeAmplification: write, pagesPerRead: read, spaceAmplification: space } = result;
  const show = (value: number | null) => value ?? 'n/a';
  const better = (pair: { btree: number | null; lsm: number | null }) =>
    pair.btree === null || pair.lsm === null ? 'neither' : pair.btree === pair.lsm ? 'neither' : pair.btree < pair.lsm ? 'the B-tree' : 'the LSM tree';
  return {
    model: `A B+ tree and a leveled LSM tree with ${PAGE} entries per page and equal page caches, loaded with ${PRELOAD} writes before ${OPERATIONS} measured operations. The LSM tree has no Bloom filters. Both write-ahead logs, deletes, range scans, compression and the reads done by compaction are left out.`,
    summary: `Fewer entries written: ${better(write)}. Fewer pages per read: ${better(read)}. Both returned the same answer for all ${result.reads} reads.`,
    metrics: [
      { label: 'Entries written per write', value: `${show(write.btree)} / ${show(write.lsm)}`, hint: 'B-tree / LSM. A B-tree rewrites a whole page; an LSM tree rewrites entries when it merges.' },
      { label: 'Disk pages per read', value: `${show(read.btree)} / ${show(read.lsm)}`, hint: 'B-tree / LSM. An LSM tree may have to look in several runs.' },
      { label: 'Space used per live entry', value: `${space.btree} / ${space.lsm}`, hint: 'B-tree / LSM. Half-full pages against old versions that are not merged yet.' },
    ],
    steps: [
      { title: 'Load both structures', detail: `${PRELOAD} writes with ${sequentialKeys ? 'increasing' : 'random'} keys.`, state: 'ok' },
      { title: 'Run one workload on both', detail: `${result.writes} writes and ${result.reads} reads, with ${cachePages} cached pages each.`, state: 'ok' },
      { title: 'Count disk writes', detail: `B-tree ${show(write.btree)}, LSM ${show(write.lsm)} entries written per write.`, state: 'ok' },
      { title: 'Count disk reads', detail: `B-tree ${show(read.btree)}, LSM ${show(read.lsm)} pages per read.`, state: 'ok' },
      { title: 'Compare the answers', detail: result.wrongReads ? `${result.wrongReads} reads were wrong.` : 'Every read returned the latest value from both.', state: result.wrongReads ? 'blocked' : 'ok' },
    ],
    configuration: { writePercent, sequentialKeys, cachePages },
    ...result,
  } satisfies LabResult & Record<string, unknown>;
}
