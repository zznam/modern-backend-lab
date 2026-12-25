import { action, defineLab, intField, textField, reject, rule } from './model.js';

const PAGE_BYTES = 128;
const HEADER_BYTES = 8;
const SLOT_BYTES = 4;
interface Tuple { offset: number; bytes: number; value: string }
interface Page {
  payloadStart: number;
  slots: (Tuple | null)[];
  insertReserve: number;
}

function space(page: Page) {
  const directoryEnd = HEADER_BYTES + page.slots.length * SLOT_BYTES;
  const contiguous = page.payloadStart - directoryEnd;
  const liveBytes = page.slots.reduce((bytes, tuple) => bytes + (tuple?.bytes ?? 0), 0);
  const fragmented = PAGE_BYTES - page.payloadStart - liveBytes;
  return { directoryEnd, contiguous, fragmented, totalFree: contiguous + fragmented };
}

function liveSlot(page: Page, number: number) {
  return page.slots[number - 1] ?? reject('This slot has no live tuple.');
}

function allocate(page: Page, bytes: number, directoryGrowth: number) {
  const { contiguous, totalFree } = space(page);
  const needed = bytes + directoryGrowth;
  if (needed > totalFree) reject('There is insufficient free space for this allocation.');
  if (needed > contiguous) reject('Free space is fragmented. Compact the page and retry.');
  page.payloadStart -= bytes;
  return page.payloadStart;
}

