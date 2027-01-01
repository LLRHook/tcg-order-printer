import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initBackground } from '../background.js';
import { HOST } from '../core.js';
import { rehearse } from '../rehearsal.js';

const ORDER_A = 'ABCD1234-EF5678-9ABCD';
const ORDER_B = 'WXYZ9876-AB1234-5CDEF';
const FIXTURE_B64 = fs.readFileSync(new URL('./fixtures/other-order-slip.pdf', import.meta.url)).toString('base64');

function makeOrderId(i) {
  const hex = i.toString(16).toUpperCase().padStart(8, '0');
  const mid = (i * 7 + 13).toString(16).toUpperCase().padStart(6, '0').slice(-6);
  const end = (i * 11 + 3).toString(16).toUpperCase().padStart(5, '0').slice(-5);
  return `${hex}-${mid}-${end}`;
}

function makeUuid(i) {
  return `11111111-2222-4333-8444-${i.toString(16).padStart(12, '0')}`;
}

function makePdfBase64(tag) {
  return Buffer.from(`%PDF-1.4\n% synthetic ${tag}\n%%EOF\n`).toString('base64');
}

function createHarness({ nativeHandler, tabs = [], startTime = 1_700_000_000_000, options = {} } = {}) {
  let clock = startTime;
  const sessionStore = new Map();
  const localStore = new Map();
  const tabsMap = new Map(tabs.map(t => [t.id, { ...t }]));
  const nativeCalls = [];
  const tabMessages = [];
  const createdTabs = [];
  const listeners = {
    installed: [],
    message: [],
    tabRemoved: [],
    tabUpdated: [],
    downloadChanged: [],
  };
  let downloadItems = new Map();

  const chromeApi = {
    runtime: {
      id: 'ext-test-id',
      OnInstalledReason: { INSTALL: 'install', UPDATE: 'update' },
      getManifest: () => ({ version: '1.1.0' }),
      getURL: (p) => `chrome-extension://ext-test-id/${p}`,
      onInstalled: { addListener: fn => listeners.installed.push(fn) },
      onMessage: { addListener: fn => listeners.message.push(fn) },
      sendNativeMessage: async (host, msg) => {
        nativeCalls.push({ host, msg: structuredClone(msg) });
        return nativeHandler ? nativeHandler(msg) : { ok: true, printer: 'MockLabel', state: 'completed' };
      },
    },
    storage: {
      session: {
        get: async (key) => ({ [key]: sessionStore.has(key) ? structuredClone(sessionStore.get(key)) : undefined }),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, structuredClone(v)); },
        remove: async (key) => { sessionStore.delete(key); },
      },
      local: {
        get: async (key) => ({ [key]: localStore.has(key) ? structuredClone(localStore.get(key)) : undefined }),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) localStore.set(k, structuredClone(v)); },
      },
    },
    tabs: {
      get: async (tabId) => {
        if (!tabsMap.has(tabId)) throw new Error('No tab with id');
        return { id: tabId, ...tabsMap.get(tabId) };
      },
      create: async (opts) => {
        const created = { id: 900 + createdTabs.length, ...opts };
        createdTabs.push(created);
        return created;
      },
      sendMessage: async (tabId, msg, options) => {
        const live = tabsMap.get(tabId)?.documentId;
        if (options?.documentId && live && live !== options.documentId) throw new Error('Could not establish connection. Receiving end does not exist.');
        tabMessages.push({ tabId, msg });
      },
      onRemoved: { addListener: fn => listeners.tabRemoved.push(fn) },
      onUpdated: { addListener: fn => listeners.tabUpdated.push(fn) },
    },
    downloads: {
      onChanged: { addListener: fn => listeners.downloadChanged.push(fn) },
      search: async ({ id }) => (downloadItems.has(id) ? [downloadItems.get(id)] : []),
    },
  };

  initBackground(chromeApi, { now: () => clock, ...options });

  function send(message, sender) {
    return new Promise((resolve) => {
      const keepOpen = listeners.message[0](message, sender, resolve);
      assert.equal(keepOpen, true);
    });
  }

  function orderSender(tabId, orderId, extra = {}) {
    const url = `https://sellerportal.tcgplayer.com/orders/${orderId}`;
    return { id: 'ext-test-id', frameId: 0, tab: { id: tabId }, url, origin: 'https://sellerportal.tcgplayer.com', ...extra };
  }

  return {
    send,
    orderSender,
    tabsMap,
    sessionStore,
    localStore,
    nativeCalls,
    tabMessages,
    createdTabs,
    advance(ms) { clock += ms; },
    setClock(ts) { clock = ts; },
    setDownloadItem(id, item) { downloadItems.set(id, item); },
    emitInstall(reason) { for (const fn of listeners.installed) fn({ reason }); },
    emitTabRemoved(tabId) {
      tabsMap.delete(tabId);
      for (const fn of listeners.tabRemoved) fn(tabId);
    },
    emitTabUpdated(tabId, changeInfo, tab) {
      for (const fn of listeners.tabUpdated) fn(tabId, changeInfo, tab);
    },
    emitDownloadChanged(delta) {
      for (const fn of listeners.downloadChanged) fn(delta);
    },
  };
}

