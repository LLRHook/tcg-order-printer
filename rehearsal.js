import {
  DUPLICATE_WINDOW_MS, RECENT_TOKEN_TTL_MS, MAX_RECENT_PRINTS, ORDER_RE,
  describeError, findDuplicatePrint, inspectPdfBase64, pruneRecentPrints,
} from './core.js';

const ORDER = 'DEMO0001-SAMPLE-00001';
const OTHER = 'DEMO0002-SAMPLE-00002';
const ORIGINAL = '00000000-0000-4000-8000-000000000001';
const RETRY = '00000000-0000-4000-8000-000000000002';
const seconds = DUPLICATE_WINDOW_MS / 1000;

// Only the extension's header and fingerprint checks run here. The sample
// describes the embedded order explicitly instead of pretending to parse a PDF.
function sampleBytes(order, revision = 1) {
  return btoa(`%PDF-1.4\n% Fictional slip ${order} v${revision}\n%%EOF\n`);
}

export const scenarios = [
  { id: 'first', label: 'First click' },
  { id: 'repeat', label: `Same slip after ${seconds} seconds`, elapsed: DUPLICATE_WINDOW_MS },
  { id: 'later', label: `Same slip after ${seconds + 1} seconds`, elapsed: DUPLICATE_WINDOW_MS + 1000 },
  { id: 'replay', label: 'Replay click after 1 minute', elapsed: 60000, replay: true },
  { id: 'changed', label: 'Revised slip after 5 seconds', elapsed: 5000, revision: 2 },
  { id: 'mismatch', label: 'Slip for another order', slip: OTHER },
  { id: 'invalid', label: 'Damaged download', damaged: true },
  { id: 'bad-id', label: 'Incomplete order number', order: 'DEMO0001-SAMPLE' },
  { id: 'queue', label: 'Previous job unresolved', queueUnknown: true },
];

// Each selection starts from a fixed timeline. No clock, saved orders or
// print history enter the rehearsal, and no request payload leaves it.
export function rehearse(id) {
  const sample = scenarios.find(item => item.id === id);
  if (!sample) throw new RangeError('Unknown rehearsal scenario');
  const { elapsed: now = 0, replay, order = ORDER, slip = ORDER, revision, damaged } = sample;
  const pair = { order, slip: damaged ? 'Unreadable' : slip };
  if (!ORDER_RE.test(order)) {
    return { ...pair, kind: 'invalid', title: 'Invalid order number',
      detail: 'The order number is incomplete. The extension would stop before requesting a packing slip.' };
  }
  const recent = pruneRecentPrints(now ? [{
    token: ORIGINAL, orderId: ORDER, time: 0, ok: true, state: 'completed',
    fingerprint: inspectPdfBase64(sampleBytes(ORDER)).fingerprint,
  }] : [], now);
  const token = replay ? ORIGINAL : RETRY;
  if (findDuplicatePrint(recent, { token, now })) {
    return { ...pair, kind: 'token', title: 'Duplicate click skipped',
      detail: `The same click was already handled. The extension remembers up to ${MAX_RECENT_PRINTS} recent requests for up to ${RECENT_TOKEN_TTL_MS / 60000} minutes, even after the ${seconds}-second slip check ends.` };
  }
  const pdf = inspectPdfBase64(damaged ? btoa('broken download') : sampleBytes(slip, revision));
  if (!pdf.ok) {
    return { ...pair, kind: 'invalid', title: 'Invalid PDF blocked',
      detail: `${describeError(pdf.code).message} The extension would stop before sending it to the helper.` };
  }
  if (findDuplicatePrint(recent, { orderId: order, fingerprint: pdf.fingerprint, now })) {
    return { ...pair, kind: 'content', title: 'Duplicate slip skipped',
      detail: `The order and PDF match a successful print within ${seconds} seconds. A skipped click does not restart the timer.` };
  }
  if (slip !== order) {
    return { ...pair, kind: 'mismatch', title: 'Helper would refuse this pair',
      detail: `${describeError('PDF_ORDER_MISMATCH').message} This example compares sample IDs. Only the helper reads the actual slip.` };
  }
  if (sample.queueUnknown) {
    return { ...pair, kind: 'queue', title: 'Helper would pause for a queue check',
      detail: `Sample helper response — ${describeError('PREVIOUS_SUBMISSION_NEEDS_QUEUE_CHECK').message} Confirm the outcome before trying again.` };
  }
  const reason = revision ? 'The PDF changed, so the previous fingerprint no longer matches.'
    : now ? `This is a new click more than ${seconds} seconds after the previous print.`
    : 'Both documents belong to the same sample order. There is no previous print.';
  return { ...pair, kind: 'pass', title: 'Would continue to the helper',
    detail: `${reason} The helper still checks the slip and printer queue.` };
}
