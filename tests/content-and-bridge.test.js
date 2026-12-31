import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ORDER_A = 'ABCD1234-EF5678-9ABCD';
const ORDER_B = 'WXYZ9876-AB1234-5CDEF';
const BRIDGE_CODE = fs.readFileSync(new URL('../pdf-bridge.js', import.meta.url), 'utf8');
const CONTENT_CODE = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
const FIXTURE_PDF = fs.readFileSync(new URL('./fixtures/other-order-slip.pdf', import.meta.url));

function makeUuid(i) {
  return `aaaaaaaa-bbbb-4ccc-8ddd-${i.toString(16).padStart(12, '0')}`;
}

function makeSyntheticPdfBytes(sizeBytes, tag = 'TEST') {
  const header = Buffer.from(`%PDF-1.4\n% ${tag}\n`);
  const footer = Buffer.from('\n%%EOF\n');
  const buf = Buffer.alloc(Math.max(sizeBytes, header.length + footer.length), 0x42);
  header.copy(buf, 0);
  for (let i = header.length; i < buf.length - footer.length; i += 101) buf[i] = (i * 29) & 0xff;
  footer.copy(buf, buf.length - footer.length);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------- Offline Bridge Sandbox ----------------
function createBridgeSandbox() {
  const posted = [];
  const windowListeners = new Map();
  const docListeners = new Map();
  let anchorNativeClicks = 0;
  let dispatchNativeCalls = 0;
  let blobSeq = 0;
  let fetchCloneCount = 0;
  let nonPdfBytesRead = 0;
  let trackedMap = null;

  class TrackedMap extends Map {
    constructor(...args) {
      super(...args);
      if (!trackedMap) trackedMap = this;
    }
  }
  class FakeEventTarget {
    dispatchEvent() { dispatchNativeCalls++; return true; }
  }
  class FakeAnchor extends FakeEventTarget {
    constructor() { super(); this.href = ''; this.download = ''; }
    click() { anchorNativeClicks++; }
    closest(sel) { return sel === 'a' ? this : null; }
  }
  class FakeXHR {
    constructor() { this.listeners = []; this.response = null; }
    addEventListener(type, fn) { this.listeners.push({ type, fn }); }
    send() {}
    emitLoad() { for (const l of this.listeners) if (l.type === 'load') l.fn(); }
  }
  class TrackedBlob extends Blob {
    constructor(parts, opts) {
      super(parts, opts);
      this._nonPdf = Boolean(opts?.__nonPdf);
    }
    slice(start, end, type) {
      const s = super.slice(start, end, type);
      const isNonPdf = this._nonPdf;
      const orig = s.arrayBuffer.bind(s);
      s.arrayBuffer = async () => {
        const ab = await orig();
        if (isNonPdf) nonPdfBytesRead += ab.byteLength;
        return ab;
      };
      return s;
    }
    async arrayBuffer() {
      const ab = await super.arrayBuffer();
      if (this._nonPdf) nonPdfBytesRead += ab.byteLength;
      return ab;
    }
  }

  let fetchResponse = {
    headers: { get: () => 'application/pdf' },
    clone() {
      fetchCloneCount++;
      return { blob: async () => new TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' }) };
    },
  };

  const unrefSetTimeout = (fn, ms, ...args) => {
    const t = setTimeout(fn, ms, ...args);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };

  const sandbox = {
    console,
    setTimeout: unrefSetTimeout,
    clearTimeout,
    Promise,
    Map: TrackedMap,
    Uint8Array,
    ArrayBuffer,
    Blob: TrackedBlob,
    btoa: globalThis.btoa,
    URL: {
      createObjectURL: () => `blob:https://sellerportal.tcgplayer.com/obj-${++blobSeq}`,
      revokeObjectURL: () => {},
    },
    EventTarget: FakeEventTarget,
    HTMLAnchorElement: FakeAnchor,
    XMLHttpRequest: FakeXHR,
    location: { origin: 'https://sellerportal.tcgplayer.com' },
    document: {
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    },
    fetch: async () => fetchResponse,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    postMessage(data, origin) { posted.push({ data, origin }); },
  };
  const ctx = vm.createContext(sandbox);
  const vmWindow = vm.runInContext('this', ctx);
  sandbox.window = vmWindow;
  vm.runInContext(BRIDGE_CODE, ctx, { filename: 'pdf-bridge.js' });

  return {
    sandbox,
    posted,
    TrackedBlob,
    FakeAnchor,
    FakeXHR,
    getAnchorNativeClicks: () => anchorNativeClicks,
    getDispatchNativeCalls: () => dispatchNativeCalls,
    getFetchCloneCount: () => fetchCloneCount,
    getNonPdfBytesRead: () => nonPdfBytesRead,
    getRetainedBlobs: () => (trackedMap ? trackedMap.size : 0),
    sendWindowMessage(data, { origin = 'https://sellerportal.tcgplayer.com', source = vmWindow } = {}) {
      for (const fn of windowListeners.get('message') || []) fn({ source, origin, data });
    },
    emitDocClick(anchor) {
      let prevented = false;
      for (const fn of docListeners.get('click') || []) {
        fn({
          target: anchor,
          preventDefault() { prevented = true; },
          stopImmediatePropagation() {},
        });
      }
      return prevented;
    },
  };
}

// ---------------- Offline Content Sandbox ----------------
function createContentSandbox({ initialPath, initialHeader, hasPopover = true, manualTimers = false }) {
  const stats = { qsaCalls: 0, sentMessages: [], postedMessages: [] };
  let pathname = initialPath;
  let headerText = initialHeader ? `Order: ${initialHeader}` : '';
  let popoverVisible = hasPopover;
  let defaultVisible = false;
  let nextTimerId = 1;
  const fakeTimers = new Map();
  const observers = [];
  const winListeners = new Map();
  const runtimeListeners = [];

  class FakeElement {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.type = '';
      this.className = '';
      this._classes = new Set();
      this.children = [];
      this.parentElement = null;
      this.textContent = '';
      this.title = '';
      this.disabled = false;
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this._rects = [{ width: 80, height: 32 }];
      this._root = false;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._root) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get classList() {
      return {
        add: (...c) => c.forEach(x => this._classes.add(x)),
        remove: (...c) => c.forEach(x => this._classes.delete(x)),
        contains: x => this._classes.has(x),
      };
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...nodes) {
      for (const n of nodes) {
        if (n.parentElement) n.parentElement.removeChild(n);
        n.parentElement = this;
        this.children.push(n);
      }
      if (this.isConnected) queueMicrotask(() => notify([{ type: 'childList', target: this }]));
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) this.children.splice(idx, 1);
      node.parentElement = null;
    }
    remove() {
      const p = this.parentElement;
      const connected = this.isConnected;
      if (p) p.removeChild(this);
      if (p && connected) queueMicrotask(() => notify([{ type: 'childList', target: p }]));
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this.textContent = '';
      if (nodes.length) this.append(...nodes);
      else if (this.isConnected) queueMicrotask(() => notify([{ type: 'childList', target: this }]));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') || []) fn({ target: this });
    }
    getClientRects() { return this._rects; }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.startsWith('.') && cur._classes.has(sel.slice(1))) return cur;
        if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
  }

  const docRoot = new FakeElement('html');
  docRoot._root = true;
  const actions = new FakeElement('div');
  actions.classList.add('customer-details__actions');
  docRoot.append(actions);

  let popover = new FakeElement('div');
  popover.classList.add('tcg-popover');
  let packingBtn = new FakeElement('button');
  packingBtn.setAttribute('data-testid', 'OrderDetails_CustomerDetails_btnPackingSlip');
  packingBtn.addEventListener('click', () => { defaultVisible = true; });
  popover.append(packingBtn);
  if (popoverVisible) actions.append(popover);

  const headerEl = new FakeElement('h2');
  headerEl.setAttribute('data-testid', 'txtOrderHeader');
  headerEl.textContent = headerText;
  docRoot.append(headerEl);

  const defaultBtn = new FakeElement('button');
  defaultBtn.setAttribute('data-testid', 'OrderDetails_PackingSlipList_btnDownloadDefaultByRelease');
  defaultBtn.addEventListener('click', () => {});
  docRoot.append(defaultBtn);

  function findById(node, id) {
    if (node.id === id) return node;
    for (const c of node.children) {
      const f = findById(c, id);
      if (f) return f;
    }
    return null;
  }

  function notify(records) {
    for (const obs of observers) if (obs.active) obs.cb(records);
  }

  let sendResponder = async (msg) => {
    if (msg.type === 'TCGPRINT_ARM') return { ok: true, state: 'armed', extensionVersion: '1.1.0' };
    if (msg.type === 'TCGPRINT_CANCEL') return { ok: true };
    if (msg.type === 'TCGPRINT_PDF') return { ok: true, state: 'completed' };
    return { ok: true };
  };

  const setTimerImpl = manualTimers
    ? (fn, ms) => { const id = nextTimerId++; fakeTimers.set(id, { fn, ms }); return id; }
    : (fn, ms, ...args) => { const t = setTimeout(fn, ms, ...args); if (t?.unref) t.unref(); return t; };
  const clearTimerImpl = manualTimers
    ? (id) => { fakeTimers.delete(id); }
    : clearTimeout;

  const sandbox = {
    console,
    setTimeout: setTimerImpl,
    clearTimeout: clearTimerImpl,
    queueMicrotask,
    Promise,
    URL,
    crypto: globalThis.crypto,
    document: {
      documentElement: docRoot,
      createElement: tag => new FakeElement(tag),
      getElementById: id => findById(docRoot, id),
      querySelector(sel) {
        if (sel === '[data-testid="txtOrderHeader"]') return headerText ? headerEl : null;
        if (sel === '[data-testid="OrderDetails_PackingSlipList_btnDownloadDefaultByRelease"]') return defaultVisible ? defaultBtn : null;
        return null;
      },
      querySelectorAll(sel) {
        stats.qsaCalls++;
        if (sel === '[data-testid="OrderDetails_CustomerDetails_btnPackingSlip"]') return popoverVisible && packingBtn.isConnected ? [packingBtn] : [];
        if (sel === '[data-testid="OrderDetails_PackingSlipList_btnDownloadDefaultByRelease"]') return defaultVisible ? [defaultBtn] : [];
        return [];
      },
    },
    location: {
      origin: 'https://sellerportal.tcgplayer.com',
      get pathname() { return pathname; },
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.active = false; observers.push(this); }
      observe() { this.active = true; }
      disconnect() { this.active = false; }
    },
    chrome: {
      runtime: {
        id: 'ext-test-id',
        getManifest: () => ({ version: '1.1.0' }),
        sendMessage: async (msg) => {
          stats.sentMessages.push(msg);
          return sendResponder(msg);
        },
        onMessage: { addListener: fn => runtimeListeners.push(fn) },
      },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const ctx = vm.createContext(sandbox);
  const vmWindow = vm.runInContext('this', ctx);
  sandbox.window = vmWindow;
  sandbox.postMessage = (data, origin) => {
    stats.postedMessages.push({ data, origin });
    if (data?.type === 'TCGPRINT_ARM_BRIDGE') {
      queueMicrotask(() => {
        for (const fn of [...(winListeners.get('message') || [])]) {
          fn({ source: vmWindow, origin: 'https://sellerportal.tcgplayer.com', data: { type: 'TCGPRINT_BRIDGE_READY', token: data.token } });
        }
      });
    }
  };

  vm.runInContext(CONTENT_CODE, ctx, { filename: 'content.js' });

  return {
    sandbox,
    stats,
    document: sandbox.document,
    setSendResponder(fn) { sendResponder = fn; },
    setDefaultVisible(v) { defaultVisible = v; },
    triggerMutations(count, target = new FakeElement('tbody')) {
      for (let i = 0; i < count; i++) notify([{ type: 'childList', target }]);
    },
    setRoute(newPath, newHeader, { replacePopover = false, keepStaleWrapInOldPopover = false } = {}) {
      pathname = newPath;
      headerText = newHeader ? `Order: ${newHeader}` : '';
      headerEl.textContent = headerText;
      if (replacePopover) {
        const oldPopover = popover;
        popover = new FakeElement('div');
        popover.classList.add('tcg-popover');
        packingBtn = new FakeElement('button');
        packingBtn.setAttribute('data-testid', 'OrderDetails_CustomerDetails_btnPackingSlip');
        packingBtn.addEventListener('click', () => { defaultVisible = true; });
        popover.append(packingBtn);
        if (!keepStaleWrapInOldPopover) oldPopover.remove();
        else {
          // Leave oldPopover attached in DOM with stale #tcgprint-controls, removing its packing button
          oldPopover.children = oldPopover.children.filter(c => c.id === 'tcgprint-controls');
        }
        actions.append(popover);
      }
      notify([{ type: 'childList', target: headerEl }]);
    },
    emitPopstate() {
      for (const fn of winListeners.get('popstate') || []) fn({});
    },
    emitBridgePdf(orderId, token, pdfBase64 = 'JVBERi0xLjQ=') {
      for (const fn of [...(winListeners.get('message') || [])]) {
        fn({ source: vmWindow, origin: 'https://sellerportal.tcgplayer.com', data: { type: 'TCGPRINT_PDF_BRIDGE', orderId, token, pdfBase64 } });
      }
    },
    emitBridgeSettled(token) {
      for (const fn of [...(winListeners.get('message') || [])]) {
        fn({ source: vmWindow, origin: 'https://sellerportal.tcgplayer.com', data: { type: 'TCGPRINT_EXPORT_SETTLED', token } });
      }
    },
    emitRuntimeStatus(msg) {
      for (const fn of runtimeListeners) fn(msg, { id: 'ext-test-id' });
    },
    getPopover: () => popover,
    getFakeTimers: () => [...fakeTimers.entries()],
    fireFakeTimer(id) {
      const entry = fakeTimers.get(id);
      if (!entry) return false;
      fakeTimers.delete(id);
      entry.fn();
      return true;
    },
  };
}