test('preserves native protocol, session pending schema, and local lastResult storage', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const h = createHarness({
    tabs: [{ id: 1, url }],
    nativeHandler: async (msg) => msg.command === 'ping'
      ? { ok: true, printer: 'Munbyn_RW403B' }
      : { ok: true, state: 'completed' },
  });

  h.emitInstall('install');
  assert.equal(h.createdTabs.length, 1);
  assert.equal(h.createdTabs[0].url, 'chrome-extension://ext-test-id/setup.html');

  const sender = h.orderSender(1, ORDER_A, { documentId: 'doc-1' });
  const token = makeUuid(1);
  const arm = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token, clientVersion: '1.1.0' }, sender);
  assert.deepEqual(arm, { ok: true, state: 'armed', extensionVersion: '1.1.0' });

  // Exact pending storage schema preserved
  const pending = h.sessionStore.get('pending');
  assert.deepEqual(Object.keys(pending).sort(), ['created', 'documentId', 'expires', 'orderId', 'phase', 'tabId', 'token']);
  assert.equal(pending.phase, 'armed');
  assert.equal(pending.orderId, ORDER_A);
  assert.equal(pending.tabId, 1);
  assert.equal(pending.token, token);
  assert.equal(pending.documentId, 'doc-1');

  const printRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token, pdfBase64: FIXTURE_B64 }, sender);
  assert.deepEqual(printRes, { ok: true, state: 'completed' });
  assert.equal(h.sessionStore.has('pending'), false);

  // Exact native protocol payload preserved
  assert.equal(h.nativeCalls.length, 2);
  assert.equal(h.nativeCalls[0].host, HOST);
  assert.deepEqual(h.nativeCalls[0].msg, { command: 'ping' });
  assert.deepEqual(h.nativeCalls[1].msg, {
    command: 'print',
    orderId: ORDER_A,
    requestId: token,
    pdfBase64: FIXTURE_B64,
  });

  // Exact local lastResult schema preserved for popup.js
  const last = h.localStore.get('lastResult');
  assert.equal(last.ok, true);
  assert.equal(last.state, 'completed');
  assert.equal(last.orderId, ORDER_A);
  assert.equal(typeof last.time, 'number');
});

test('huge 500-order batch bounds storage and halves native helper spawns via short health cache', async () => {
  const h = createHarness({
    tabs: [{ id: 1, url: `https://sellerportal.tcgplayer.com/orders/${makeOrderId(1)}` }],
    nativeHandler: async (msg) => msg.command === 'ping'
      ? { ok: true, printer: 'MockLabel' }
      : { ok: true, state: 'submitted' },
  });

  for (let i = 1; i <= 500; i++) {
    const orderId = makeOrderId(i);
    const token = makeUuid(1000 + i);
    const url = `https://sellerportal.tcgplayer.com/orders/${orderId}`;
    h.tabsMap.set(1, { id: 1, url });
    const sender = h.orderSender(1, orderId);
    const arm = await h.send({ type: 'TCGPRINT_ARM', orderId, token, clientVersion: '1.1.0' }, sender);
    assert.equal(arm.ok, true);
    const res = await h.send({ type: 'TCGPRINT_PDF', orderId, token, pdfBase64: makePdfBase64(orderId) }, sender);
    assert.equal(res.ok, true);
    // Simulate seller advancing orders every 2 seconds within health TTL
    h.advance(2000);
  }

  const pings = h.nativeCalls.filter(c => c.msg.command === 'ping').length;
  const prints = h.nativeCalls.filter(c => c.msg.command === 'print').length;
  assert.equal(pings, 1);
  assert.equal(prints, 500);
  assert.equal(h.sessionStore.has('pending'), false);
  const recent = h.sessionStore.get('recentPrints');
  assert.ok(Array.isArray(recent));
  assert.ok(recent.length <= 128, `expected <= 128 recent prints, got ${recent.length}`);
  assert.equal(h.localStore.get('lastResult').orderId, makeOrderId(500));
});

