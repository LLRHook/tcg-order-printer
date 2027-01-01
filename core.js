export const HOST = 'io.github.llrhook.tcg_order_printer';
export const ORDER_RE = /^[A-Z0-9]{8}-[A-Z0-9]{6}-[A-Z0-9]{5}$/;
export const FILE_RE = /^TCGplayer_PackingSlips_[A-Za-z0-9_ -]+(?:\s*\(\d+\))?\.pdf$/i;
export const UUID_RE = /^[a-f0-9-]{36}$/i;
export const MAX_PDF_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_BASE64_BYTES = 24 * 1024 * 1024;
export const DUPLICATE_WINDOW_MS = 15000;
export const RECENT_TOKEN_TTL_MS = 300000;
export const MAX_RECENT_PRINTS = 128;

const B64_VALID = new Uint8Array(128);
for (let c = 65; c <= 90; c++) B64_VALID[c] = 1;
for (let c = 97; c <= 122; c++) B64_VALID[c] = 1;
for (let c = 48; c <= 57; c++) B64_VALID[c] = 1;
B64_VALID[43] = 1; // +
B64_VALID[47] = 1; // /

export function orderFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.origin !== 'https://sellerportal.tcgplayer.com') return null;
    const match = u.pathname.match(/^\/orders\/([^/]+)\/?$/);
    const id = match && decodeURIComponent(match[1]).toUpperCase();
    return id && ORDER_RE.test(id) ? id : null;
  } catch { return null; }
}
export function officialUrl(value) {
  try {
    const u = new URL(value.startsWith('blob:') ? value.slice(5) : value);
    return u.protocol === 'https:' && (u.hostname === 'tcgplayer.com' || u.hostname.endsWith('.tcgplayer.com'));
  } catch { return false; }
}
export function eligibleDownload(item, pending) {
  const file = (item.filename || '').split(/[\\/]/).pop();
  if (!pending || pending.phase !== 'armed' || Date.now() >= pending.expires) return false;
  if (item.state !== 'complete' || !FILE_RE.test(file) || item.exists === false) return false;
  const started = Date.parse(item.startTime);
  if (!Number.isFinite(started) || started < pending.created) return false;
  if (pending.orderId && item.referrer) {
    const refOrder = orderFromUrl(item.referrer);
    if (refOrder && refOrder !== pending.orderId) return false;
  }
  return officialUrl(item.url || '') || officialUrl(item.finalUrl || '') || officialUrl(item.referrer || '');
}

// Encodes raw PDF bytes to standard Base64 without building one giant
// intermediate binary string or spreading 32K arguments onto the call stack.
export function encodeBytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  // Chunk size is a multiple of 3 bytes so intermediate chunks emit no '=' padding.
  const CHUNK = 12288;
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