// ==================== pdf-bridge.js TESTS ====================

test('pdf-bridge encodes huge 6MB synthetic PDF byte-for-byte identically', async () => {
  const b = createBridgeSandbox();
  const pdf = makeSyntheticPdfBytes(6 * 1024 * 1024, ORDER_A);
  const expected = Buffer.from(pdf).toString('base64');
  const token = makeUuid(1);
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });
  assert.equal(b.posted.some(p => p.data?.type === 'TCGPRINT_BRIDGE_READY' && p.data.token === token), true);

  b.sandbox.URL.createObjectURL(new b.TrackedBlob([pdf], { type: 'application/pdf' }));
  for (let i = 0; i < 100 && !b.posted.some(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE'); i++) await wait(10);
  const msg = b.posted.find(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE');
  assert.ok(msg);
  assert.equal(msg.data.pdfBase64, expected);
});

test('pdf-bridge sniffs 5-byte header so concurrent 4MB non-PDF blob does not drop real PDF', async () => {
  const b = createBridgeSandbox();
  const token = makeUuid(2);
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });

  const nonPdf = new b.TrackedBlob([new Uint8Array(4 * 1024 * 1024).fill(0x20)], { type: 'application/octet-stream', __nonPdf: true });
  const realPdf = new b.TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' });
  b.sandbox.URL.createObjectURL(nonPdf);
  b.sandbox.URL.createObjectURL(realPdf);
  await wait(40);

  const msgs = b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].data.pdfBase64, FIXTURE_PDF.toString('base64'));
  assert.equal(b.getNonPdfBytesRead(), 5);
});

