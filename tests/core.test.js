import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  orderFromUrl,
  officialUrl,
  eligibleDownload,
  describeError,
  encodeBytesToBase64,
  inspectPdfBase64,
  pruneRecentPrints,
  findDuplicatePrint,
} from '../core.js';

const ORDER = 'ABCD1234-EF5678-9ABCD';

test('orderFromUrl accepts only seller-portal order pages', () => {
  assert.equal(orderFromUrl(`https://sellerportal.tcgplayer.com/orders/${ORDER.toLowerCase()}/`), ORDER);
  assert.equal(orderFromUrl(`https://evil.example/orders/${ORDER}`), null);
  assert.equal(orderFromUrl(`https://sellerportal.tcgplayer.com/orders/${ORDER}/items`), null);
  assert.equal(orderFromUrl('https://sellerportal.tcgplayer.com/orders/NOT-AN-ORDER'), null);
  assert.equal(orderFromUrl('not a url'), null);
});

test('officialUrl requires https on tcgplayer.com', () => {
  assert.ok(officialUrl('https://store.tcgplayer.com/x.pdf'));
  assert.ok(officialUrl('blob:https://sellerportal.tcgplayer.com/1234'));
  assert.ok(!officialUrl('http://sellerportal.tcgplayer.com/x.pdf'));
  assert.ok(!officialUrl('https://tcgplayer.com.evil.example/x.pdf'));
});

test('eligibleDownload matches only an armed, fresh, official packing slip', () => {
  const now = Date.now();
  const pending = { phase: 'armed', expires: now + 60000, created: now - 500 };
  const item = { filename: '/Users/me/Downloads/TCGplayer_PackingSlips_20261002_103919.pdf', state: 'complete', startTime: new Date(now).toISOString(), url: 'blob:https://sellerportal.tcgplayer.com/abc' };
  assert.ok(eligibleDownload(item, pending));
  assert.ok(!eligibleDownload(item, { ...pending, phase: 'processing' }));
  assert.ok(!eligibleDownload(item, { ...pending, expires: now - 1 }));
  assert.ok(!eligibleDownload({ ...item, filename: 'invoice.pdf' }, pending));
  assert.ok(!eligibleDownload({ ...item, startTime: new Date(now - 60000).toISOString() }, pending));
  assert.ok(!eligibleDownload({ ...item, startTime: new Date(pending.created - 500).toISOString() }, pending));
  assert.ok(!eligibleDownload({ ...item, referrer: 'https://sellerportal.tcgplayer.com/orders/WXYZ9876-AB1234-5CDEF' }, { ...pending, orderId: ORDER }));
  assert.ok(!eligibleDownload({ ...item, url: 'https://evil.example/x.pdf' }, pending));
});

test('describeError maps Chrome and helper errors to setup guidance', () => {
  assert.deepEqual(describeError('Specified native messaging host not found.'), { code: 'HELPER_NOT_INSTALLED', message: 'The print helper is not installed.', setup: true });
  assert.equal(describeError('Access to the specified native messaging host is forbidden.').code, 'EXTENSION_NOT_ALLOWED');
  assert.equal(describeError('PRINTER_QUEUE_UNAVAILABLE').setup, true);
  assert.deepEqual(describeError('PDF_ORDER_MISMATCH'), { code: 'PDF_ORDER_MISMATCH', message: 'The packing slip is for a different order.', setup: false });
  assert.equal(describeError('Something else').message, 'Something else');
});

test('encodeBytesToBase64 matches Node Buffer across padding boundaries and multi-chunk PDFs', () => {
  for (const len of [0, 1, 2, 3, 4, 5, 12287, 12288, 12289, 12290, 40001]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 73 + 19) & 0xff;
    assert.equal(encodeBytesToBase64(bytes), Buffer.from(bytes).toString('base64'));
  }
  const fixture = fs.readFileSync(new URL('./fixtures/other-order-slip.pdf', import.meta.url));
  assert.equal(encodeBytesToBase64(new Uint8Array(fixture)), fixture.toString('base64'));
});

