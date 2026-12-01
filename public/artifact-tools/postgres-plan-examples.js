export const plan = (node, extra = {}) => [{ Plan: node, ...extra }];
export const example = (node, extra) => JSON.stringify(plan(node, extra), null, 2);

export const nested = {
  'Node Type': 'Nested Loop', 'Join Type': 'Inner', 'Plan Rows': 8, 'Actual Rows': 12, 'Actual Loops': 1,
  'Actual Total Time': 0.8, Plans: [
    { 'Node Type': 'Seq Scan', 'Parent Relationship': 'Outer', Schema: 'public', 'Relation Name': 'orders',
      Alias: 'o', Filter: '(state = \'open\'::text)', 'Rows Removed by Filter': 15, 'Plan Rows': 4,
      'Actual Rows': 4, 'Actual Loops': 1, 'Actual Total Time': 0.2 },
    { 'Node Type': 'Index Scan', 'Parent Relationship': 'Inner', 'Relation Name': 'items', Alias: 'i',
      'Index Name': 'items_order_idx', 'Index Cond': '(order_id = o.id)', 'Scan Direction': 'Forward',
      'Plan Rows': 2, 'Actual Rows': 3, 'Actual Loops': 4, 'Actual Total Time': 0.1 },
  ],
};
export const parallel = {
  'Node Type': 'Gather', 'Workers Planned': 3, 'Workers Launched': 2,
  Plans: [{ 'Node Type': 'Seq Scan', 'Parent Relationship': 'Outer', 'Parallel Aware': true,
    'Relation Name': 'events', 'Actual Rows': 40, 'Actual Loops': 3,
    Workers: [{ 'Worker Number': 0, 'Actual Rows': 47, 'Actual Loops': 1 },
      { 'Worker Number': 1, 'Actual Rows': 41, 'Actual Loops': 1 }] }],
};