test('pdf-bridge sends at most one PDF across multi-hook triggers and suppresses trailing FileSaver download', async () => {
  const b = createBridgeSandbox();
  const token = makeUuid(3);
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });

  const blob = new b.TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' });
  const url = b.sandbox.URL.createObjectURL(blob);
  await b.sandbox.fetch('https://sellerportal.tcgplayer.com/api/slip.pdf');
  const xhr = new b.FakeXHR();
  xhr.response = blob;
  xhr.send();
  xhr.emitLoad();

  const a = new b.FakeAnchor();
  a.href = url;
  a.download = 'TCGplayer_PackingSlips_20261231_000000.pdf';
  a.click();
  a.dispatchEvent({ type: 'click' });
  assert.equal(b.emitDocClick(a), true);
  await wait(30);

  assert.equal(b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE').length, 1);
  assert.equal(b.getAnchorNativeClicks(), 0);
  assert.equal(b.getDispatchNativeCalls(), 0);

  // After disarm, trailing click is still suppressed while fetch stops cloning
  const clonesBeforeDisarm = b.getFetchCloneCount();
  b.sendWindowMessage({ type: 'TCGPRINT_DISARM', token });
  a.click();
  await b.sandbox.fetch('https://sellerportal.tcgplayer.com/api/other.pdf');
  assert.equal(b.getAnchorNativeClicks(), 0);
  assert.equal(b.getFetchCloneCount(), clonesBeforeDisarm);
});