test('inspectPdfBase64 validates PDF magic header, Base64 structure, size limits, and fingerprints', () => {
  const fixture = fs.readFileSync(new URL('./fixtures/other-order-slip.pdf', import.meta.url));
  const validB64 = fixture.toString('base64');
  const res = inspectPdfBase64(validB64);
  assert.equal(res.ok, true);
  assert.match(res.fingerprint, /^\d+:[0-9a-f]{16}$/);

  // 1-byte mutation changes the content fingerprint
  const mutated = Buffer.from(fixture);
  mutated[mutated.length - 1] ^= 0x01;
  const mutatedRes = inspectPdfBase64(mutated.toString('base64'));
  assert.equal(mutatedRes.ok, true);
  assert.notEqual(mutatedRes.fingerprint, res.fingerprint);

  // Accepts all valid 6th-byte variants after '%PDF-' (including 5-byte minimal header)
  assert.equal(inspectPdfBase64(Buffer.from('%PDF-').toString('base64')).ok, true);
  assert.equal(inspectPdfBase64(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff]).toString('base64')).ok, true);

  // Rejects non-PDF, empty, truncated, malformed, and oversized payloads
  assert.equal(inspectPdfBase64('').code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(inspectPdfBase64(null).code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(inspectPdfBase64(Buffer.from('NOT-A-PDF').toString('base64')).code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(inspectPdfBase64('JVBERi0').code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(inspectPdfBase64('JVBERi0!').code, 'INVALID_OR_INCOMPLETE_PDF');
  assert.equal(inspectPdfBase64('JVBERi0=AAAA').code, 'INVALID_OR_INCOMPLETE_PDF');
  const tooLarge = inspectPdfBase64(validB64, 16);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error, 'PDF exceeds transfer limit.');
});

test('pruneRecentPrints and findDuplicatePrint bound history and respect windows', () => {
  const now = 1_000_000;
  const many = Array.from({ length: 200 }, (_, i) => ({
    token: `t-${i}`,
    orderId: ORDER,
    fingerprint: `fp-${i}`,
    ok: true,
    time: now - (200 - i) * 100,
  }));
  many.unshift({ token: 'expired', orderId: ORDER, fingerprint: 'old', ok: true, time: now - 400_000 });
  const pruned = pruneRecentPrints(many, now, { maxEntries: 128, ttlMs: 300_000 });
  assert.equal(pruned.length, 128);
  assert.equal(pruned[0].token, 't-72');
  assert.equal(pruned[127].token, 't-199');

  const entries = [
    { token: 'tok-fail', orderId: ORDER, fingerprint: 'fp-1', ok: false, state: 'error', time: now - 1000 },
    { token: 'tok-ok', orderId: ORDER, fingerprint: 'fp-2', ok: true, state: 'completed', time: now - 5000 },
    { token: 'tok-old', orderId: ORDER, fingerprint: 'fp-3', ok: true, state: 'completed', time: now - 25000 },
    { token: 'tok-dup', orderId: ORDER, fingerprint: 'fp-3', ok: true, state: 'duplicate', time: now - 5000 },
  ];
  assert.equal(findDuplicatePrint(entries, { token: 'tok-ok', orderId: ORDER, fingerprint: 'other', now })?.kind, 'token');
  assert.equal(findDuplicatePrint(entries, { token: 'tok-dup', orderId: ORDER, fingerprint: 'other', now })?.kind, 'token');
  assert.equal(findDuplicatePrint(entries, { token: 'tok-new', orderId: ORDER, fingerprint: 'fp-2', now, duplicateWindowMs: 15000 })?.kind, 'content');
  assert.equal(findDuplicatePrint(entries, { token: 'tok-new', orderId: ORDER, fingerprint: 'fp-1', now, duplicateWindowMs: 15000 }), null);
  // A skipped duplicate entry at -5s must NOT extend the 15s window of the real print at -25s.
  assert.equal(findDuplicatePrint(entries, { token: 'tok-new', orderId: ORDER, fingerprint: 'fp-3', now, duplicateWindowMs: 15000 }), null);
});
