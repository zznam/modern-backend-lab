import { describe, expect, it } from 'vitest';
import { recordsTools } from '../public/artifact-tools/records.js';
import { execute } from '../public/artifact-tools/model.js';

const tools = new Map(recordsTools.map(t => [t.id, t]));
const j = JSON.stringify;
function run(id, source, parameter = '') {
  const tool = tools.get(id);
  const result = execute(tool, source, parameter);
  return tool.format === 'json' ? JSON.parse(result) : result;
}

const cases = [
  ['json-pointer-read', '{"a/b":{"~x":[false]}}', '/a~1b/~0x/0', false],
  ['json-merge-patch', '{"a":{"v":1,"w":2},"x":[1]}', '{"a":{"v":null},"x":[3]}', { a: { w: 2 }, x: [3] }],
  ['json-change-report', '{"a/b":{"x":1},"old":null}', '{"a/b":{"x":5},"new":false}', [
    { path: '/a~1b/x', kind: 'changed', before: 1, after: 5 }, { path: '/old', kind: 'removed', before: null }, { path: '/new', kind: 'added', after: false },
  ]],
  ['json-leaf-inventory', '{"~":[{},[],null]}', '', [{ path: '/~0/0', value: {} }, { path: '/~0/1', value: [] }, { path: '/~0/2', value: null }]],
  ['json-project-pointers', '[{"active":false}]', '{"enabled":"/0/active"}', { enabled: false }],
  ['json-dependency-order', '[{"id":"d","dependsOn":["b","c"]},{"id":"c","dependsOn":["a"]},{"id":"a","dependsOn":[]},{"id":"b","dependsOn":["a"]}]', '', ['a','c','b','d']],
  ['json-reverse-map', '{"a":"","b":"","c":"group"}', '', { '': ['a','b'], group: ['c'] }],
  ['json-apply-edits', '{"q":[2,4]}', '[{"op":"test","path":"/q","value":[2,4]},{"op":"add","path":"/q/1","value":3},{"op":"replace","path":"/q/0","value":1},{"op":"remove","path":"/q/2"}]', {q:[1,3]}],
  ['json-omit-null-members', '[{"x":null,"q":[null]},"",false,0]', '', [{ q: [null] },'',false,0]],
  ['json-fill-defaults', '{"a":null,"b":{"x":false}}', '{"a":5,"b":{"x":true,"y":2},"c":[]}', { a: null, b: {x:false,y:2}, c:[] }],
  ['csv-to-records', '\uFEFFname,quote\r\n"A, B","hi ""you""\nagain"\r\n', '', [{name:'A, B',quote:'hi "you"\nagain'}]],
  ['records-to-csv', j([{k:0,v:'a,b'},{v:'q"',k:false}]), '', 'k,v\r\n0,"a,b"\r\nfalse,"q"""'],
  ['csv-markdown-table', 'city,x\nA|B,<p>', '', '| city | x |\n| --- | --- |\n| A\\|B | &lt;p&gt; |'],
  ['csv-check-layout', 'id,,id\n1,2\n', '', [{row:1,column:2,message:'Empty header'},{row:1,column:3,message:'Duplicate header'},{row:2,expected:3,actual:2,message:'Row width mismatch'}]],
  ['csv-transpose', 'a,b,c\nd,e,f', '', 'a,d\r\nb,e\r\nc,f'],
  ['csv-to-tsv', 'name,value\nA,"one\ttwo"', '', 'name\tvalue\r\nA\t"one\ttwo"'],
  ['csv-select-columns', 'x,y,z\n1,2,3', '["z","x"]', 'z,x\r\n3,1'],
  ['csv-union-tables', j({left:'a,b\nx,y',right:'c,a\n1,2'}), '', 'a,b,c\r\nx,y,\r\n2,,1'],
  ['ndjson-collect', 'null\n\n0\r\n["x"]\n', '', [null,0,['x']]],
  ['ndjson-emit', '[{},true,["x"]]', '', '{}\ntrue\n["x"]'],
  ['ndjson-diagnose', '\r\n0\nnull\n', '', []],
  ['ndjson-materialize-patches', '{"id":1,"patch":{"a":1,"b":{"c":true}}}\n{"id":"1","patch":[0]}\n{"id":1,"patch":{"a":null,"b":{"d":false}}}', '', [{id:1,document:{b:{c:true,d:false}}},{id:'1',document:[0]}]],
  ['ndjson-bulk-batches', '"a"\nnull\nfalse\n0', '3', '["a",null,false]\n[0]'],
  ['ndjson-field-profile', '{"a":false}\n{"b":[],"a":null}', '', [{field:'a',present:2,missing:0,types:['boolean','null']},{field:'b',present:1,missing:1,types:['array']}]],
  ['records-deduplicate', '[{"k":1,"v":"x"},{"k":"1"},{"k":1,"v":"y"}]', 'k', [{k:1,v:'x'},{k:'1'}]],
  ['records-group', '[{"a":false,"x":1},{"a":true},{"a":false}]', 'a', [{key:false,records:[{a:false,x:1},{a:false}]},{key:true,records:[{a:true}]}]],
  ['records-sort-keys', '[{"a":1,"b":"z"},{"a":null,"b":"q"},{"a":1,"b":"a"}]', '["a","b"]', [{a:null,b:'q'},{a:1,b:'a'},{a:1,b:'z'}]],
  ['records-left-join', '{"left":[{"key":false},{"key":0}],"right":[{"key":0,"v":1}]}', 'key', [{left:{key:false},right:null},{left:{key:0},right:{key:0,v:1}}]],
  ['records-reconcile', '{"left":[{"k":2},{"k":1,"v":0},{"k":3}],"right":[{"k":3},{"v":1,"k":1},{"k":4}]}', 'k', {added:[{k:4}],removed:[{k:2}],changed:[{before:{k:1,v:0},after:{v:1,k:1}}]}],
  ['records-duplicate-keys', '[{"x":1,"y":2},{"x":1,"y":"2"},{"x":1,"y":2}]', '["x","y"]', [{key:[1,2],rows:[1,3]}]],
  ['records-foreign-key-check', '{"parents":[{"name":"a"}],"children":[{"ref":null},{"ref":"a"},{"ref":"b"}]}', '{"parentKey":"name","foreignKey":"ref"}', [{row:3,key:'b'}]],
  ['records-unpivot', '[{"tag":false,"p":null,"q":[0]}]', 'tag', [{id:false,field:'p',value:null},{id:false,field:'q',value:[0]}]],
  ['records-pivot', '[{"id":1,"field":"p","value":{"x":1}},{"id":"1","field":"p","value":null}]', '', [{id:1,p:{x:1}},{id:'1',p:null}]],
  ['records-rename-fields', '[{"x":1,"y":2}]', '{"x":"y","y":"x"}', [{y:1,x:2}]],
  ['records-required-fields', '[{"x":null,"z":false},{"y":0}]', '["x","z"]', [{row:2,missing:['x','z']}]],
];