test('pdf-bridge clears stale blobs across a 50-order batch in one tab', async () => {
  const b = createBridgeSandbox();
  for (let i = 1; i <= 50; i++) {
    const token = makeUuid(100 + i);
    b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });
    const url = b.sandbox.URL.createObjectURL(new b.TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' }));
    await wait(2);
    b.sendWindowMessage({ type: 'TCGPRINT_DISARM', token });
    b.sandbox.URL.revokeObjectURL(url);
  }
  assert.equal(b.getRetainedBlobs(), 0);
});

// ==================== content.js TESTS ====================

test('content.js skips DOM scans on /orders list storms and coalesces huge order detail mutation storms', async () => {
  // 1. Order list page (/orders): 1,000 mutations -> 0 querySelectorAll calls
  const listEnv = createContentSandbox({ initialPath: '/orders', initialHeader: null, hasPopover: false });
  listEnv.stats.qsaCalls = 0;
  listEnv.triggerMutations(1000);
  await wait(40);
  assert.equal(listEnv.stats.qsaCalls, 0);

  // 2. Order detail page: 500 mutations -> coalesced to <= 2 scans
  const detailEnv = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true });
  await wait(30);
  assert.ok(detailEnv.document.getElementById('tcgprint-button'));
  detailEnv.stats.qsaCalls = 0;
  detailEnv.triggerMutations(500);
  await wait(40);
  assert.ok(detailEnv.stats.qsaCalls <= 2, `expected <= 2 coalesced scans, got ${detailEnv.stats.qsaCalls}`);

  // 3. Mutations strictly inside #tcgprint-controls trigger 0 scans
  detailEnv.stats.qsaCalls = 0;
  const statusEl = detailEnv.document.getElementById('tcgprint-status');
  detailEnv.triggerMutations(20, statusEl);
  await wait(40);
  assert.equal(detailEnv.stats.qsaCalls, 0);
});

