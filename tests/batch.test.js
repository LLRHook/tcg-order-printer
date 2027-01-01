import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Run the exact classic script loaded by batch.html. There is no browser,
// native messaging or network API in this context.
const api = vm.createContext({});
vm.runInContext(readFileSync(new URL('../batch.js', import.meta.url), 'utf8'), api);
const {groupOrders, positions, makePlan, fromText, fromFile} = api;
const copy = value => JSON.parse(JSON.stringify(value));

test('the capacity applies to slip pages before adding one label per order', () => {
  const plan = fromText('60,\n 4');
  assert.equal(plan.inputPages, 64);
  assert.equal(plan.outputPages, 66);
  const {groups, blocked} = groupOrders(plan);
  assert.equal(blocked, null);
  assert.deepEqual(copy(groups), [{first: 0, pages: 64, labels: 2}]);
  assert.deepEqual(copy(positions(plan, groups[0])), [
    {order: 1, start: 1, end: 60, label: 61},
    {order: 2, start: 62, end: 65, label: 66},
  ]);
  const singles = makePlan(Array(64).fill(1));
  assert.equal(singles.outputPages, 128);
  assert.equal(groupOrders(singles).groups.length, 1);
});

test('one extra page can require a new export with its own sheet numbering', () => {
  const plan = fromText('60 5');
  const {groups} = groupOrders(plan);
  assert.equal(groups.length, 2);
  assert.deepEqual(copy(positions(plan, groups[1])), [{order: 2, start: 1, end: 5, label: 6}]);
});

test('never recommends partial output if one order is too large', () => {
  const plan = makePlan([20, 40, 65, 1]);
  assert.deepEqual(copy(groupOrders(plan)), {blocked: 3, groups: []});
});

test('manual counts leave page order unknown while a helper flag is preserved', () => {
  const manual = fromText('2, 1');
  assert.equal(manual.interleaved, null);
  for (const flag of [null, true, false]) {
    const plan = {...manual, interleaved: flag};
    assert.deepEqual(copy(fromFile(JSON.stringify(plan))), copy(plan));
  }
});

test('invalid counts, inconsistent totals and extra fields fail', () => {
  for (const value of ['', ',', '1,,2', '1, ,2', '-2', '+1', '03', '1.5', '1e6', 'a', '1000000']) {
    assert.throws(() => fromText(value));
  }
  const plan = fromText('4 5 6');
  for (const invalid of [
    {format:'other'}, {address:'not a plan'}, {inputPages:3}, {outputPages:15}, {interleaved:'yes'},
    {slips:[]}, {slips:[2,0,13]}, {slips:['4',5,6]}, {slips:Array(5001).fill(1)},
  ]) assert.throws(() => fromFile(JSON.stringify({...plan, ...invalid})));
  assert.throws(() => fromFile(' '.repeat(256 * 1024 + 1)));
  assert.equal(groupOrders(makePlan(Array(5000).fill(64))).groups.length, 5000);
});

function minimum(counts) {
  const best = [0];
  for (let i = 1; i <= counts.length; i++) {
    let total = 0;
    best[i] = Infinity;
    for (let j = i - 1; j >= 0; j--) {
      total += counts[j];
      if (total > 64) break;
      best[i] = Math.min(best[i], 1 + best[j]);
    }
  }
  return best[counts.length];
}

test('all short combinations agree with independent minimum grouping and label positions', () => {
  const values = [1, 2, 31, 32, 33, 64];
  for (let seed = 0; seed < values.length ** 5; seed++) {
    const counts = Array.from({length: 5}, (_, i) => values[Math.floor(seed / values.length ** i) % values.length]);
    const plan = makePlan(counts);
    const {groups} = groupOrders(plan);
    assert.equal(groups.length, minimum(counts));
    let order = 0;
    let sheets = 0;
    for (const group of groups) {
      assert.ok(group.pages <= 64);
      let cursor = 1;
      for (const row of positions(plan, group)) {
        assert.equal(row.order, order + 1);
        assert.equal(row.start, cursor);
        assert.equal(row.end, cursor + counts[order] - 1);
        assert.equal(row.label, row.end + 1);
        cursor = row.label + 1;
        order++;
      }
      assert.equal(cursor - 1, group.pages + group.labels);
      sheets += cursor - 1;
    }
    assert.equal(order, counts.length);
    assert.equal(sheets, plan.outputPages);
  }
});
