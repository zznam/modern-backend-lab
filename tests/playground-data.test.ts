import { describe, expect, it } from 'vitest';
import { dataLabs } from '../src/playground/data.js';
import { replay, type Command } from '../src/playground/model.js';

function step(action: string, args: NonNullable<Command['args']>): Command { return { action, args }; }
function run(labId: string, ...actions: (string | Command)[]) {
  const lab = dataLabs.find(item => item.id === labId)!;
  return replay(lab, actions.map(item => typeof item === 'string' ? { action: item } : item));
}

describe('data management practice catalog', () => {
  it.each(dataLabs)('$id exposes nine unique operations and a valid example', lab => {
    expect(new Set(lab.actions.map(op => op.id)).size).toBe(9);
    const session = replay(lab, lab.example);
    expect(session.steps.length).toBe(lab.example.length);
    expect(session.steps.every(step => step.observation.length > 0)).toBe(true);
  });
});

describe('ledger transactions', () => {
  const id = 'ledger-transactions';
  it('keeps writes private and commits the state at the retained savepoint', () => {
    const { steps, state } = run(id, 'begin', 'insert', 'savepoint', 'adjust', step('savepoint', { name: 'younger' }),
      step('delete', { account: 'reserve' }), 'rollback-to', 'release', 'commit');
    const balances = [{ name: 'stock', cents: 1000 }, { name: 'reserve', cents: 500 }];
    expect(steps[4].state).toMatchObject({ committed: [balances[0]], pending: [{ name: 'stock', cents: 900 }, balances[1]] });
    expect(steps[5].state).toMatchObject({ pending: [{ name: 'stock', cents: 900 }] });
    expect(steps[6].state).toMatchObject({ pending: balances, savepoints: [{ name: 'before-edit' }] });
    expect(steps[7].state).toMatchObject({ savepoints: [], pending: balances });
    expect(state).toEqual({ committed: balances, pending: null, savepoints: [] });
  });
  it('releasing a parent removes nested savepoints and abort discards all staged writes', () => {
    const { state, steps } = run(id, 'begin', 'savepoint', 'adjust', step('savepoint', { name: 'child' }), 'release', 'rollback');
    expect(steps[4].state).toMatchObject({ pending: [{ cents: 900 }], savepoints: [] });
    expect(state).toEqual({ committed: [{ name: 'stock', cents: 1000 }], pending: null, savepoints: [] });
  });
  it('requires an active transaction, existing savepoints, unique account names and solvent balances', () => {
    expect(() => run(id, 'commit')).toThrow(/Begin a transaction/);
    expect(() => run(id, 'begin', 'begin')).toThrow(/already open/);
    expect(() => run(id, 'begin', 'rollback-to')).toThrow(/No active savepoint/);
    expect(() => run(id, 'begin', 'insert', 'insert')).toThrow(/already exists/);
    expect(() => run(id, 'begin', step('adjust', { delta: -1001 }))).toThrow(/overdraw/);
  });
});

describe('index planner', () => {
  const id = 'index-planner';
  const built = ['create-index', 'build-batch', 'build-batch', 'analyze'];
  it('keeps unfinished indexes hidden and only selects a ready index for selective queries', () => {
    const { steps } = run(id, 'create-index', 'build-batch', 'explain', 'build-batch', 'analyze', 'execute',
      step('execute', { value: 'east' }), 'visibility', 'execute', step('visibility', { visibility: 'visible' }), 'drop-index', 'explain');
    expect(steps[2].state).toMatchObject({ lastPlan: { method: 'table scan' } });
    expect(steps[5].state).toMatchObject({ lastExecution: { method: 'index lookup', ids: [7], examined: 1 } });
    expect(steps[6].state).toMatchObject({ lastExecution: { method: 'table scan', ids: [1, 2, 3, 4, 5, 6], examined: 8 } });
    expect(steps[8].state).toMatchObject({ lastExecution: { method: 'table scan', ids: [7], examined: 8 } });
    expect(steps[11].state).toMatchObject({ indexes: [], lastPlan: { method: 'table scan' } });
  });
  it('captures concurrent writes during the build and keeps the index consistent on later writes', () => {
    const { steps } = run(id, 'create-index', 'build-batch', step('delete', { id: 1 }), 'insert',
      step('build-batch', { size: 20 }), 'analyze', 'execute', 'insert', 'delete', 'execute', 'analyze',
      step('execute', { value: 'east' }));
    expect(steps[6].state).toMatchObject({ lastExecution: { ids: [7, 9] } });
    expect(steps[9].state).toMatchObject({ lastExecution: { ids: [9, 10] } });
    expect(steps[11].state).toMatchObject({ lastExecution: { ids: [2, 3, 4, 5, 6] } });
  });
  it('uses the latest index entries even with stale statistics', () => {
    const { steps } = run(id, ...built, 'insert', 'execute', 'analyze', 'explain');
    expect(steps[5].state).toMatchObject({ lastPlan: { estimatedMatches: 1 }, lastExecution: { ids: [7, 9] } });
    expect(steps[7].state).toMatchObject({ lastPlan: { estimatedMatches: 2 } });
  });
  it('protects index lifecycle transitions', () => {
    expect(() => run(id, 'build-batch')).toThrow(/Create an index/);
    expect(() => run(id, 'create-index', 'create-index')).toThrow(/already exists/);
    expect(() => run(id, 'create-index', 'visibility')).toThrow(/Finish the index build/);
    expect(() => run(id, ...built, 'build-batch')).toThrow(/already finished/);
  });
});