test('content.js handles stale DOM: reused popover across SPA navigation, mid-transition mismatch, and replaced popover', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true });
  await wait(25);
  const btn = env.document.getElementById('tcgprint-button');
  btn.click();
  await wait(25);
  const armA = env.stats.sentMessages.find(m => m.type === 'TCGPRINT_ARM');
  env.emitRuntimeStatus({ type: 'TCGPRINT_STATUS', token: armA.token, ok: true, state: 'completed' });
  assert.equal(btn.textContent, 'Printed ✓');

  // Mid-transition mismatch (URL changed to ORDER_B, header still shows ORDER_A) clears stale Order A status
  env.setRoute(`/orders/${ORDER_B}`, ORDER_A);
  await wait(35);
  assert.equal(env.document.getElementById('tcgprint-button').textContent, 'Print both');

  // Header catches up to ORDER_B while reusing .tcg-popover
  env.setRoute(`/orders/${ORDER_B}`, ORDER_B);
  await wait(35);
  assert.equal(env.document.getElementById('tcgprint-controls').dataset.orderId, ORDER_B);
  assert.equal(env.document.getElementById('tcgprint-button').textContent, 'Print both');

  // React replaces .tcg-popover while old #tcgprint-controls stays stuck in stale node -> remounted on live popover
  env.setRoute(`/orders/${ORDER_A}`, ORDER_A, { replacePopover: true, keepStaleWrapInOldPopover: true });
  await wait(35);
  const liveControls = env.document.getElementById('tcgprint-controls');
  assert.ok(liveControls);
  assert.equal(liveControls.parentElement, env.getPopover());
  assert.equal(liveControls.dataset.orderId, ORDER_A);
});

