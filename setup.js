import { rehearse, scenarios } from './rehearsal.js';

const $ = id => document.getElementById(id);

function preview() {
  const result = rehearse($('scenario').value);
  $('order-id').textContent = result.order;
  $('slip-id').textContent = result.slip;
  $('outcome').dataset.kind = result.kind;
  $('decision').textContent = result.title;
  $('reason').textContent = result.detail;
}

for (const { id, label } of scenarios) $('scenario').add(new Option(label, id));
$('scenario').addEventListener('change', preview);
preview();

function showSetup(online) {
  $('offline').setAttribute('aria-pressed', String(!online));
  $('connect').setAttribute('aria-pressed', String(online));
  $('rehearsal').hidden = online;
  $('installation').hidden = !online;
  if (online) {
    $('extension-id').textContent = chrome.runtime.id;
    $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  }
}
$('offline').addEventListener('click', () => showSetup(false));
$('connect').addEventListener('click', () => showSetup(true));

function render(kind, title, detail) {
  $('status-dot').className = 'dot ' + kind;
  $('status-title').textContent = title;
  $('status-detail').textContent = detail;
}
async function check() {
  if ($('installation').hidden || $('check').disabled) return;
  $('check').disabled = true;
  render('', 'Checking the print helper…', '');
  try {
    const r = await chrome.runtime.sendMessage({ type: 'TCGPRINT_PING' });
    if (r?.ok) render('ok', 'Helper connected', r.printer ? `Configured printer: ${r.printer}. This check does not test printing.` : 'This check does not test printing.');
    else render('bad', r?.error || 'The print helper did not respond.', r?.setup ? 'Follow the steps below, then check again.' : 'Re-run ./install.sh, then check again.');
  } catch (error) { render('bad', 'The print helper did not respond.', error.message); }
  finally { $('check').disabled = false; }
}
$('check').addEventListener('click', check);
document.querySelectorAll('[data-copy]').forEach(button => button.addEventListener('click', async () => {
  if ($('installation').hidden) return;
  try {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent);
    const label = button.textContent; button.textContent = 'Copied'; setTimeout(() => { button.textContent = label; }, 1500);
  } catch {}
}));
