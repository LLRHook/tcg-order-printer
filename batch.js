'use strict';

const CAPACITY = 64;
const MAX_ORDERS = 5000;
const MAX_BYTES = 256 * 1024;
const FORMAT = 'tcg-slip-plan/v1';

function makePlan(slips, interleaved = null) {
  if (!Array.isArray(slips) || !slips.length || slips.length > MAX_ORDERS) {
    throw new RangeError('Use between 1 and 5,000 orders in a plan.');
  }
  if (interleaved !== null && typeof interleaved !== 'boolean') {
    throw new TypeError('The plan needs a valid page-order indicator.');
  }
  let inputPages = 0;
  for (const count of slips) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 999999) {
      throw new RangeError('Enter a positive whole number up to 999,999 for each order.');
    }
    inputPages += count;
  }
  return {format: FORMAT, slips, interleaved, inputPages, outputPages: inputPages + slips.length};
}

function fromText(text) {
  if (text.length > MAX_BYTES) throw new RangeError('The counts list is too long.');
  const list = text.trim();
  if (!list) throw new TypeError('Enter the slip page count for each order.');
  const values = list.split(/[,\s]+/);
  if (/^,|,$|,\s*,/.test(list) || !values.every(v => /^[1-9]\d{0,5}$/.test(v))) {
    throw new TypeError('Check for missing counts. Use whole numbers separated by spaces or commas.');
  }
  return makePlan(values.map(Number));
}

function fromFile(text) {
  if (text.length > MAX_BYTES) throw new RangeError('Choose a smaller plan.');
  const data = JSON.parse(text);
  if (data?.format !== FORMAT || Object.keys(data).length !== 5 ||
      !Object.hasOwn(data, 'interleaved')) {
    throw new TypeError('Unexpected plan format.');
  }
  const plan = makePlan(data.slips, data.interleaved);
  if (data.inputPages !== plan.inputPages || data.outputPages !== plan.outputPages) {
    throw new TypeError('Page counts do not add up.');
  }
  return plan;
}

// Taking the longest prefix that fits minimizes the number of groups when
// both order sequence and whole orders are preserved. Never return a partial
// schedule if even one order cannot fit into the bundled printer.
function groupOrders(plan) {
  const groups = [];
  let group;
  for (const [i, count] of plan.slips.entries()) {
    if (count > CAPACITY) return {groups: [], blocked: i + 1};
    if (!group || group.pages + count > CAPACITY) {
      group = {first: i, pages: 0, labels: 0};
      groups.push(group);
    }
    group.pages += count;
    group.labels++;
  }
  return {groups, blocked: null};
}

function positions(plan, group) {
  const rows = [];
  let sheet = 1;
  for (let i = group.first; i < group.first + group.labels; i++) {
    const count = plan.slips[i];
    rows.push({order: i + 1, start: sheet, end: sheet + count - 1, label: sheet + count});
    sheet += count + 1;
  }
  return rows;
}

function startPlanner() {
  const get = id => document.getElementById(id);
  const counts = get('counts');
  const sample = get('sample');
  const file = get('file');
  let plan, groups, selected, revision = 0;

  function status(message, warning = false) {
    get('status').className = warning ? 'warning' : '';
    get('status').textContent = message;
  }

  function showGroup(i) {
    const group = groups[i];
    if (!group) return;
    selected = i;
    get('groupTitle').textContent = 'Export ' + (i + 1) + ' of ' + groups.length;
    get('prev').disabled = i === 0;
    get('next').disabled = i === groups.length - 1;
    get('capacity').textContent = group.pages + ' of 64 input pages · ' +
      group.labels + (group.labels === 1 ? ' label' : ' labels') + ' · ' +
      (group.pages + group.labels) + ' sheets';
    get('fill').style.width = (100 * group.pages / CAPACITY) + '%';
    const body = get('positions');
    body.replaceChildren();
    for (const row of positions(plan, group)) {
      const tr = body.insertRow();
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = '#' + row.order;
      tr.append(name);
      tr.insertCell().textContent = row.start === row.end ? row.start : row.start + '–' + row.end;
      tr.insertCell().textContent = row.label;
    }
    if (groups.length > 1) {
      status('Export ' + (i + 1) + ' of ' + groups.length + ' · Keep orders together.');
    }
  }

  function clear(message, warning) {
    plan = null;
    groups = [];
    get('positions').replaceChildren();
    get('report').hidden = true;
    get('save').disabled = true;
    status(message, warning);
  }

  function render(data) {
    plan = data;
    const result = groupOrders(data);
    groups = result.groups;
    get('save').disabled = false;
    get('report').hidden = false;
    get('slips').textContent = data.inputPages;
    get('labels').textContent = data.slips.length;
    get('sheets').textContent = data.outputPages;
    get('exports').textContent = groups.length || '—';
    get('batch').hidden = !groups.length;
    get('note').textContent = data.interleaved === true
      ? 'The source pages interleave. Re-export whole orders by first appearance. A consecutive page range can separate related slips.'
      : data.interleaved === false
        ? 'The helper found each order’s pages together. This estimate uses first-appearance order.'
        : 'Manual counts cannot verify page order. Check the export before printing.';
    if (result.blocked !== null) {
      get('positions').replaceChildren();
      status('Order #' + result.blocked + ' alone exceeds 64 pages. Stop and review that order. No grouping can fit it without splitting.', true);
    } else {
      status('All orders fit in one export.');
      showGroup(0);
    }
  }

  function enter() {
    revision++;
    try {
      render(fromText(counts.value));
    } catch (error) {
      clear(error.message, true);
    }
  }

  counts.addEventListener('input', () => {
    sample.value = '';
    enter();
  });
  sample.addEventListener('change', () => {
    if (!sample.value) return;
    counts.value = sample.value;
    enter();
  });
  get('prev').addEventListener('click', () => showGroup(selected - 1));
  get('next').addEventListener('click', () => showGroup(selected + 1));
  get('print').addEventListener('click', () => window.print());
  get('open').addEventListener('click', () => {
    file.value = '';
    file.click();
  });
  file.addEventListener('change', async () => {
    const picked = file.files[0];
    if (!picked) return;
    const current = ++revision;
    counts.value = '';
    sample.value = '';
    clear('Checking the counts file…', false);
    try {
      if (picked.size > MAX_BYTES) throw new RangeError();
      const bytes = await picked.arrayBuffer();
      if (current !== revision) return;
      const parsed = fromFile(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
      counts.value = parsed.slips.join(' ');
      render(parsed);
    } catch {
      if (current === revision) {
        clear('Choose a valid plan JSON file up to 256 KiB with 1–5,000 orders. No PDF is needed.', true);
      }
    }
  });

  get('save').addEventListener('click', () => {
    if (!plan) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(plan) + '\n'], {type: 'application/json'}));
    link.download = 'slip-counts.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  });
  enter();
}

if (typeof document !== 'undefined') startPlanner();