test('content.js cancels stale in-flight print on SPA navigation and unlocks button', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true });
  await wait(25);
  env.document.getElementById('tcgprint-button').click();
  await wait(25);
  assert.equal(env.document.getElementById('tcgprint-button').disabled, true);

  env.setRoute(`/orders/${ORDER_B}`, ORDER_B);
  env.emitPopstate();
  await wait(20);

  assert.equal(env.stats.sentMessages.some(m => m.type === 'TCGPRINT_CANCEL' && m.orderId === ORDER_A), true);
  assert.equal(env.stats.postedMessages.some(p => p.data?.type === 'TCGPRINT_DISARM'), true);
  assert.equal(env.document.getElementById('tcgprint-button').disabled, false);
  assert.equal(env.document.getElementById('tcgprint-button').textContent, 'Print both');
});

test('content.js deduplicates bridge PDF events and cancels stale 5s reset timer across consecutive prints', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true, manualTimers: true });
  const btn = env.document.getElementById('tcgprint-button');
  assert.ok(btn);

  // Print 1 starts and completes -> schedules 5000ms reset timer T1
  btn.click();
  await wait(10);
  const arm1 = env.stats.sentMessages.find(m => m.type === 'TCGPRINT_ARM');
  // Emit duplicate TCGPRINT_PDF_BRIDGE events for Print 1 -> only 1 TCGPRINT_PDF sent!
  env.emitBridgePdf(ORDER_A, arm1.token);
  env.emitBridgePdf(ORDER_A, arm1.token);
  await wait(10);
  assert.equal(env.stats.sentMessages.filter(m => m.type === 'TCGPRINT_PDF' && m.token === arm1.token).length, 1);
  assert.equal(btn.textContent, 'Printed ✓');

  const timer1 = env.getFakeTimers().find(([, t]) => t.ms === 5000);
  assert.ok(timer1, 'expected 5000ms reset timer after Print 1');

  // Start Print 2 before T1 fires -> T1 MUST be cancelled so it cannot clobber Print 2
  btn.click();
  await wait(10);
  assert.equal(env.fireFakeTimer(timer1[0]), false, 'stale Print 1 reset timer should have been cleared');
});

// ==================== REVIEW BLOCKER REGRESSION TESTS ====================

