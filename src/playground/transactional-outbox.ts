import { action, defineLab, intField, reject, textField, rule } from './model.js';

interface Credit { event: string; account: string; units: number }
interface Balance { account: string; units: number }
interface Outbox {
  staged: Credit[] | null;
  ledger: Balance[];
  rows: { credit: Credit; attempts: number; sent: boolean }[];
  nextReceipt: number;
  relay: { row: number; receipt: number; published: boolean } | null;
  broker: Credit[];
  consumer: { next: number; seen: string[]; balances: Balance[]; duplicates: number };
}

function addCredit(balances: Balance[], credit: Credit) {
  const balance = balances.find(entry => entry.account === credit.account);
  if (balance) balance.units += credit.units;
  else balances.push({ account: credit.account, units: credit.units });
}

function currentClaim(s: Outbox, receipt: number) {
  if (!s.relay || s.relay.receipt !== receipt) reject('Use the receipt of the current relay claim.');
  return s.relay;
}

const op = action<Outbox>;
const receiptField = intField('receipt', 'Relay claim receipt', 1, 1, 60);

export const transactionalOutbox = defineLab<Outbox>({
  id: 'transactional-outbox', title: 'Transactional outbox', area: 'Message delivery',
  description: 'Commit account credits and their outbox events together. Follow one FIFO relay across a crash and see how an idempotent consumer handles duplicate publications.',
  initial: () => ({
    staged: null, ledger: [], rows: [], nextReceipt: 1, relay: null, broker: [],
    consumer: { next: 0, seen: [], balances: [], duplicates: 0 },
  }),
  invariants: [
    rule('Every ledger change has an outbox row, and nothing else does', s => {
      const total = (credits: { units: number }[]) => credits.reduce((sum, credit) => sum + credit.units, 0);
      return total(s.ledger) === total(s.rows.map(row => row.credit));
    }),
    rule('The consumer applies each event once', s => new Set(s.consumer.seen).size === s.consumer.seen.length
      && s.consumer.balances.reduce((sum, balance) => sum + balance.units, 0)
        === s.rows.filter(row => s.consumer.seen.includes(row.credit.event)).reduce((sum, row) => sum + row.credit.units, 0)),
  ],
  actions: [
    op('begin', 'Begin a database transaction', 'Open a private write set for up to six account credits.', [], s => {
      if (s.staged) reject('Finish the open transaction first.');
      s.staged = [];
      return 'Opened a transaction. Its staged credits are invisible to the relay.';
    }),
    op('stage', 'Stage a credit and event', 'Pair a positive account credit with a unique event ID in the open transaction.', [
      textField('event', 'Event ID', 'credit-1'), textField('account', 'Account', 'store'), intField('units', 'Credit units', 7, 1, 1000),
    ], (s, a) => {
      const staged = s.staged ?? reject('Begin a transaction before staging a credit.');
      if (staged.some(c => c.event === a.event) || s.rows.some(r => r.credit.event === a.event)) reject('Choose a new event ID.');
      if (staged.length >= 6 || s.rows.length + staged.length >= 24) reject('The lab permits six credits per transaction and 24 committed events per run.');
      staged.push({ event: String(a.event), account: String(a.account), units: Number(a.units) });
      return `Staged ${a.units} units for ${a.account} with event ${a.event}.`;
    }),
    op('commit', 'Commit credits and outbox rows', 'Make every staged credit and its matching pending row durable in one database commit.', [], s => {
      if (!s.staged?.length) reject('Stage at least one credit before committing.');
      const credits = s.staged;
      for (const credit of credits) {
        addCredit(s.ledger, credit);
        s.rows.push({ credit, attempts: 0, sent: false });
      }
      s.staged = null;
      return `Committed ${credits.length} credits and ${credits.length} pending outbox rows together.`;
    }),
    op('rollback', 'Roll back the transaction', 'Discard all staged credits and release their event IDs for reuse.', [], s => {
      const staged = s.staged ?? reject('Begin a transaction before rolling it back.');
      s.staged = null;
      return `Rolled back ${staged.length} staged credits and their events.`;
    }),
    op('claim', 'Claim the next outbox row', 'Reserve the oldest unsent event for the single relay. Each attempt gets a fresh receipt.', [], s => {
      if (s.relay) reject('Confirm the active relay claim or simulate a crash first.');
      const index = s.rows.findIndex(row => !row.sent);
      if (index < 0) reject('Commit a pending outbox event first.');
      const row = s.rows[index];
      row.attempts++;
      s.relay = { row: index, receipt: s.nextReceipt++, published: false };
      return `Claimed ${row.credit.event}, attempt ${row.attempts}, receipt ${s.relay.receipt}.`;
    }),
    op('publish', 'Publish to the broker', 'Append one durable broker message for this claim. The database still records the event as unsent.', [receiptField], (s, a) => {
      const relay = currentClaim(s, Number(a.receipt));
      if (relay.published) reject('This claim has already published its message.');
      if (s.broker.length >= 60) reject('This run has reached its 60-message broker limit.');
      const credit = s.rows[relay.row].credit;
      s.broker.push({ ...credit });
      relay.published = true;
      return `Broker accepted ${credit.event} at offset ${s.broker.length - 1}. The outbox row still awaits confirmation.`;
    }),
    op('confirm', 'Mark the event as sent', 'After the broker accepts the message, persist the sent marker and release the relay claim.', [receiptField], (s, a) => {
      const relay = currentClaim(s, Number(a.receipt));
      if (!relay.published) reject('Publish the claimed message before confirming it.');
      const row = s.rows[relay.row];
      row.sent = true;
      s.relay = null;
      return `Marked ${row.credit.event} as sent. The relay can claim the next row.`;
    }),
    op('crash', 'Crash the relay', 'Drop the active claim before the sent marker is durable. The broker retains any accepted message.', [], s => {
      const relay = s.relay ?? reject('Claim a row before crashing the relay.');
      s.relay = null;
      return relay.published ? 'The broker kept its copy. Reclaiming this row can publish a duplicate.'
        : 'The relay crashed before publication. Its pending row can be reclaimed.';
    }),
    op('consume', 'Consume one broker message', 'Read the next offset. Atomically record a new event ID and apply its credit, or skip an ID already processed.', [], s => {
      const consumer = s.consumer;
      const credit = s.broker[consumer.next] ?? reject('Publish a message before consuming the next offset.');
      consumer.next++;
      if (consumer.seen.includes(credit.event)) {
        consumer.duplicates++;
        return `Skipped duplicate event ${credit.event} at offset ${consumer.next - 1}.`;
      }
      consumer.seen.push(credit.event);
      addCredit(consumer.balances, credit);
      return `Applied ${credit.units} units for ${credit.account} and recorded event ${credit.event}.`;
    }),
  ],
  example: [
    { action: 'begin' }, { action: 'stage' }, { action: 'commit' }, { action: 'claim' }, { action: 'publish' },
    { action: 'consume' }, { action: 'crash' }, { action: 'claim' }, { action: 'publish', args: { receipt: 2 } },
    { action: 'confirm', args: { receipt: 2 } }, { action: 'consume' },
  ],
});