const slot = intField('slot', 'Slot number', 1, 1, Math.floor((PAGE_BYTES - HEADER_BYTES) / SLOT_BYTES));
const value = textField('value', 'Tuple text', 'invoice-7');
const pageAction = action<Page>;
export const slottedPage = defineLab<Page>({
  id: 'slotted-page', area: 'Storage internals', title: 'Slotted data page',
  description: 'Pack UTF-8 tuples into a 128-byte page. Its 8-byte header and 4-byte slots grow toward payloads allocated from the opposite edge.',
  initial: () => ({ payloadStart: PAGE_BYTES, slots: [], insertReserve: 0 }),
  invariants: [
    rule('Records never overlap', s => {
      const records = s.slots.filter(slot => slot !== null).sort((a, b) => a.offset - b.offset);
      return records.every((record, i) => record.offset >= (i ? records[i - 1].offset + records[i - 1].bytes : s.payloadStart));
    }),
    rule('Each slot records the true length of its value', s => s.slots.every(slot => !slot || slot.bytes === Buffer.byteLength(slot.value))),
  ],
  actions: [
    pageAction('insert', 'Insert tuple', 'Write text at the free-space boundary and point a vacant or newly allocated slot to it.', [value], (page, args) => {
      const contents = String(args.value);
      const bytes = Buffer.byteLength(contents);
      const vacant = page.slots.indexOf(null);
      const directoryGrowth = vacant < 0 ? SLOT_BYTES : 0;
      if (page.insertReserve && space(page).totalFree - bytes - directoryGrowth < page.insertReserve) {
        reject('This insertion would use space reserved for updates.');
      }
      const offset = allocate(page, bytes, directoryGrowth);
      const index = vacant < 0 ? page.slots.length : vacant;
      page.slots[index] = { offset, bytes, value: contents };
      return `Inserted ${bytes} bytes at offset ${offset} using slot ${index + 1}.`;
    }),
    pageAction('read-slot', 'Read tuple by slot', 'Follow a live slot directly to the current tuple offset.', [slot], (page, args) => {
      const tuple = liveSlot(page, Number(args.slot));
      return `Slot ${args.slot} points to offset ${tuple.offset}: ${tuple.value}`;
    }),
    pageAction('update', 'Update tuple', 'Overwrite a tuple in place when it fits. Otherwise allocate new bytes before releasing the old payload.', [
      slot, textField('value', 'Replacement text', 'invoice-7:paid'),
    ], (page, args) => {
      const tuple = liveSlot(page, Number(args.slot));
      const contents = String(args.value);
      const bytes = Buffer.byteLength(contents);
      const oldOffset = tuple.offset;
      const offset = bytes > tuple.bytes ? allocate(page, bytes, 0) : oldOffset;
      page.slots[Number(args.slot) - 1] = { offset, bytes, value: contents };
      const placement = oldOffset === offset ? 'in place' : `from offset ${oldOffset} to ${offset}`;
      return `Updated slot ${args.slot} ${placement}. The tuple now uses ${bytes} bytes.`;
    }),
    pageAction('delete', 'Delete tuple', 'Free the slot for reuse and leave its payload bytes fragmented until compaction.', [slot], (page, args) => {
      const tuple = liveSlot(page, Number(args.slot));
      page.slots[Number(args.slot) - 1] = null;
      return `Vacated slot ${args.slot} and left a ${tuple.bytes}-byte hole.`;
    }),
    pageAction('scan-prefix', 'Scan tuples by prefix', 'Walk the slot directory, skipping vacancies and returning live tuples whose text starts with the prefix.', [
      textField('prefix', 'Text prefix', 'invoice'),
    ], (page, args) => {
      const matches = page.slots.flatMap((tuple, i) => tuple?.value.startsWith(String(args.prefix)) ? [`slot ${i + 1} (${tuple.value})`] : []);
      return matches.length ? `Matched ${matches.join(', ')}.` : `No live tuple starts with ${args.prefix}.`;
    }),
    pageAction('inspect-space', 'Inspect page space', 'Account for directory bytes, contiguous free space, and holes. Estimate the largest new tuple that fits now.', [], page => {
      const { directoryEnd, contiguous, fragmented, totalFree } = space(page);
      const slotCost = page.slots.includes(null) ? 0 : SLOT_BYTES;
      const maxInsert = Math.max(0, Math.min(contiguous, totalFree - page.insertReserve) - slotCost);
      return `Header and directory: ${directoryEnd} bytes. Contiguous: ${contiguous} bytes. Fragmented: ${fragmented} bytes. Maximum insert payload now: ${maxInsert} bytes.`;
    }),
    pageAction('compact', 'Compact live payloads', 'Pack live tuples against the end of the page, update their offsets, and keep their slot numbers.', [], page => {
      const { fragmented } = space(page);
      page.payloadStart = PAGE_BYTES;
      for (const tuple of page.slots) {
        if (!tuple) continue;
        page.payloadStart -= tuple.bytes;
        tuple.offset = page.payloadStart;
      }
      return `Recovered ${fragmented} fragmented bytes as contiguous space. All live slot numbers stayed stable.`;
    }),
    pageAction('trim-directory', 'Trim empty tail slots', 'Return consecutive vacant slots at the end of the directory to contiguous free space.', [], page => {
      const before = page.slots.length;
      while (page.slots.length && page.slots[page.slots.length - 1] === null) page.slots.pop();
      const removed = before - page.slots.length;
      return `Trimmed ${removed} tail slots and returned ${removed * SLOT_BYTES} directory bytes.`;
    }),
    pageAction('set-reserve', 'Reserve update space', 'Set the minimum total free bytes that future inserts must leave. Updates can use those bytes.', [
      intField('bytes', 'Minimum free bytes after insert', 24, 0, PAGE_BYTES - HEADER_BYTES),
    ], (page, args) => {
      page.insertReserve = Number(args.bytes);
      return `Future inserts must leave ${page.insertReserve} free bytes for updates.`;
    }),
  ],
  example: [
    { action: 'insert' }, { action: 'insert', args: { value: 'invoice-8' } }, { action: 'update' },
    { action: 'delete', args: { slot: 2 } }, { action: 'inspect-space' }, { action: 'compact' },
    { action: 'trim-directory' }, { action: 'read-slot' },
  ],
});
