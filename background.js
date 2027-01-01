import {
  HOST,
  ORDER_RE,
  UUID_RE,
  MAX_PDF_BASE64_BYTES,
  DUPLICATE_WINDOW_MS,
  RECENT_TOKEN_TTL_MS,
  MAX_RECENT_PRINTS,
  orderFromUrl,
  eligibleDownload,
  describeError,
  inspectPdfBase64,
  pruneRecentPrints,
  findDuplicatePrint,
} from './core.js';

const SELLER_ORIGIN = 'https://sellerportal.tcgplayer.com';
const RECENT_STORAGE_KEY = 'recentPrints';
const DEFAULT_PENDING_TTL_MS = 90000;
const DEFAULT_HEALTH_CACHE_TTL_MS = 15000;

function urlOrigin(value) { try { return new URL(value).origin; } catch { return null; } }

export function initBackground(chromeApi, options = {}) {
  const VERSION = chromeApi.runtime.getManifest().version;
  const now = options.now || (() => Date.now());
  const pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
  const healthCacheTtlMs = options.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS;
  const duplicateWindowMs = options.duplicateWindowMs ?? DUPLICATE_WINDOW_MS;
  const recentTokenTtlMs = options.recentTokenTtlMs ?? RECENT_TOKEN_TTL_MS;
  const maxRecentPrints = options.maxRecentPrints ?? MAX_RECENT_PRINTS;

  let serial = Promise.resolve();
  let helperHealthyUntil = 0;
  const inFlightByToken = new Map();

  function exclusively(fn) {
    const result = serial.then(fn, fn);
    serial = result.catch(() => {});
    return result;
  }

  function isTrustedSellerTopFrame(sender) {
    if (sender.id !== chromeApi.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) return false;
    if (urlOrigin(sender.url) !== SELLER_ORIGIN || (sender.origin !== undefined && sender.origin !== SELLER_ORIGIN)) return false;
    return true;
  }

  // Accept order-page messages only from our top-frame content script, on the
  // seller portal, for the order the tab is showing right now.
  async function trustedOrder(message, sender) {
    if (!isTrustedSellerTopFrame(sender)) return null;
    if (typeof message.orderId !== 'string' || !ORDER_RE.test(message.orderId)) return null;
    let liveTab = null;
    try { liveTab = await chromeApi.tabs.get(sender.tab.id); } catch {}
    const liveOrder = orderFromUrl(liveTab?.url || '');
    return liveOrder && liveOrder === message.orderId ? liveOrder : null;
  }

  async function native(message) {
    let result;
    try { result = await chromeApi.runtime.sendNativeMessage(HOST, message); }
    catch (error) {
      helperHealthyUntil = 0;
      throw new Error(error.message);
    }
    if (!result || !result.ok) {
      helperHealthyUntil = 0;
      throw new Error(result?.error || 'HELPER_CRASHED');
    }
    helperHealthyUntil = now() + healthCacheTtlMs;
    return result;
  }

  function failure(error) {
    const { code, message, setup } = describeError(error?.message ?? error);
    return { ok: false, state: 'error', code, error: message, setup };
  }

  function openSetup() { return chromeApi.tabs.create({ url: chromeApi.runtime.getURL('setup.html') }); }
  async function getPending() { return (await chromeApi.storage.session.get('pending')).pending; }
  async function setPending(p) { await chromeApi.storage.session.set({ pending: p }); }
  async function clearPendingIfToken(token) {
    const current = await getPending();
    if (current && current.token === token) await chromeApi.storage.session.remove('pending');
  }

  async function getRecentPrints() {
    const raw = (await chromeApi.storage.session.get(RECENT_STORAGE_KEY))[RECENT_STORAGE_KEY];
    return pruneRecentPrints(raw, now(), { maxEntries: maxRecentPrints, ttlMs: recentTokenTtlMs });
  }

  async function recordRecentPrint(entry) {
    const list = await getRecentPrints();
    list.push(entry);
    const pruned = pruneRecentPrints(list, now(), { maxEntries: maxRecentPrints, ttlMs: recentTokenTtlMs });
    await chromeApi.storage.session.set({ [RECENT_STORAGE_KEY]: pruned });
  }

  async function isStaleArmedPending(p, sender) {
    if (!p || p.phase !== 'armed') return false;
    if (now() >= p.expires) return true;
    if (sender && p.tabId === sender.tab?.id && p.documentId && sender.documentId && p.documentId !== sender.documentId) {
      return true;
    }
    try {
      const tab = await chromeApi.tabs.get(p.tabId);
      if (orderFromUrl(tab?.url || '') !== p.orderId) return true;
      // Rejects once the page that clicked is gone, such as after a reload, so
      // an order in another tab need not wait for the request to expire.
      if (p.documentId) await chromeApi.tabs.sendMessage(p.tabId, { type: 'TCGPRINT_PROBE' }, { documentId: p.documentId });
      return false;
    } catch {
      return true;
    }
  }

  async function notifyStatus(p, result) {
    await chromeApi.storage.local.set({ lastResult: { ...result, orderId: p.orderId, time: now() } });
    try { await chromeApi.tabs.sendMessage(p.tabId, { type: 'TCGPRINT_STATUS', token: p.token, ...result }); } catch {}
  }

  async function executePrintHandoff(p, pdfBase64, fingerprint) {
    let result;
    try {
      const tab = await chromeApi.tabs.get(p.tabId);
      if (orderFromUrl(tab.url) !== p.orderId) throw new Error('PDF_ORDER_MISMATCH');
      result = await native({ command: 'print', orderId: p.orderId, requestId: p.token, pdfBase64 });
    } catch (error) {
      result = failure(error);
    }
    return exclusively(async () => {
      try {
        if (result.ok) {
          await recordRecentPrint({
            token: p.token,
            orderId: p.orderId,
            fingerprint,
            ok: true,
            state: result.state || 'completed',
            time: now(),
          });
        }
        await notifyStatus(p, result);
        await clearPendingIfToken(p.token);
        return result;
      } finally {
        inFlightByToken.delete(p.token);
      }
    });
  }

  async function handleMessage(message, sender) {
    // The popup has no tab; the setup page runs in one. Both are our own pages.
    // Keep ping and setup outside the print state lock so UI checks never stall
    // behind an in-flight native print job.
    const fromExtensionPage = sender.id === chromeApi.runtime.id && (sender.url || '').startsWith(chromeApi.runtime.getURL(''));
    if (message?.type === 'TCGPRINT_PING' && fromExtensionPage) {
      return { ...await native({ command: 'ping' }), extensionVersion: VERSION };
    }
    if (message?.type === 'TCGPRINT_OPEN_SETUP' && sender.id === chromeApi.runtime.id) {
      await openSetup();
      return { ok: true };
    }

    // Allow a trusted seller-portal top frame to cancel its own armed request
    // even if SPA navigation already changed the tab URL away from orderId.
    if (message?.type === 'TCGPRINT_CANCEL') {
      if (!isTrustedSellerTopFrame(sender)) throw new Error('Untrusted order-page message.');
      if (typeof message.orderId !== 'string' || !ORDER_RE.test(message.orderId)) throw new Error('Untrusted order-page message.');
      return exclusively(async () => {
        const p = await getPending();
        if (!p) return { ok: true };
        if (p.token !== message.token || p.tabId !== sender.tab.id || p.orderId !== message.orderId || (p.documentId && sender.documentId && p.documentId !== sender.documentId)) {
          throw new Error('No matching print request.');
        }
        if (p.phase === 'armed') await chromeApi.storage.session.remove('pending');
        return { ok: true };
      });
    }

    const orderId = await trustedOrder(message, sender);
    if (!orderId) throw new Error('Untrusted order-page message.');

    if (message.type === 'TCGPRINT_ARM') {
      if (message.clientVersion !== VERSION) throw new Error('The extension was updated. Refresh this page.');
      if (typeof message.token !== 'string' || !UUID_RE.test(message.token)) throw new Error('Invalid print request token.');
      return exclusively(async () => {
        if (inFlightByToken.size > 0) {
          throw new Error('A print request is already in progress.');
        }
        const recent = await getRecentPrints();
        if (recent.some(e => e.token === message.token)) {
          throw new Error('Invalid print request token.');
        }
        const current = await getPending();
        if (current && now() < current.expires) {
          if (current.phase === 'armed' && await isStaleArmedPending(current, sender)) {
            await chromeApi.storage.session.remove('pending');
          } else {
            throw new Error('A print request is already in progress.');
          }
        }
        if (now() >= helperHealthyUntil) {
          await native({ command: 'ping' });
        }
        const created = now();
        const p = {
          orderId,
          tabId: sender.tab.id,
          token: message.token,
          created,
          expires: created + pendingTtlMs,
          phase: 'armed',
          documentId: sender.documentId || null,
        };
        await setPending(p);
        return { ok: true, state: 'armed', extensionVersion: VERSION };
      });
    }

    if (message.type === 'TCGPRINT_PDF') {
      // Phase 1: serialize state lookup/validation/claim inside the short lock.
      const decision = await exclusively(async () => {
        if (typeof message.token === 'string' && inFlightByToken.has(message.token)) {
          return { kind: 'await', promise: inFlightByToken.get(message.token) };
        }
        if (inFlightByToken.size > 0) {
          throw new Error('A print request is already in progress.');
        }
        const recent = await getRecentPrints();
        const tokenDup = findDuplicatePrint(recent, {
          token: message.token,
          orderId,
          fingerprint: null,
          now: now(),
          duplicateWindowMs,
          tokenTtlMs: recentTokenTtlMs,
        });
        if (tokenDup?.kind === 'token') {
          return { kind: 'immediate', result: { ok: true, state: 'duplicate' } };
        }

        const p = await getPending();
        if (!p || p.token !== message.token || p.tabId !== sender.tab.id || p.orderId !== orderId || (p.documentId && p.documentId !== sender.documentId)) {
          throw new Error('No matching print request.');
        }
        if (p.phase !== 'armed' || now() >= p.expires) {
          throw new Error('Unsupported extension message.');
        }

        const inspected = inspectPdfBase64(message.pdfBase64, MAX_PDF_BASE64_BYTES);
        if (!inspected.ok) {
          await clearPendingIfToken(p.token);
          const errResult = failure(new Error(inspected.error));
          await notifyStatus(p, errResult);
          return { kind: 'immediate', result: errResult };
        }

        const contentDup = findDuplicatePrint(recent, {
          token: null,
          orderId,
          fingerprint: inspected.fingerprint,
          now: now(),
          duplicateWindowMs,
          tokenTtlMs: recentTokenTtlMs,
        });
        if (contentDup?.kind === 'content') {
          const dupResult = { ok: true, state: 'duplicate' };
          await recordRecentPrint({
            token: p.token,
            orderId: p.orderId,
            fingerprint: inspected.fingerprint,
            ok: true,
            state: 'duplicate',
            time: now(),
          });
          await notifyStatus(p, dupResult);
          await clearPendingIfToken(p.token);
          return { kind: 'immediate', result: dupResult };
        }

        p.phase = 'processing';
        await setPending(p);
        const workPromise = executePrintHandoff(p, message.pdfBase64, inspected.fingerprint);
        inFlightByToken.set(p.token, workPromise);
        return { kind: 'await', promise: workPromise };
      });

      if (decision.kind === 'immediate') return decision.result;
      return decision.promise;
    }

    throw new Error('Unsupported extension message.');
  }

  chromeApi.runtime.onInstalled?.addListener(({ reason }) => {
    if (reason === chromeApi.runtime.OnInstalledReason.INSTALL) openSetup();
  });

  chromeApi.runtime.onMessage.addListener((message, sender, reply) => {
    handleMessage(message, sender).then(reply, error => reply(failure(error)));
    return true;
  });

  // Evict stale armed requests when their tab closes or navigates away so the
  // next order in a batch is never locked out for 90 seconds.
  chromeApi.tabs?.onRemoved?.addListener(tabId => {
    exclusively(async () => {
      const p = await getPending();
      if (p && p.phase === 'armed' && p.tabId === tabId) {
        await chromeApi.storage.session.remove('pending');
      }
    }).catch(() => {});
  });

  chromeApi.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
    // A "loading" status alone is not navigation: a frame can load between the
    // click and the PDF. Reloads are caught by documentId on the next print.
    if (changeInfo.url === undefined) return;
    exclusively(async () => {
      const p = await getPending();
      if (!p || p.phase !== 'armed' || p.tabId !== tabId) return;
      if (orderFromUrl(changeInfo.url) !== p.orderId) {
        await chromeApi.storage.session.remove('pending');
      }
    }).catch(() => {});
  });

  chromeApi.downloads?.onChanged?.addListener(delta => {
    if (delta.state?.current !== 'complete') return;
    exclusively(async () => {
      const p = await getPending();
      if (!p || p.phase !== 'armed' || now() >= p.expires) return;
      const [item] = await chromeApi.downloads.search({ id: delta.id });
      if (!item || !eligibleDownload(item, p)) return;
      // The one-click contract requires captured bytes, without Save As or a
      // filesystem permission prompt. A completed download alone is not enough.
      await notifyStatus(p, { ok: false, state: 'error', error: 'The packing slip downloaded but was not captured, so nothing printed. Refresh the order page and try again.' });
      await clearPendingIfToken(p.token);
    }).catch(error => console.warn('TCG Order Printer handoff failed:', error.message));
  });

  return { handleMessage };
}

if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  initBackground(chrome);
}
