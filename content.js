(() => {
  const VERSION = chrome.runtime.getManifest().version;
  const ORDER_RE = /^[A-Z0-9]{8}-[A-Z0-9]{6}-[A-Z0-9]{5}$/;
  const PACKING = '[data-testid="OrderDetails_CustomerDetails_btnPackingSlip"]';
  const DEFAULT = '[data-testid="OrderDetails_PackingSlipList_btnDownloadDefaultByRelease"]';
  const HEADER = '[data-testid="txtOrderHeader"]';
  const IDLE_LABEL = 'Print the official packing slip and matching address label';
  const RECONCILE_COALESCE_MS = 16;
  const EXPORT_SETTLE_MS = 90000;

  let active = null;
  let armAttemptSeq = 0;
  let currentArmAttempt = null;
  let outstandingExport = null;
  let resetTimer = null;
  let reconcileTimer = null;
  let mountedWrap = null;
  let mountedPopover = null;
  let mountedOrderId = null;

  function pathOrderId() {
    const path = location.pathname.match(/^\/orders\/([^/]+)\/?$/);
    if (!path) return null;
    try {
      const id = decodeURIComponent(path[1]).toUpperCase();
      return ORDER_RE.test(id) ? id : null;
    } catch { return null; }
  }

  function orderId() {
    const id = pathOrderId();
    const heading = document.querySelector(HEADER)?.textContent.trim().match(/^Order:\s*([A-Z0-9]+-[A-Z0-9]+-[A-Z0-9]+)/i);
    if (!id || heading?.[1].toUpperCase() !== id) throw new Error('The order heading and page address do not match.');
    return id;
  }

  function safeOrderId() {
    try { return orderId(); } catch { return null; }
  }

  function clearResetTimer() {
    if (resetTimer) { clearTimeout(resetTimer); resetTimer = null; }
  }

  function clearOutstandingExport() {
    if (!outstandingExport) return;
    clearTimeout(outstandingExport.timer);
    outstandingExport = null;
  }

  function trackOutstandingExport(old) {
    clearOutstandingExport();
    const token = old.token;
    outstandingExport = {
      orderId: old.orderId,
      token,
      timer: setTimeout(() => {
        if (outstandingExport?.token === token) outstandingExport = null;
      }, EXPORT_SETTLE_MS),
    };
  }

  function clearStatus() {
    const el = document.getElementById('tcgprint-status');
    if (el) { el.replaceChildren(); el.title = ''; el.classList.remove('tcgprint-error'); }
  }

  function resetButton(button) {
    button.disabled = false;
    button.setAttribute('aria-busy', 'false');
    button.textContent = 'Print both';
    button.title = IDLE_LABEL;
    button.setAttribute('aria-label', IDLE_LABEL);
  }

  function cancelActiveForNavigation() {
    if (!active) return;
    const old = active;
    active = null;
    clearTimeout(old.timeout);
    clearResetTimer();
    window.postMessage({ type: 'TCGPRINT_DISARM', token: old.token }, location.origin);
    if (!old.submitted) {
      chrome.runtime.sendMessage({ type: 'TCGPRINT_CANCEL', orderId: old.orderId, token: old.token }).catch(() => {});
      // If nativeDefault.click() already kicked off TCGplayer's export in this
      // page, hold subsequent arms in this tab until that export settles or
      // times out so A's late blob URL can never be credited to B.
      if (old.exportClicked) trackOutstandingExport(old);
    }
    clearStatus();
    const button = document.getElementById('tcgprint-button');
    if (button) resetButton(button);
  }

  // Errors show a short status; setup problems become a link to the setup page.
  function showError(message, setup = false) {
    clearResetTimer();
    const el = document.getElementById('tcgprint-status');
    if (el) {
      el.replaceChildren();
      if (setup) {
        const link = document.createElement('button'); link.type = 'button'; link.className = 'tcgprint-setup';
        link.textContent = 'Finish setup';
        link.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'TCGPRINT_OPEN_SETUP' }).catch(() => {}));
        el.append(link);
      } else el.textContent = 'Print failed';
      el.title = message; el.classList.add('tcgprint-error');
    }
    const button = document.getElementById('tcgprint-button');
    if (button) { resetButton(button); button.title = message; }
  }

  function showProgress(text) {
    clearStatus();
    const button = document.getElementById('tcgprint-button');
    if (button && active) { button.textContent = 'Printing…'; button.title = text; }
  }

  async function waitFor(selector, expectedOrderId, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (expectedOrderId && safeOrderId() !== expectedOrderId) {
        throw new Error('The order changed before the slip downloaded.');
      }
      const found = [...document.querySelectorAll(selector)].filter(el => el.isConnected && el.getClientRects().length && !el.disabled);
      if (found.length === 1) return found[0];
      if (found.length > 1) throw new Error('The Print Default control is ambiguous.');
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error('The Print Default control was not found.');
  }

  function finish(result) {
    if (!active) return;
    const finished = active;
    window.postMessage({ type: 'TCGPRINT_DISARM', token: finished.token }, location.origin);
    clearTimeout(finished.timeout);
    clearResetTimer();
    active = null;
    const button = document.getElementById('tcgprint-button');
    if (button) { button.disabled = false; button.setAttribute('aria-busy', 'false'); }
    // If the user already navigated to a different order, do not paint stale status on it.
    if (mountedOrderId && mountedOrderId !== finished.orderId) {
      clearStatus();
      if (button) resetButton(button);
      return;
    }
    if (!result.ok) { showError(result.error || 'Printing failed.', result.setup); return; }
    if (button) {
      button.textContent = result.state === 'duplicate' ? 'Already printed' : result.state === 'submitted' ? 'Sent ✓' : 'Printed ✓';
      button.setAttribute('aria-label', result.state === 'submitted' ? 'Packing slip and address label submitted' : 'Packing slip and address label printed');
      button.title = result.state === 'duplicate' ? 'This click was already printed; duplicate skipped.' : result.state === 'completed' ? 'Packing slip and address label printed.' : 'Both pages sent to the printer.';
    }
    showProgress('');
    resetTimer = setTimeout(() => {
      resetTimer = null;
      const liveBtn = document.getElementById('tcgprint-button');
      if (liveBtn && !active) resetButton(liveBtn);
    }, 5000);
  }

  async function printPair(button) {
    if (active || currentArmAttempt) return;
    if (outstandingExport) {
      showError('The previous order export is still finishing. Wait a moment or refresh, then try again.');
      return;
    }
    let id;
    try { id = orderId(); }
    catch (error) { showError(error.message); return; }

    const attempt = { id: ++armAttemptSeq, orderId: id };
    currentArmAttempt = attempt;
    clearResetTimer();
    button.disabled = true; button.setAttribute('aria-busy', 'true'); button.setAttribute('aria-label', 'Printing packing slip and address label');
    try {
      const token = crypto.randomUUID();
      const response = await chrome.runtime.sendMessage({ type: 'TCGPRINT_ARM', orderId: id, token, clientVersion: VERSION });
      // If the user navigated away while arming, quietly cancel this stale arm
      // and avoid touching the new order's UI or blocking its clicks.
      if (currentArmAttempt !== attempt || safeOrderId() !== id) {
        if (response?.ok) chrome.runtime.sendMessage({ type: 'TCGPRINT_CANCEL', orderId: id, token }).catch(() => {});
        return;
      }
      if (!response?.ok) { const error = new Error(response?.error || 'The print helper is unavailable.'); error.setup = response?.setup; throw error; }
      if (response.extensionVersion !== VERSION) throw new Error('The extension was updated. Refresh this page.');
      active = { orderId: id, token, exportClicked: false, submitted: false, timeout: setTimeout(() => {
        const old = active;
        if (old?.submitted) {
          finish({ ok: false, error: 'The print helper did not reply in time; print result is unknown. Check the printer before retrying.' });
          return;
        }
        if (old) {
          chrome.runtime.sendMessage({ type: 'TCGPRINT_CANCEL', orderId: old.orderId, token: old.token }).catch(() => {});
          if (old.exportClicked) trackOutstandingExport(old);
        }
        finish({ ok: false, error: 'No packing slip arrived from TCGplayer. Nothing was printed.' });
      }, 95000) };
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { window.removeEventListener('message', ready); reject(new Error('The PDF capture bridge did not start. Refresh this page.')); }, 2000);
        function ready(event) {
          if (event.source === window && event.origin === location.origin && event.data?.type === 'TCGPRINT_BRIDGE_READY' && event.data.token === token) { clearTimeout(timer); window.removeEventListener('message', ready); resolve(); }
        }
        window.addEventListener('message', ready);
        window.postMessage({ type: 'TCGPRINT_ARM_BRIDGE', token, orderId: id }, location.origin);
      });
      if (!active || active.token !== token) return;
      showProgress('Getting the official packing slip…');
      if (!document.querySelector(DEFAULT)?.getClientRects().length) {
        const controls = document.querySelectorAll(PACKING);
        if (controls.length !== 1) throw new Error('The Packing Slip control is missing or ambiguous.');
        controls[0].click();
      }
      const nativeDefault = await waitFor(DEFAULT, id);
      if (!active || active.token !== token) return;
      if (orderId() !== id || !nativeDefault.isConnected) throw new Error('The order changed before the slip downloaded.');
      active.exportClicked = true;
      nativeDefault.click();
      showProgress('Printing packing slip + address label…');
    } catch (error) {
      if (active) {
        const old = active;
        await chrome.runtime.sendMessage({ type: 'TCGPRINT_CANCEL', orderId: old.orderId, token: old.token }).catch(() => {});
        if (old.exportClicked && !old.submitted) trackOutstandingExport(old);
        finish({ ok: false, error: error.message, setup: error.setup });
      } else if (currentArmAttempt === attempt && safeOrderId() === id) {
        button.disabled = false; button.setAttribute('aria-busy', 'false'); showError(error.message, error.setup);
      }
    } finally {
      if (currentArmAttempt === attempt) currentArmAttempt = null;
    }
  }

  window.addEventListener('message', async event => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data?.type === 'TCGPRINT_EXPORT_SETTLED' && outstandingExport && event.data.token === outstandingExport.token) {
      clearOutstandingExport();
      return;
    }
    if (!active || event.data?.type !== 'TCGPRINT_PDF_BRIDGE' || event.data.token !== active.token || event.data.orderId !== active.orderId) return;
    const request = active;
    if (request.submitted) return;
    request.submitted = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'TCGPRINT_PDF', orderId: request.orderId, token: request.token, pdfBase64: event.data.pdfBase64 });
      if (active?.token === request.token) finish(response);
    } catch (error) { if (active?.token === request.token) finish({ ok: false, error: error.message }); }
  });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === 'TCGPRINT_STATUS' && sender.id === chrome.runtime.id && active?.token === message.token) finish(message);
  });

  function unmount() {
    clearResetTimer();
    const existing = document.getElementById('tcgprint-controls');
    if (existing) existing.remove();
    if (mountedWrap && mountedWrap !== existing) mountedWrap.remove();
    mountedWrap = null;
    mountedPopover = null;
    mountedOrderId = null;
  }

  function reconcile() {
    const pathId = pathOrderId();
    // If we left an arming or active order, cancel it immediately so it cannot
    // paint stale errors or leave the next order's button dead.
    if (currentArmAttempt && pathId !== currentArmAttempt.orderId) {
      currentArmAttempt = null;
    }
    if (active && pathId !== active.orderId) {
      cancelActiveForNavigation();
    }
    // Fast exit on non-order pages (such as large /orders batch tables) with zero DOM scans.
    if (!pathId) {
      if (mountedWrap || document.getElementById('tcgprint-controls')) unmount();
      return;
    }

    const controls = document.querySelectorAll(PACKING);
    const existing = document.getElementById('tcgprint-controls');
    if (controls.length !== 1) {
      if (existing || mountedWrap) unmount();
      return;
    }

    const liveOrder = safeOrderId();
    if (!liveOrder) {
      // Mid-SPA transition where URL and heading briefly disagree: clear stale state.
      if (currentArmAttempt && currentArmAttempt.orderId !== pathId) currentArmAttempt = null;
      if (active && active.orderId !== pathId) cancelActiveForNavigation();
      if (mountedOrderId && mountedOrderId !== pathId) {
        clearResetTimer();
        clearStatus();
        const button = document.getElementById('tcgprint-button');
        if (button && !active) resetButton(button);
        mountedOrderId = null;
      }
      return;
    }

    if (currentArmAttempt && currentArmAttempt.orderId !== liveOrder) {
      currentArmAttempt = null;
    }
    if (active && active.orderId !== liveOrder) {
      cancelActiveForNavigation();
    }

    const nativePopover = controls[0].closest('.tcg-popover');
    if (!nativePopover?.parentElement?.classList.contains('customer-details__actions')) {
      if (existing || mountedWrap) unmount();
      return;
    }

    if (existing && existing.parentElement === nativePopover && existing.isConnected) {
      mountedWrap = existing;
      mountedPopover = nativePopover;
      if (mountedOrderId !== liveOrder) {
        // React reused .tcg-popover across SPA navigation to a new order: wipe
        // previous order's status/button label so sellers never misread state.
        clearResetTimer();
        clearStatus();
        const button = document.getElementById('tcgprint-button');
        if (button && !active) resetButton(button);
        mountedOrderId = liveOrder;
        existing.dataset.orderId = liveOrder;
      }
      return;
    }

    // Stale or detached controls exist under a different parent: remove before remounting.
    if (existing) existing.remove();
    if (mountedWrap && mountedWrap !== existing) mountedWrap.remove();

    const wrap = document.createElement('span');
    wrap.id = 'tcgprint-controls';
    wrap.dataset.orderId = liveOrder;
    const button = document.createElement('button');
    button.id = 'tcgprint-button';
    button.type = 'button';
    resetButton(button);
    button.addEventListener('click', () => printPair(button));
    const status = document.createElement('span');
    status.id = 'tcgprint-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    wrap.append(button, status);
    // Add only our node beside the existing trigger; leave every React-owned
    // native element in its original parent to keep reconciliation intact.
    nativePopover.classList.add('tcgprint-group');
    nativePopover.append(wrap);
    mountedWrap = wrap;
    mountedPopover = nativePopover;
    mountedOrderId = liveOrder;
  }

  function scheduleReconcile(immediate = false) {
    if (immediate) {
      if (reconcileTimer) { clearTimeout(reconcileTimer); reconcileTimer = null; }
      reconcile();
      return;
    }
    if (reconcileTimer) return;
    const delay = !mountedWrap && pathOrderId() ? 0 : RECONCILE_COALESCE_MS;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      reconcile();
    }, delay);
  }

  function isOwnMutation(records) {
    if (!mountedWrap || !Array.isArray(records) || records.length === 0) return false;
    for (let i = 0; i < records.length; i++) {
      const target = records[i]?.target;
      if (!target || (target !== mountedWrap && !mountedWrap.contains(target))) return false;
    }
    return true;
  }

  new MutationObserver(records => {
    if (isOwnMutation(records)) return;
    if (!pathOrderId() && !mountedWrap && !active && !currentArmAttempt) return;
    scheduleReconcile(false);
  }).observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener('popstate', () => scheduleReconcile(true));
  window.addEventListener('hashchange', () => scheduleReconcile(true));
  reconcile();
})();