test('pdf-bridge drops late XHR from superseded order A and delivers only order B slip', async () => {
  const b = createBridgeSandbox();
  const slipA = makeSyntheticPdfBytes(256, 'SLIP_A');
  const slipB = makeSyntheticPdfBytes(256, 'SLIP_B');

  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token: makeUuid(201), orderId: ORDER_A });
  const xhrA = new b.FakeXHR();
  xhrA.send();
  b.sendWindowMessage({ type: 'TCGPRINT_DISARM', token: makeUuid(201) });
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token: makeUuid(202), orderId: ORDER_B });

  // Order A's late XHR finishes and creates a blob URL after B is armed
  xhrA.response = new b.TrackedBlob([slipA], { type: 'application/pdf' });
  xhrA.emitLoad();
  const urlA = b.sandbox.URL.createObjectURL(xhrA.response);
  const aA = new b.FakeAnchor();
  aA.href = urlA;
  aA.download = 'TCGplayer_PackingSlips_20261231_000000.pdf';
  aA.click();
  await wait(25);
  // A's abandoned anchor was NOT suppressed and A's PDF was NOT sent as B
  assert.equal(b.getAnchorNativeClicks(), 1);
  assert.equal(b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE').length, 0);

  // Order B's slip arrives and is captured & suppressed cleanly
  const urlB = b.sandbox.URL.createObjectURL(new b.TrackedBlob([slipB], { type: 'application/pdf' }));
  const aB = new b.FakeAnchor();
  aB.href = urlB;
  aB.download = 'TCGplayer_PackingSlips_20261231_000001.pdf';
  aB.click();
  await wait(25);
  assert.equal(b.getAnchorNativeClicks(), 1);
  const sent = b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.orderId, ORDER_B);
  assert.equal(sent[0].data.pdfBase64, Buffer.from(slipB).toString('base64'));
});

test('pdf-bridge suppresses late blob URL for captured XHR slip without swallowing manual export within 10s', async () => {
  const b = createBridgeSandbox();
  const token = makeUuid(203);
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });

  const xhr = new b.FakeXHR();
  xhr.send();
  xhr.response = new b.TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' });
  xhr.emitLoad();
  await wait(25);
  assert.equal(b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE').length, 1);

  // Site creates blob URL AFTER capture already sent the PDF -> trailing click MUST be suppressed
  const lateUrl = b.sandbox.URL.createObjectURL(xhr.response);
  const aTrailing = new b.FakeAnchor();
  aTrailing.href = lateUrl;
  aTrailing.download = 'TCGplayer_PackingSlips_20261231_000000.pdf';
  aTrailing.click();
  assert.equal(b.getAnchorNativeClicks(), 0);

  // After disarm, a manual slip export within 10s MUST NOT be swallowed
  b.sendWindowMessage({ type: 'TCGPRINT_DISARM', token });
  const manualUrl = b.sandbox.URL.createObjectURL(new b.TrackedBlob([makeSyntheticPdfBytes(300, 'MANUAL')], { type: 'application/pdf' }));
  const aManual = new b.FakeAnchor();
  aManual.href = manualUrl;
  aManual.download = 'TCGplayer_PackingSlips_20261231_000002.pdf';
  aManual.click();
  assert.equal(b.getAnchorNativeClicks(), 1);
});

test('pdf-bridge ignores non-slip PDFs like invoice.pdf so real packing slip is captured and suppressed', async () => {
  const b = createBridgeSandbox();
  const token = makeUuid(204);
  b.sendWindowMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: ORDER_A });

  const invBlob = new b.TrackedBlob([makeSyntheticPdfBytes(256, 'INVOICE')], { type: 'application/pdf' });
  const aInv = new b.FakeAnchor();
  aInv.href = b.sandbox.URL.createObjectURL(invBlob);
  aInv.download = 'invoice.pdf';
  aInv.click();
  await wait(20);
  assert.equal(b.getAnchorNativeClicks(), 1);
  assert.equal(b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE').length, 0);

  const slipBlob = new b.TrackedBlob([FIXTURE_PDF], { type: 'application/pdf' });
  const aSlip = new b.FakeAnchor();
  aSlip.href = b.sandbox.URL.createObjectURL(slipBlob);
  aSlip.download = 'TCGplayer_PackingSlips_20261231_000003.pdf';
  aSlip.click();
  await wait(20);
  assert.equal(b.getAnchorNativeClicks(), 1);
  const sent = b.posted.filter(p => p.data?.type === 'TCGPRINT_PDF_BRIDGE');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.pdfBase64, FIXTURE_PDF.toString('base64'));
});