test('health cache invalidates on native error and TCGPRINT_PING always probes live', async () => {
  let failNextPrint = false;
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const h = createHarness({
    tabs: [{ id: 1, url }],
    nativeHandler: async (msg) => {
      if (msg.command === 'ping') return { ok: true, printer: 'MockLabel' };
      if (failNextPrint) { failNextPrint = false; return { ok: false, error: 'PRINTER_QUEUE_UNAVAILABLE' }; }
      return { ok: true, state: 'completed' };
    },
  });

  const sender = h.orderSender(1, ORDER_A);
  const popupSender = { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' };

  // Order 1 fails during print -> clears health cache
  failNextPrint = true;
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(1), clientVersion: '1.1.0' }, sender);
  const errRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: makeUuid(1), pdfBase64: makePdfBase64('A1') }, sender);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.code, 'PRINTER_QUEUE_UNAVAILABLE');
  assert.equal(errRes.setup, true);

  // Next arm MUST run a fresh ping because health cache was invalidated
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(2), clientVersion: '1.1.0' }, sender);
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'ping').length, 2);
  await h.send({ type: 'TCGPRINT_CANCEL', orderId: ORDER_A, token: makeUuid(2) }, sender);

  // Explicit TCGPRINT_PING from popup always runs live even inside health cache TTL
  const pingRes = await h.send({ type: 'TCGPRINT_PING' }, popupSender);
  assert.equal(pingRes.ok, true);
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'ping').length, 3);
});

test('prevents duplicate prints across concurrent token deliveries, token replays, and rapid same-order identical PDFs', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  let releasePrint;
  let printStarted;
  const startedP = new Promise(r => { printStarted = r; });

  const h = createHarness({
    tabs: [{ id: 1, url }, { id: 2, url }],
    nativeHandler: async (msg) => {
      if (msg.command === 'ping') return { ok: true, printer: 'MockLabel' };
      if (releasePrint === undefined) {
        printStarted();
        await new Promise(r => { releasePrint = r; });
      }
      return { ok: true, state: 'completed' };
    },
  });

  const s1 = h.orderSender(1, ORDER_A);
  const s2 = h.orderSender(2, ORDER_A);
  const pdf1 = makePdfBase64('ORDER_A_V1');
  const pdf2 = makePdfBase64('ORDER_A_V2_UPDATED');

  // 1. Concurrent duplicate TCGPRINT_PDF for the same in-flight token coalesces to 1 native print
  const tok1 = makeUuid(10);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok1, clientVersion: '1.1.0' }, s1);
  const pA = h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok1, pdfBase64: pdf1 }, s1);
  await startedP;
  const pB = h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok1, pdfBase64: pdf1 }, s1);
  releasePrint();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 1);

  // 2. Post-completion replay of the same token returns duplicate without calling native
  const replay = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok1, pdfBase64: pdf1 }, s1);
  assert.deepEqual(replay, { ok: true, state: 'duplicate' });
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 1);

  // 3. Reusing the same token in TCGPRINT_ARM is rejected
  const reArm = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok1, clientVersion: '1.1.0' }, s1);
  assert.equal(reArm.ok, false);

  // 4. Rapid accidental duplicate print of identical PDF for same order from Tab 2 is skipped as duplicate
  const tok2 = makeUuid(11);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok2, clientVersion: '1.1.0' }, s2);
  const dupRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok2, pdfBase64: pdf1 }, s2);
  assert.deepEqual(dupRes, { ok: true, state: 'duplicate' });
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 1);
  assert.equal(h.localStore.get('lastResult').state, 'duplicate');

  // 5. Same order with DIFFERENT PDF bytes prints immediately (updated packing slip)
  const tok3 = makeUuid(12);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok3, clientVersion: '1.1.0' }, s2);
  const updatedRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok3, pdfBase64: pdf2 }, s2);
  assert.deepEqual(updatedRes, { ok: true, state: 'completed' });
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 2);

  // 6. After duplicate window expires, reprinting the original PDF is allowed (e.g. after printer jam)
  h.advance(20_000);
  const tok4 = makeUuid(13);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok4, clientVersion: '1.1.0' }, s1);
  const reprintRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok4, pdfBase64: pdf1 }, s1);
  assert.deepEqual(reprintRes, { ok: true, state: 'completed' });
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 3);
});