// Single-pass Base64 structure + '%PDF-' magic header validation and 64-bit
// content fingerprint with zero intermediate allocations.
export function inspectPdfBase64(pdfBase64, maxLength = MAX_PDF_BASE64_BYTES) {
  if (typeof pdfBase64 !== 'string') {
    return { ok: false, code: 'INVALID_OR_INCOMPLETE_PDF', error: 'INVALID_OR_INCOMPLETE_PDF' };
  }
  const len = pdfBase64.length;
  if (len > maxLength) {
    return { ok: false, code: 'PDF_TOO_LARGE', error: 'PDF exceeds transfer limit.' };
  }
  // '%PDF-' (5 bytes) encodes to 'JVBERi' followed by '0', '1', '2', or '3' depending on byte 6.
  const c6 = len >= 8 ? pdfBase64.charCodeAt(6) : 0;
  if (len < 8 || (len & 3) !== 0 || !pdfBase64.startsWith('JVBERi') || c6 < 48 || c6 > 51) {
    return { ok: false, code: 'INVALID_OR_INCOMPLETE_PDF', error: 'INVALID_OR_INCOMPLETE_PDF' };
  }
  let pad = 0;
  if (pdfBase64.charCodeAt(len - 1) === 61) {
    pad = pdfBase64.charCodeAt(len - 2) === 61 ? 2 : 1;
  }
  const dataEnd = len - pad;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < dataEnd; i++) {
    const c = pdfBase64.charCodeAt(i);
    if (c >= 128 || !B64_VALID[c]) {
      return { ok: false, code: 'INVALID_OR_INCOMPLETE_PDF', error: 'INVALID_OR_INCOMPLETE_PDF' };
    }
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + (i & 255)), 0x85ebca6b);
  }
  const fingerprint = `${len}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  return { ok: true, fingerprint };
}

export function pruneRecentPrints(entries, now = Date.now(), { maxEntries = MAX_RECENT_PRINTS, ttlMs = RECENT_TOKEN_TTL_MS } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const fresh = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry.time !== 'number' || now - entry.time > ttlMs || entry.time > now + 60000) continue;
    fresh.push(entry);
  }
  return fresh.length > maxEntries ? fresh.slice(fresh.length - maxEntries) : fresh;
}

export function findDuplicatePrint(entries, { token, orderId, fingerprint, now = Date.now(), duplicateWindowMs = DUPLICATE_WINDOW_MS, tokenTtlMs = RECENT_TOKEN_TTL_MS } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  let contentMatch = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry.time !== 'number') continue;
    const age = now - entry.time;
    if (age < -60000 || age > tokenTtlMs) continue;
    if (token && entry.token === token) return { kind: 'token', entry };
    if (!contentMatch && entry.ok && entry.state !== 'duplicate' && entry.orderId === orderId && fingerprint && entry.fingerprint === fingerprint && age <= duplicateWindowMs) {
      contentMatch = { kind: 'content', entry };
    }
  }
  return contentMatch;
}

const ERROR_TEXT = {
  HELPER_NOT_INSTALLED: 'The print helper is not installed.',
  EXTENSION_NOT_ALLOWED: 'The print helper has not been set up for this extension.',
  SETUP_REQUIRED: 'Print helper setup is not finished.',
  PRINTER_NOT_CONFIGURED: 'No label printer is configured.',
  RETURN_ADDRESS_NOT_CONFIGURED: 'No return address is configured.',
  PRINTER_QUEUE_UNAVAILABLE: 'The label printer is offline or was removed.',
  HELPER_CRASHED: 'The print helper stopped unexpectedly.',
  LOCAL_PRINT_HELPER_ERROR: 'The print helper hit an error.',
  PDF_ORDER_MISMATCH: 'The packing slip is for a different order.',
  UNSUPPORTED_PACKING_SLIP: 'Could not read the address on this packing slip.',
  INVALID_OR_INCOMPLETE_PDF: 'The packing slip download was incomplete.',
  PREVIOUS_SUBMISSION_NEEDS_QUEUE_CHECK: 'A previous print of this order has not finished. Check the printer queue.',
  PRINTER_JOB_CANCELLED_OR_ABORTED: 'The printer cancelled the job.'
};
const SETUP_ERRORS = new Set(['HELPER_NOT_INSTALLED', 'EXTENSION_NOT_ALLOWED', 'SETUP_REQUIRED', 'PRINTER_NOT_CONFIGURED', 'RETURN_ADDRESS_NOT_CONFIGURED', 'PRINTER_QUEUE_UNAVAILABLE']);
// Chrome reports a missing or unauthorized host as plain-text errors; the
// helper replies with codes. Both become { code, message, setup }.
export function describeError(raw) {
  const text = String(raw || '');
  const code = /native messaging host not found/i.test(text) ? 'HELPER_NOT_INSTALLED'
    : /forbidden/i.test(text) ? 'EXTENSION_NOT_ALLOWED'
    : /exited|disconnected/i.test(text) ? 'HELPER_CRASHED'
    : text;
  return { code, message: ERROR_TEXT[code] || text || 'Printing failed.', setup: SETUP_ERRORS.has(code) };
}
