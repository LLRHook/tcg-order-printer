(() => {
  // Runs only on sellerportal.tcgplayer.com. It observes the native export's
  // ordinary Blob/fetch/XHR response, never recreates the packing slip.
  if (window.__tcgPrintBridgeInstalled) return;
  window.__tcgPrintBridgeInstalled = true;
  const MAX = 16 * 1024 * 1024;
  const ORDER = /^[A-Z0-9]{8}-[A-Z0-9]{6}-[A-Z0-9]{5}$/;
  const FILE = /^TCGplayer_PackingSlips_[A-Za-z0-9_ -]+(?:\s*\(\d+\))?\.pdf$/i;
  const DISARM_SUPPRESS_MS = 10000;
  let active = null;
  let disarmTimer = null;
  const blobs = new Map();
  const ignoredBlobs = new WeakSet();
  const live = () => Boolean(active && Date.now() < active.expires);
  const capturing = () => Boolean(live() && !active.sent);

  function clearDisarmTimer() {
    if (disarmTimer) { clearTimeout(disarmTimer); disarmTimer = null; }
  }

  function resetActive(clearBlobs = true) {
    clearDisarmTimer();
    active = null;
    if (clearBlobs) blobs.clear();
  }

  function notifyExportSettled(token) {
    if (!token) return;
    // Defer one macrotask so any synchronous blob URL creation from the abandoned
    // response finishes before content.js allows a subsequent order to arm.
    setTimeout(() => {
      window.postMessage({ type: 'TCGPRINT_EXPORT_SETTLED', token }, location.origin);
    }, 0);
  }

  function encodeBytesToBase64(bytes) {
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
    // Chunk size divisible by 3 so intermediate chunks produce no '=' padding,
    // avoiding both 32K argument spreads and giant intermediate binary strings.
    const CHUNK = 12288;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))));
    }
    return parts.join('');
  }

  async function isPdfHeader(blob) {
    const header = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
    return header.length >= 5 &&
      header[0] === 0x25 && // %
      header[1] === 0x50 && // P
      header[2] === 0x44 && // D
      header[3] === 0x46 && // F
      header[4] === 0x2d;   // -
  }

  async function transfer(blob, filename = 'TCGplayer_PackingSlips_native.pdf', expectedRequest = active, fromArrayBuffer = false) {
    const request = expectedRequest;
    if (!request || active !== request || !capturing() || request.claiming || !(blob instanceof Blob) || ignoredBlobs.has(blob) || blob.size > MAX || blob.size < 5) return;
    // Sniff only the first 5 bytes before acquiring the claim lock so a large
    // non-PDF octet-stream never reads megabytes or drops a concurrent real PDF.
    let validHeader = false;
    try { validHeader = await isPdfHeader(blob); } catch { return; }
    if (!validHeader || active !== request || !capturing() || request.claiming || ignoredBlobs.has(blob)) return;

    request.claiming = true;
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (active !== request || !capturing() || ignoredBlobs.has(blob)) return;
      const pdfBase64 = encodeBytesToBase64(bytes);
      request.sent = true;
      request.capturedBlob = blob;
      request.capturedSize = blob.size;
      request.fromArrayBuffer = fromArrayBuffer;
      window.postMessage({ type: 'TCGPRINT_PDF_BRIDGE', token: request.token, orderId: request.orderId, filename, pdfBase64 }, location.origin);
    } finally {
      request.claiming = false;
    }
  }

  function candidate(blob) {
    return blob instanceof Blob && !ignoredBlobs.has(blob) && blob.size <= MAX && blob.size >= 5 && (!blob.type || /pdf|octet-stream/i.test(blob.type));
  }

  function isCapturedBlob(blob, request) {
    if (!request || !blob) return false;
    if (blob === request.capturedBlob) return true;
    return Boolean(request.fromArrayBuffer && !request.disarmed && blob.size === request.capturedSize);
  }

  function exportAnchor(anchor) {
    if (!(anchor instanceof HTMLAnchorElement)) return false;
    const downloadName = anchor.download || '';
    const blob = blobs.get(anchor.href);
    // If the site clicks an anchor for a tracked blob with a non-packing-slip
    // filename (such as invoice.pdf or orders.csv), mark it ignored immediately
    // so any pending URL.createObjectURL sniff aborts and leaves the real slip intact.
    if (blob && downloadName && !FILE.test(downloadName)) {
      ignoredBlobs.add(blob);
      blobs.delete(anchor.href);
      return false;
    }
    if (!live() || !FILE.test(downloadName)) return false;
    if (!candidate(blob)) return false;
    if (active.sent) {
      if (active.trailingSuppressed && active.suppressedHref !== anchor.href) return false;
      active.trailingSuppressed = true;
      active.suppressedHref = anchor.href;
      active.capturedBlob = null;
      return true;
    }
    active.suppressedHref = anchor.href;
    active.trailingSuppressed = true;
    transfer(blob, downloadName, active).catch(() => {});
    return true;
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (msg?.type === 'TCGPRINT_ARM_BRIDGE' && /^[a-f0-9-]{36}$/i.test(msg.token) && ORDER.test(msg.orderId)) {
      resetActive(true);
      active = {
        token: msg.token,
        orderId: msg.orderId,
        expires: Date.now() + 90000,
        sent: false,
        claiming: false,
        disarmed: false,
        capturedBlob: null,
        capturedSize: 0,
        fromArrayBuffer: false,
        trailingSuppressed: false,
        suppressedHref: null,
      };
      window.postMessage({ type: 'TCGPRINT_BRIDGE_READY', token: msg.token }, location.origin);
    } else if (msg?.type === 'TCGPRINT_DISARM' && active?.token === msg.token) {
      // Let the site's trailing FileSaver click be suppressed after a successful
      // handoff; no new bytes are captured once sent is true, and stale blobs are
      // purged when the suppression window ends.
      if (active.sent) {
        const token = msg.token;
        active.disarmed = true;
        active.expires = Date.now() + DISARM_SUPPRESS_MS;
        clearDisarmTimer();
        disarmTimer = setTimeout(() => {
          if (active?.token === token) resetActive(true);
        }, DISARM_SUPPRESS_MS);
      } else {
        resetActive(true);
      }
    }
  });

  const originalCreate = URL.createObjectURL;
  URL.createObjectURL = function (blob) {
    const url = originalCreate.call(this, blob);
    if (blob instanceof Blob && ignoredBlobs.has(blob)) return url;
    if (capturing() && candidate(blob)) {
      blobs.set(url, blob);
      if (blobs.size > 8) blobs.delete(blobs.keys().next().value);
      transfer(blob, undefined, active).catch(() => {});
    } else if (live() && active.sent && !active.trailingSuppressed && candidate(blob) && isCapturedBlob(blob, active)) {
      // Site created its blob URL after XHR/fetch capture already sent the PDF:
      // allow suppressing this one matching trailing export without swallowing
      // unrelated manual exports within the 10s disarm window.
      blobs.set(url, blob);
      if (blobs.size > 8) blobs.delete(blobs.keys().next().value);
    }
    return url;
  };

  if (typeof URL.revokeObjectURL === 'function') {
    const originalRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = function (url) {
      const result = originalRevoke.call(this, url);
      if (blobs.has(url) && (!live() || active?.sent)) {
        blobs.delete(url);
      }
      return result;
    };
  }

  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (...args) {
    if (exportAnchor(this)) return;
    return originalClick.apply(this, args);
  };
  const originalDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (event?.type === 'click' && exportAnchor(this)) return true;
    return originalDispatch.call(this, event);
  };
  document.addEventListener('click', event => {
    const anchor = event.target?.closest?.('a');
    if (exportAnchor(anchor)) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const request = capturing() ? active : null;
    const response = await originalFetch.apply(this, args);
    if (!request || active !== request || !capturing()) return response;
    if (/pdf|octet-stream/i.test(response.headers.get('content-type') || '')) {
      response.clone().blob().then(blob => {
        if (active !== request || !capturing()) return;
        return transfer(blob, undefined, request);
      }).catch(() => {});
    }
    return response;
  };

  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    const request = capturing() ? active : null;
    if (request) this.addEventListener('load', () => {
      if (active !== request || !capturing()) {
        // Late response from a superseded/abandoned export: never credit it to a
        // newly armed order, and mark its Blob ignored so a subsequent
        // URL.createObjectURL(xhr.response) cannot mispair it either.
        if (this.response instanceof Blob) {
          const wasCandidate = candidate(this.response);
          ignoredBlobs.add(this.response);
          if (wasCandidate) notifyExportSettled(request.token);
        } else if (this.response instanceof ArrayBuffer && this.response.byteLength >= 5 && this.response.byteLength <= MAX) {
          notifyExportSettled(request.token);
        }
        return;
      }
      if (candidate(this.response)) transfer(this.response, undefined, request).catch(() => {});
      else if (this.response instanceof ArrayBuffer && this.response.byteLength <= MAX) transfer(new Blob([this.response]), undefined, request, true).catch(() => {});
    }, { once: true });
    return originalSend.apply(this, args);
  };
})();