test('failed print is immediately retryable with the exact same PDF', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  let attempts = 0;
  const h = createHarness({
    tabs: [{ id: 1, url }],
    nativeHandler: async (msg) => {
      if (msg.command === 'ping') return { ok: true, printer: 'MockLabel' };
      attempts++;
      return attempts === 1 ? { ok: false, error: 'PDF_ORDER_MISMATCH' } : { ok: true, state: 'completed' };
    },
  });
  const s1 = h.orderSender(1, ORDER_A);
  const pdf = makePdfBase64('RETRY');

  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(21), clientVersion: '1.1.0' }, s1);
  const r1 = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: makeUuid(21), pdfBase64: pdf }, s1);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'PDF_ORDER_MISMATCH');

  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(22), clientVersion: '1.1.0' }, s1);
  const r2 = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: makeUuid(22), pdfBase64: pdf }, s1);
  assert.deepEqual(r2, { ok: true, state: 'completed' });
});

test('stale armed requests clear on tab close, tab navigation, lazy check, and post-navigation cancel', async () => {
  const urlA = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const urlB = `https://sellerportal.tcgplayer.com/orders/${ORDER_B}`;
  const h = createHarness({ tabs: [{ id: 1, url: urlA }, { id: 2, url: urlB }] });

  // 1. Tab 1 closes while armed -> Tab 2 arms immediately
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(31), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A));
  h.emitTabRemoved(1);
  await new Promise(r => setTimeout(r, 10));
  const arm2 = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_B, token: makeUuid(32), clientVersion: '1.1.0' }, h.orderSender(2, ORDER_B));
  assert.equal(arm2.ok, true);

  // 2. Tab 2 navigates away -> tabs.onUpdated clears armed pending
  h.tabsMap.set(2, { id: 2, url: 'https://sellerportal.tcgplayer.com/orders' });
  h.emitTabUpdated(2, { url: 'https://sellerportal.tcgplayer.com/orders' }, { id: 2, url: 'https://sellerportal.tcgplayer.com/orders' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h.sessionStore.has('pending'), false);

  // 3. Lazy eviction if tab URL changed without tabs.onUpdated firing
  h.tabsMap.set(1, { id: 1, url: urlA });
  h.tabsMap.set(2, { id: 2, url: urlB });
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(33), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A));
  h.tabsMap.set(1, { id: 1, url: urlB });
  const lazyArm = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_B, token: makeUuid(34), clientVersion: '1.1.0' }, h.orderSender(2, ORDER_B));
  assert.equal(lazyArm.ok, true);

  // 4. Post-navigation TCGPRINT_CANCEL from seller portal still clears its armed request
  h.tabsMap.set(2, { id: 2, url: urlA });
  const cancelRes = await h.send({ type: 'TCGPRINT_CANCEL', orderId: ORDER_B, token: makeUuid(34) }, {
    id: 'ext-test-id', frameId: 0, tab: { id: 2 }, url: urlA, origin: 'https://sellerportal.tcgplayer.com',
  });
  assert.deepEqual(cancelRes, { ok: true });
  assert.equal(h.sessionStore.has('pending'), false);
});