describe('Record artifacts', () => {
  it('has independent examples for every operation', () => {
    expect(cases).toHaveLength(35);
    expect(new Set(cases.map(([id]) => id))).toEqual(new Set(tools.keys()));
  });
  it.each(cases)('%s transforms the supplied input', (id, s, p, expected) => {
    expect(run(id,s,p)).toEqual(expected);
  });
  it.each([
    ['json-pointer-read','[1]','/01'], ['json-pointer-read','{}','/__proto__'], ['json-pointer-read','{}','/~2'],
    ['json-change-report','no','{}'], ['json-project-pointers','{}','{"v":"/missing"}'],
    ['json-dependency-order','[{"id":"a","dependsOn":["a"]}]',''], ['json-dependency-order','[{"id":"a","dependsOn":["b"]}]',''],
    ['json-reverse-map','{"x":4}',''], ['json-apply-edits','{}','[{"op":"replace","path":"/a","value":1}]'],
    ['json-apply-edits','{}','[{"op":"test","path":"","value":true}]'], ['json-apply-edits','[]','[{"op":"add","path":"/2","value":"x"}]'],
    ['json-fill-defaults','null','{}'], ['csv-to-records','x,x\n1,2',''], ['csv-to-records','x\n"x',''], ['csv-to-records','x\na"b',''],
    ['csv-to-records','x\n"x"bad',''], ['records-to-csv','[{"a":1},{"b":2}]',''], ['records-to-csv','[{"a":null}]',''],
    ['csv-transpose','a,b\nc',''], ['csv-select-columns','a,b\n1,2','["c"]'], ['csv-union-tables','{"left":"x"}',''],
    ['ndjson-collect','1\n\n{',''], ['ndjson-materialize-patches','{"id":"a"}',''], ['ndjson-bulk-batches','{}','0'],
    ['ndjson-field-profile','null',''], ['records-sort-keys','[{"k":1},{"k":"2"}]','["k"]'],
    ['records-left-join','{"left":[],"right":[{"x":1},{"x":1}]}','x'], ['records-reconcile','{"left":[{}],"right":[]}','id'],
    ['records-duplicate-keys','[{"k":null}]','["k"]'], ['records-foreign-key-check','{"parents":[],"children":[{}]}','{"foreignKey":"a","parentKey":"b"}'],
    ['records-pivot','[{"id":"k","field":"id","value":1}]',''], ['records-pivot','[{"id":1,"field":"x","value":0},{"id":1,"field":"x","value":0}]',''],
    ['records-rename-fields','[{"a":1,"b":2}]','{"a":"b"}'], ['records-required-fields','[{}]','["x","x"]'],
  ])('%s rejects malformed or ambiguous input %#', (id,s,p) => { expect(() => run(id,s,p)).toThrow(); });

  it('round-trips trailing empty rows in a single-column CSV', () => {
    const rows = [{key:'one'},{key:''},{key:''}];
    expect(run('csv-to-records',run('records-to-csv',j(rows)))).toEqual(rows);
  });
  it('returns physical line numbers across blank and malformed lines', () => {
    expect(run('ndjson-diagnose','true\n\r\n{\n{}\n[no]\n')).toMatchObject([{line:3},{line:5}]);
    expect(() => run('ndjson-collect','true\n\n{')).toThrow(/Line 3/);
  });
  it('accepts prototype-named keys as ordinary data', () => {
    const result = run('json-merge-patch','{}','{"__proto__":{"flag":true},"constructor":"own"}');
    expect(Object.hasOwn(result,'__proto__')).toBe(true);
    expect(result.__proto__).toEqual({flag:true});
    expect(result.constructor).toBe('own');
    expect({}.flag).toBeUndefined();
    expect(run('records-pivot','[{"id":1,"field":"__proto__","value":7}]')[0].__proto__).toBe(7);
  });
  it('bounds expansion for sparse table union and large repeated JSON Pointer prefixes', () => {
    const header = Array.from({length:200}, (_,i) => 'c'+i).join(',');
    const skinny = 'k\n' + '1\n'.repeat(200);
    expect(() => run('csv-union-tables',j({left:header,right:skinny}))).toThrow(/cells/);
    expect(() => run('json-leaf-inventory',j({['x'.repeat(2000)]:Array(200).fill(1)}))).toThrow(/limit/);
  });
});