describe('schema rollout', () => {
  const id = 'schema-rollout';
  const prepared = ['expand', 'insert', 'dual-write', 'insert', 'backfill', 'backfill', 'validate'];
  it('backfills legacy writes in bounded batches and retains new invoices through cutover', () => {
    const { steps, state } = run(id, ...prepared, 'switch-reads', 'enforce', 'contract', step('insert', { cents: 921 }));
    expect(steps[1].state).toMatchObject({ rows: expect.arrayContaining([{ id: 4, legacyCents: 700, amountMinor: null }]) });
    expect(steps[3].state).toMatchObject({ rows: expect.arrayContaining([{ id: 5, legacyCents: 700, amountMinor: 700 }]) });
    expect(steps[4].state).toMatchObject({ rows: expect.arrayContaining([{ id: 3, legacyCents: 250, amountMinor: null }]) });
    expect(state).toMatchObject({ phase: 'contracted', writeMode: 'new', readColumn: 'amountMinor', required: true,
      rows: [125, 400, 250, 700, 700, 921].map((amountMinor, index) => ({ id: index + 1, amountMinor })) });
    expect(state).not.toHaveProperty('rows.0.legacyCents');
  });
  it('can revert even after a read cutover while both columns still exist', () => {
    const { state } = run(id, ...prepared, 'switch-reads', 'enforce', 'revert');
    expect(state).toEqual({ phase: 'legacy', writeMode: 'legacy', readColumn: 'legacyCents', validated: false, required: false,
      rows: [125, 400, 250, 700, 700].map((legacyCents, index) => ({ id: index + 1, legacyCents })) });
  });
  it('blocks premature changes and a rollback after destructive contract', () => {
    expect(() => run(id, 'backfill')).toThrow(/expanded schema/);
    expect(() => run(id, 'expand', 'validate')).toThrow(/Enable dual writes/);
    expect(() => run(id, 'expand', 'dual-write', 'validate')).toThrow(/still need matching/);
    expect(() => run(id, ...prepared, 'enforce', 'contract')).toThrow(/switch readers/);
    expect(() => run(id, ...prepared, 'switch-reads', 'enforce', 'contract', 'revert')).toThrow(/expanded schema/);
  });
});

describe('versioned bucket', () => {
  const id = 'versioned-bucket';
  it('restores historical contents and permits removing a delete marker to reveal the previous version', () => {
    const { state, steps } = run(id, 'put', step('put', { contents: 'revised' }), 'delete', step('read', { version: 1 }),
      step('purge', { version: 3 }), 'read', 'restore', 'read');
    expect(steps[3].state).toMatchObject({ lastRead: { id: 1, contents: 'order,total' } });
    expect(steps[5].state).toMatchObject({ lastRead: { id: 2, contents: 'revised' } });
    expect(state).toMatchObject({ nextId: 5, lastRead: { id: 4, contents: 'order,total' } });
  });
  it('expires only sufficiently old, noncurrent temporary versions outside retention', () => {
    const { steps } = run(id, 'put', 'tag', step('retain', { days: 2 }), 'delete', step('put', { key: 'second' }),
      step('tag', { key: 'second', version: 3 }), 'advance', 'expire', 'advance', step('expire', { age: 3 }), 'expire');
    expect(steps[7].observation).toContain('Expired 0');
    expect(steps[9].observation).toContain('Expired 0');
    expect(steps[10].observation).toContain('Expired 1');
    expect(steps[10].state).toMatchObject({ versions: [{ id: 2, contents: null }, { id: 3, key: 'second' }] });
  });
  it('checks object identity, markers and retention on each version', () => {
    expect(() => run(id, 'put', 'delete', 'read')).toThrow(/delete marker/);
    expect(() => run(id, 'put', 'retain', 'purge')).toThrow(/Retention protects/);
    expect(() => run(id, 'put', 'retain', step('retain', { days: 1 }))).toThrow(/extends/);
    expect(() => run(id, 'put', step('read', { key: 'missing', version: 1 }))).toThrow(/No matching/);
    const { state } = run(id, step('put', { key: '__proto__' }), step('read', { key: '__proto__' }));
    expect(state).toMatchObject({ lastRead: { key: '__proto__', id: 1 } });
  });
});