test('content.js holds B arm while A export is outstanding, then allows B once A settles', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true });
  await wait(25);
  env.document.getElementById('tcgprint-button').click();
  await wait(30);
  const armA = env.stats.sentMessages.find(m => m.type === 'TCGPRINT_ARM' && m.orderId === ORDER_A);
  assert.ok(armA);

  // Navigate to B while A's export is still outstanding
  env.setRoute(`/orders/${ORDER_B}`, ORDER_B);
  await wait(35);
  env.document.getElementById('tcgprint-button').click();
  await wait(25);
  assert.equal(env.stats.sentMessages.some(m => m.type === 'TCGPRINT_ARM' && m.orderId === ORDER_B), false);
  assert.match(env.document.getElementById('tcgprint-status').title, /previous order export/i);

  // Once bridge reports A's abandoned export settled, B arms immediately
  env.emitBridgeSettled(armA.token);
  env.document.getElementById('tcgprint-button').click();
  await wait(25);
  assert.equal(env.stats.sentMessages.some(m => m.type === 'TCGPRINT_ARM' && m.orderId === ORDER_B), true);
});

test('content.js reports unknown print state after 95s timeout once slip was already submitted', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true, manualTimers: true });
  env.setSendResponder(async msg => {
    if (msg.type === 'TCGPRINT_ARM') return { ok: true, extensionVersion: '1.1.0' };
    if (msg.type === 'TCGPRINT_PDF') return new Promise(() => {});
    return { ok: true };
  });
  env.document.getElementById('tcgprint-button').click();
  await wait(15);
  const armA = env.stats.sentMessages.find(m => m.type === 'TCGPRINT_ARM');
  env.emitBridgePdf(ORDER_A, armA.token);
  await wait(10);
  const t95 = env.getFakeTimers().find(([, t]) => t.ms === 95000);
  assert.ok(t95);
  env.fireFakeTimer(t95[0]);
  const title = env.document.getElementById('tcgprint-status').title;
  assert.match(title, /check the printer/i);
  assert.doesNotMatch(title, /nothing was printed/i);
});

test('content.js allows clicking B and avoids painting A error when leaving A mid-arm', async () => {
  const env = createContentSandbox({ initialPath: `/orders/${ORDER_A}`, initialHeader: ORDER_A, hasPopover: true });
  let resolveArmA;
  env.setSendResponder(msg => {
    if (msg.type === 'TCGPRINT_ARM' && msg.orderId === ORDER_A) {
      return new Promise(r => { resolveArmA = () => r({ ok: true, extensionVersion: '1.1.0' }); });
    }
    return Promise.resolve({ ok: true, extensionVersion: '1.1.0' });
  });
  await wait(25);
  env.document.getElementById('tcgprint-button').click();
  await wait(10);

  // Navigate to B while A's TCGPRINT_ARM is still pending
  env.setRoute(`/orders/${ORDER_B}`, ORDER_B);
  await wait(35);
  const btn = env.document.getElementById('tcgprint-button');
  assert.equal(btn.disabled, false);
  btn.click();
  await wait(15);
  assert.equal(env.stats.sentMessages.some(m => m.type === 'TCGPRINT_ARM' && m.orderId === ORDER_B), true);

  // Stale A arm resolves late -> silently cancelled, B's status stays clean
  resolveArmA();
  await wait(30);
  assert.equal(env.stats.sentMessages.some(m => m.type === 'TCGPRINT_CANCEL' && m.orderId === ORDER_A), true);
  assert.equal(env.document.getElementById('tcgprint-status').textContent, '');
});