test('ping, setup, and busy rejection stay non-blocking while native print is in flight', async () => {
  const urlA = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const urlB = `https://sellerportal.tcgplayer.com/orders/${ORDER_B}`;
  let releasePrint;
  let markStarted;
  const startedP = new Promise(r => { markStarted = r; });

  const h = createHarness({
    tabs: [{ id: 1, url: urlA }, { id: 2, url: urlB }],
    nativeHandler: async (msg) => {
      if (msg.command === 'ping') return { ok: true, printer: 'MockLabel' };
      markStarted();
      await new Promise(r => { releasePrint = r; });
      return { ok: true, state: 'completed' };
    },
  });

  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(41), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A));
  const printP = h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: makeUuid(41), pdfBase64: makePdfBase64('SLOW') }, h.orderSender(1, ORDER_A));
  await startedP;

  // Popup ping and setup open resolve immediately while print is blocked
  const pingRes = await h.send({ type: 'TCGPRINT_PING' }, { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' });
  assert.equal(pingRes.ok, true);
  const setupRes = await h.send({ type: 'TCGPRINT_OPEN_SETUP' }, { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/popup.html' });
  assert.equal(setupRes.ok, true);

  // Tab B immediately sees busy error rather than hanging until Tab A finishes
  const busyRes = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_B, token: makeUuid(42), clientVersion: '1.1.0' }, h.orderSender(2, ORDER_B));
  assert.equal(busyRes.ok, false);
  assert.match(busyRes.error, /already in progress/i);

  releasePrint();
  const doneRes = await printP;
  assert.equal(doneRes.ok, true);
});

test('rejects invalid/oversized PDF payloads pre-flight and handles uncaptured download fallback', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const h = createHarness({ tabs: [{ id: 1, url }], startTime: Date.now() });
  const sender = h.orderSender(1, ORDER_A);

  // Non-PDF payload rejected without spawning native print, pending cleared
  const t1 = makeUuid(51);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: t1, clientVersion: '1.1.0' }, sender);
  const badRes = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: t1, pdfBase64: Buffer.from('not a pdf').toString('base64') }, sender);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 0);
  assert.equal(h.sessionStore.has('pending'), false);

  // Download fallback while armed reports error status and clears pending
  const t2 = makeUuid(52);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: t2, clientVersion: '1.1.0' }, sender);
  h.setDownloadItem(77, {
    id: 77,
    filename: '/Users/seller/Downloads/TCGplayer_PackingSlips_20261231_120000.pdf',
    state: 'complete',
    exists: true,
    startTime: new Date().toISOString(),
    url: 'blob:https://sellerportal.tcgplayer.com/abc',
  });
  h.emitDownloadChanged({ id: 77, state: { current: 'complete' } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.sessionStore.has('pending'), false);
  assert.equal(h.tabMessages.at(-1).msg.type, 'TCGPRINT_STATUS');
  assert.equal(h.tabMessages.at(-1).msg.ok, false);
  assert.match(h.tabMessages.at(-1).msg.error, /not captured/i);
});

test('blocks concurrent native prints even if an in-flight print outlasts the 90s pending TTL', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  let live = 0;
  let maxLive = 0;
  const releases = [];
  const h = createHarness({
    tabs: [{ id: 1, url }],
    nativeHandler: async (msg) => {
      if (msg.command === 'ping') return { ok: true, printer: 'MockLabel' };
      maxLive = Math.max(maxLive, ++live);
      await new Promise(r => releases.push(r));
      live--;
      return { ok: true, state: 'completed' };
    },
  });
  const s = h.orderSender(1, ORDER_A);
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(71), clientVersion: '1.1.0' }, s);
  const p1 = h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: makeUuid(71), pdfBase64: makePdfBase64('SLOW96') }, s);
  await new Promise(r => setTimeout(r, 15));

  // Advance past the 90s pending TTL while native print is still in flight
  h.advance(96_000);
  const arm2 = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(72), clientVersion: '1.1.0' }, s);
  assert.equal(arm2.ok, false);
  assert.match(arm2.error, /already in progress/i);
  assert.equal(maxLive, 1);

  releases.splice(0).forEach(fn => fn());
  assert.equal((await p1).ok, true);
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 1);
});

test('rehearsal matches the mocked worker on the inclusive cutoff, revised bytes and replay', async () => {
  for (const [id, elapsed] of [['repeat', 15000], ['later', 16000], ['changed', 5000], ['replay', 60000]]) {
    const { order: orderId, kind } = rehearse(id);
    const h = createHarness({ tabs: [{ id: 1, url: `https://sellerportal.tcgplayer.com/orders/${orderId}` }] });
    const sender = h.orderSender(1, orderId);
    const arm = token => h.send({ type: 'TCGPRINT_ARM', orderId, token, clientVersion: '1.1.0' }, sender);
    const pdf = (token, tag) => h.send({ type: 'TCGPRINT_PDF', orderId, token, pdfBase64: makePdfBase64(tag) }, sender);
    assert.ok((await arm(makeUuid(1))).ok);
    assert.equal((await pdf(makeUuid(1), 'sample')).state, 'completed');
    h.advance(elapsed);
    const token = id === 'replay' ? makeUuid(1) : makeUuid(2);
    if (id !== 'replay') assert.ok((await arm(token)).ok);
    const result = await pdf(token, id === 'changed' ? 'revision' : 'sample');
    assert.equal(result.state, kind === 'pass' ? 'completed' : 'duplicate', id);
    assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, kind === 'pass' ? 2 : 1, id);
  }
});

