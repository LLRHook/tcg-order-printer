import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ORDER_RE } from '../core.js';
import { rehearse, scenarios } from '../rehearsal.js';

const expected = {
  first: 'pass', repeat: 'content', later: 'pass', replay: 'token',
  changed: 'pass', mismatch: 'mismatch', invalid: 'invalid', 'bad-id': 'invalid', queue: 'queue',
};

test('fictional slips distinguish a repeat at 15s, a new click at 16s and a replay at 60s', () => {
  assert.deepEqual(scenarios.map(s => s.id), Object.keys(expected));
  for (const { id, label } of scenarios) {
    const result = rehearse(id);
    assert.equal(result.kind, expected[id], label);
    if (id === 'bad-id') {
      assert.doesNotMatch(result.order, ORDER_RE);
      assert.match(result.title, /order number/);
      continue;
    }
    assert.match(result.order, ORDER_RE);
    if (id === 'mismatch') {
      assert.match(result.slip, ORDER_RE);
      assert.notEqual(result.slip, result.order);
    } else if (id === 'invalid') assert.equal(result.slip, 'Unreadable');
    else assert.equal(result.slip, result.order);
    assert.doesNotMatch(result.title, /ready|printed|connected|submitted/i);
  }
  assert.match(rehearse('repeat').detail, /15 seconds/);
  assert.match(rehearse('replay').detail, /128.*5 minutes/);
  assert.match(rehearse('changed').detail, /changed/);
  assert.match(rehearse('queue').detail, /Check the printer queue/);
  assert.throws(() => rehearse('unknown'), RangeError);
});

// Exercise the actual page entry points. Every unexpected Chrome API read
// fails, even if a caller later catches the exception.
test('opening the popup and rehearsing every case makes no calls or submissions', async t => {
  const calls = [];
  const unexpected = name => { calls.push(name); throw new Error(name); };
  const runtime = {
    id: 'fictional-extension',
    getManifest: () => ({ version: '0.0.0' }),
    sendMessage: async message => {
      calls.push(message);
      return { ok: true, printer: 'Fictional printer' };
    },
  };
  const guard = obj => new Proxy(obj, {
    get(target, key) { return Object.hasOwn(target, key) ? target[key] : unexpected(key); },
  });
  function addGlobal(key, value) {
    assert.equal(key in globalThis, false);
    globalThis[key] = value;
    t.after(() => { delete globalThis[key]; });
  }
  addGlobal('chrome', guard({ runtime: guard(runtime) }));
  t.mock.method(globalThis, 'fetch', () => unexpected('fetch'));
  addGlobal('print', () => unexpected('print'));
  addGlobal('Option', class {
    constructor(label, value) { this.label = label; this.value = value; }
  });
  const nodes = new Map();
  const get = id => nodes.get(id);
  addGlobal('document', {
    getElementById: get,
    querySelectorAll: selector => { assert.equal(selector, '[data-copy]'); return []; },
  });
  function load(name) {
    nodes.clear();
    const html = readFileSync(new URL(`../${name}.html`, import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<form\b|type="submit"/i);
    for (const [tag, id] of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
      nodes.set(id, {
        hidden: tag.includes(' hidden'), dataset: {}, options: [],
        add(option) { this.options.push(option); this.value ??= option.value; },
        addEventListener(type, listener) { this[type] = listener; },
        setAttribute(key, value) { this[key] = value; },
      });
    }
  }
  load('popup');
  await import('../popup.js');
  load('setup');
  await import('../setup.js');
  assert.equal(get('installation').hidden, true);
  assert.equal(get('outcome').dataset.kind, 'pass');
  for (const option of get('scenario').options) {
    get('scenario').value = option.value;
    get('scenario').change();
    assert.equal(get('outcome').dataset.kind, expected[option.value]);
    await get('check').click(); // Even a programmatic click while hidden is inert.
  }
  get('connect').click();
  assert.equal(get('rehearsal').hidden, true);
  assert.deepEqual(calls, []);
  await get('check').click();
  assert.deepEqual(calls, [{ type: 'TCGPRINT_PING' }]);
  assert.equal(get('status-title').textContent, 'Helper connected');
  get('offline').click();
  assert.equal(get('installation').hidden, true);
  get('scenario').change();
  assert.equal(calls.length, 1);
});