test('15s duplicate window measures from real prints and never restarts on skipped duplicates', async () => {
  const url = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const h = createHarness({ tabs: [{ id: 1, url }] });
  const s = h.orderSender(1, ORDER_A);
  const pdf = makePdfBase64('RETRY_EVERY_10S');
  const states = [];
  for (let i = 0; i < 5; i++) {
    const tok = makeUuid(80 + i);
    await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: tok, clientVersion: '1.1.0' }, s);
    const res = await h.send({ type: 'TCGPRINT_PDF', orderId: ORDER_A, token: tok, pdfBase64: pdf }, s);
    states.push(res.state);
    h.advance(10_000);
  }
  assert.deepEqual(states, ['completed', 'duplicate', 'completed', 'duplicate', 'completed']);
  assert.equal(h.nativeCalls.filter(c => c.msg.command === 'print').length, 3);
});

test('a frame loading keeps the armed print, a reload replaces it, and prior-order download does not cancel newly armed order', async () => {
  const urlA = `https://sellerportal.tcgplayer.com/orders/${ORDER_A}`;
  const urlB = `https://sellerportal.tcgplayer.com/orders/${ORDER_B}`;
  const now = Date.now();
  const h = createHarness({ tabs: [{ id: 1, url: urlA }], startTime: now });

  // 1. A loading status without a new URL must not drop the print in progress
  await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(91), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A, { documentId: 'd1' }));
  h.emitTabUpdated(1, { status: 'loading' }, { id: 1, url: urlA });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h.sessionStore.get('pending')?.token, makeUuid(91));
  const afterReload = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(92), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A, { documentId: 'd2' }));
  assert.equal(afterReload.ok, true);

  // 2. A reloaded page has a new documentId, which evicts the old armed print
  const lazyReload = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_A, token: makeUuid(93), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_A, { documentId: 'd3' }));
  assert.equal(lazyReload.ok, true);

  // 3. Download started 500ms before B was armed does NOT cancel B
  h.tabsMap.set(1, { id: 1, url: urlB });
  const armB = await h.send({ type: 'TCGPRINT_ARM', orderId: ORDER_B, token: makeUuid(94), clientVersion: '1.1.0' }, h.orderSender(1, ORDER_B, { documentId: 'd4' }));
  assert.equal(armB.ok, true);
  h.setDownloadItem(99, {
    id: 99,
    filename: '/Users/seller/Downloads/TCGplayer_PackingSlips_20261231_120000.pdf',
    state: 'complete',
    exists: true,
    startTime: new Date(now - 500).toISOString(),
    url: 'blob:https://sellerportal.tcgplayer.com/prior-order-a',
  });
  h.emitDownloadChanged({ id: 99, state: { current: 'complete' } });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(h.sessionStore.get('pending')?.orderId, ORDER_B);
});

test('an order in another tab waits for a live print but not for a reloaded page', async () => {
  const url = id => `https://sellerportal.tcgplayer.com/orders/${id}`;
  const h = createHarness({ tabs: [{ id: 1, url: url(ORDER_A), documentId: 'd1' }, { id: 2, url: url(ORDER_B), documentId: 'd2' }] });
  const arm = (tab, order, token, documentId) => h.send({ type: 'TCGPRINT_ARM', orderId: order, token: makeUuid(token), clientVersion: '1.1.0' }, h.orderSender(tab, order, { documentId }));

  assert.equal((await arm(1, ORDER_A, 101, 'd1')).ok, true);
  assert.match((await arm(2, ORDER_B, 102, 'd2')).error, /already in progress/);

  h.tabsMap.set(1, { id: 1, url: url(ORDER_A), documentId: 'd1-reloaded' });
  assert.equal((await arm(2, ORDER_B, 103, 'd2')).ok, true);
  assert.equal(h.sessionStore.get('pending').orderId, ORDER_B);
});
