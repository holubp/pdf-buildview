/** Integration checks execute the real viewer with small DOM and PDF.js fakes.
 * They do not replace real Firefox/Chrome/device verification. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readyAPI = fs.readFileSync(new URL('../viewer.mjs', import.meta.url), 'utf8').includes('export function createViewer');
let createViewer;
if (readyAPI) ({ createViewer } = await import('../viewer.mjs'));
const bytes = (body = 'good') => new TextEncoder().encode(`%PDF-1.7\n${body}\n%%EOF\n`);
const file = (body = 'good') => ({ name: 'test.pdf', type: 'application/pdf', arrayBuffer: async () => bytes(body).buffer });
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };

class Element {
  constructor(id = '', tagName = 'DIV') {
    Object.assign(this, { id, tagName, style: {}, textContent: '', value: '', checked: false,
      disabled: false, listeners: {}, scrollLeft: 0, scrollTop: 0, clientLeft: 2, clientTop: 2,
      width: 0, height: 0, options: [], children: [] });
    this.context = { setTransform() {}, clearRect() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      drawImage: canvas => { this.drawn = canvas; } };
  }
  get value() { return this._value; }
  set value(value) {
    value = String(value);
    this._value = this.tagName === 'SELECT' && this.options && !this.options.some(option => option.value === value) ? '' : value;
  }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name, fn) { this.listeners[name] = this.listeners[name]?.filter(x => x !== fn); }
  async emit(name, event = {}) { await Promise.all((this.listeners[name] || []).map(fn => fn({ target: this, preventDefault() {}, ...event }))); }
  click() { this.clicked = true; }
  getContext() { return this.context; }
  getBoundingClientRect() { return { left: 10, top: 20, width: parseFloat(this.style.width || 300) + 4, height: parseFloat(this.style.height || 300) + 4 }; }
  appendChild(child) { this.children.push(child); if (child.tagName === 'OPTION') this.options.push(child); return child; }
}

function setup({ server = false, picker, metadata, clipboardError = false, dpr = 2 } = {}) {
  assert.ok(readyAPI, 'browser integration is missing');
  const names = ['fileInput', 'openFile', 'prevPage', 'nextPage', 'zoomSelect', 'unitSelect', 'autoCopy', 'autoRefresh',
    'retainViewport', 'helpBtn', 'helpOverlay', 'canvasContainer', 'canvasWrapper', 'pdfCanvas', 'overlayCanvas',
    'pageIndicator', 'coordinates', 'tooltip', 'reloadStatus', 'copyStatus'];
  const nodes = Object.fromEntries(names.map(id => [id, new Element(id)]));
  nodes.zoomSelect.tagName = 'SELECT';
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const zoomMarkup = html.match(/<select id="zoomSelect"[^>]*>([\s\S]*?)<\/select>/)[1];
  nodes.zoomSelect.options = [...zoomMarkup.matchAll(/<option value="([^"]+)"/g)].map(match => ({ value: match[1] }));
  nodes.zoomSelect.value = '1.5'; nodes.unitSelect.value = 'cm';
  nodes.autoCopy.checked = true; nodes.retainViewport.checked = true;
  const doc = new Element();
  doc.getElementById = id => nodes[id];
  doc.createElement = name => new Element('', name.toUpperCase());
  const timers = new Map(); let timerId = 0;
  const win = new Element();
  Object.assign(win, { devicePixelRatio: dpr, scrollX: 31, scrollY: 419,
    scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
    scrollBy(x, y) { this.scrollX += x; this.scrollY += y; },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); },
    setInterval(fn, delay) { assert.equal(delay, 1000); timers.set(++timerId, fn); return timerId; }, clearInterval(id) { timers.delete(id); },
    showOpenFilePicker: picker,
  });
  const copied = [], documents = [], renders = [];
  const nav = { clipboard: { async writeText(text) { if (clipboardError) throw Error('permission denied'); copied.push(text); } } };
  const pdfjsLib = { GlobalWorkerOptions: {}, getDocument({ data }) {
    const body = new TextDecoder().decode(data);
    const pdf = { body, destroyed: false, numPages: body.includes('short') ? 1 : 4,
      async getPage(page) {
        if (this.destroyed) throw Error('retired document used');
        return { getViewport: ({ scale }) => ({ width: 300 * scale, height: 400 * scale }),
          render({ canvasContext, viewport, transform }) {
            renders.push({ page, viewport, transform, body });
            return { promise: body.includes('bad-render') ? Promise.reject(Error('render failed')) : Promise.resolve() };
          } };
      } };
    documents.push(pdf);
    return { promise: body.includes('bad-load') ? Promise.reject(Error('invalid PDF')) : Promise.resolve(pdf),
      async destroy() { pdf.destroyed = true; } };
  } };
  let body = 'server-good', version = 'v1';
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    if (url === '/api/source') return { ok: server, json: async () => metadata ? metadata() : ({ available: server, ready: true, version }) };
    return { ok: true, headers: { get: () => version }, arrayBuffer: async () => bytes(body).buffer };
  };
  const app = createViewer({ pdfjsLib, doc, win, nav, fetcher });
  return { app, nodes, doc, win, copied, documents, renders, timers, requests,
    setServer(next, v) { body = next; version = v; },
    async choose(body = 'local-good') { nodes.fileInput.files = [file(body)]; await nodes.fileInput.emit('change'); },
    async key(key, properties = {}) { await doc.emit('keydown', { key, target: { tagName: 'BODY' }, ...properties }); } };
}

test('click uses its own position; Shift bypasses auto-copy and removes parentheses', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  h.nodes.autoCopy.checked = false;
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 }); // 72/144 points at 1.5x, plus content origin.
  assert.equal(h.copied.length, 0);
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238, shiftKey: true });
  assert.deepEqual(h.copied, ['2.54cm,5.08cm']);
  h.nodes.autoCopy.checked = true;
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 });
  assert.equal(h.copied.at(-1), '(2.54cm,5.08cm)');
  h.app.dispose();
});

test('units change existing crosshair immediately without rerender; selection persists', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  await h.nodes.pdfCanvas.emit('mousemove', { clientX: 120, clientY: 238 });
  const renders = h.renders.length;
  h.nodes.unitSelect.value = 'in'; await h.nodes.unitSelect.emit('change');
  assert.match(h.nodes.coordinates.textContent, /\(1.00in,2.00in\)/);
  assert.equal(h.renders.length, renders);
  await h.choose('other'); assert.equal(h.nodes.unitSelect.value, 'in');
  h.app.dispose();
});

test('clipboard failure never reports success and does not clear reload warning', async () => {
  const h = setup({ clipboardError: true }); await h.app.ready; await h.choose(); await h.key('r');
  const warning = h.nodes.reloadStatus.textContent;
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 });
  assert.match(h.nodes.copyStatus.textContent, /failed/i);
  assert.doesNotMatch(h.nodes.tooltip.textContent, /Copied/);
  assert.equal(h.nodes.reloadStatus.textContent, warning);
  h.app.dispose();
});

test('server R preserves page, zoom and both scrolling offsets even when retain is unchecked', async () => {
  const h = setup({ server: true }); await h.app.ready;
  await h.key('n'); await h.key('n');
  h.nodes.zoomSelect.value = '3.0'; await h.nodes.zoomSelect.emit('change');
  Object.assign(h.win, { scrollX: 98, scrollY: 717 });
  Object.assign(h.nodes.canvasContainer, { scrollLeft: 31, scrollTop: 281 });
  h.nodes.retainViewport.checked = false;
  h.setServer('changed', 'v2'); await h.key('r');
  assert.match(h.nodes.pageIndicator.textContent, /3.*4/);
  assert.equal(h.nodes.zoomSelect.value, '3.0');
  assert.deepEqual([h.win.scrollX, h.win.scrollY, h.nodes.canvasContainer.scrollLeft, h.nodes.canvasContainer.scrollTop], [98, 717, 31, 281]);
  assert.ok(h.requests.filter(x => x.url === '/api/pdf').every(x => x.options.cache === 'no-store'));
  assert.deepEqual(h.renders.at(-1).transform, [2, 0, 0, 2, 0, 0]);
  h.app.dispose();
});

for (const bad of ['bad-load', 'bad-render']) {
  test(`server ${bad}: keep old canvas/document; unvisited page still works; recover`, async () => {
    const h = setup({ server: true }); await h.app.ready;
    const original = h.nodes.pdfCanvas.drawn;
    h.setServer(bad, 'v2'); await h.key('r');
    assert.equal(h.nodes.pdfCanvas.drawn, original);
    assert.equal(h.documents[0].destroyed, false);
    assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
    await h.key('n');
    assert.match(h.nodes.pageIndicator.textContent, /2.*4/);
    assert.equal(h.renders.at(-1).body.includes('server-good'), true);
    assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
    h.setServer('fixed', 'v3'); await h.key('r');
    assert.equal(h.nodes.reloadStatus.textContent, '');
    assert.equal(h.documents[0].destroyed, true);
    h.app.dispose();
  });
}

test('persistent picker calls getFile for every R; cancellation keeps source', async () => {
  let reads = 0, cancel = false;
  const handle = { getFile: async () => { reads++; return file(`version-${reads}`); } };
  const h = setup({ picker: async () => { if (cancel) throw Object.assign(Error('cancel'), { name: 'AbortError' }); return [handle]; } });
  await h.app.ready; await h.nodes.openFile.emit('click'); await h.key('r');
  assert.equal(reads, 2);
  const source = h.app.controller.source;
  cancel = true; await h.nodes.openFile.emit('click');
  assert.equal(h.app.controller.source, source);
  assert.equal(h.nodes.reloadStatus.textContent, '');
  h.app.dispose();
});

test('unsupported picker uses ordinary chooser and R explains workaround below page', async () => {
  const h = setup(); await h.app.ready;
  await h.nodes.openFile.emit('click'); assert.equal(h.nodes.fileInput.clicked, true);
  await h.choose(); await h.key('r');
  assert.match(h.nodes.reloadStatus.textContent, /Choose or drop/);
  assert.match(h.nodes.reloadStatus.textContent, /sh run.sh/);
  assert.equal(h.nodes.autoRefresh.disabled, true);
  h.app.dispose();
});

test('late bootstrap metadata cannot override user-selected file', async () => {
  const gate = deferred();
  const h = setup({ server: true, metadata: () => gate.promise });
  await h.choose('user-selection');
  gate.resolve({ available: true, ready: true, version: 'server' });
  await h.app.ready;
  assert.equal(h.app.controller.source.kind, 'snapshot');
  assert.match(h.documents.at(-1).body, /user-selection/);
  h.app.dispose();
});

test('automatic refresh checkbox is initially off and corrupt output keeps warning across ticks', async () => {
  const h = setup({ server: true }); await h.app.ready;
  assert.equal(h.nodes.autoRefresh.disabled, false);
  assert.equal(h.nodes.autoRefresh.checked, false);
  h.nodes.autoRefresh.checked = true; await h.nodes.autoRefresh.emit('change');
  h.setServer('bad-render', 'v2');
  await h.app.poll.tick(); await h.app.poll.tick();
  assert.equal(h.app.controller.version, 'v1');
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  h.setServer('fixed', 'v2'); await h.app.poll.tick();
  assert.equal(h.app.controller.version, 'v2');
  assert.equal(h.nodes.reloadStatus.textContent, '');
  await h.choose();
  assert.equal(h.nodes.autoRefresh.disabled, true);
  assert.equal(h.nodes.autoRefresh.checked, false);
  h.app.dispose();
});

test('initial invalid PDF keeps chooser and R recovery available', async () => {
  const h = setup({ server: true }); h.setServer('bad-load', 'v1'); await h.app.ready;
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  assert.equal(h.nodes.autoRefresh.disabled, false);
  h.setServer('fixed', 'v2'); await h.key('r');
  assert.equal(h.nodes.reloadStatus.textContent, '');
  h.app.dispose();
});

test('zoom selected before first PDF is respected when opening it', async () => {
  const h = setup(); await h.app.ready;
  h.nodes.zoomSelect.value = '6.0'; await h.nodes.zoomSelect.emit('change');
  await h.choose();
  assert.equal(h.nodes.zoomSelect.value, '6.0');
  assert.equal(h.renders.at(-1).viewport.width, 1800);
  h.app.dispose();
});

test('rapid navigation increments pages rather than reusing stale page numbers', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  await Promise.all([h.key('n'), h.key('n'), h.key('n')]);
  assert.match(h.nodes.pageIndicator.textContent, /4.*4/);
  h.app.dispose();
});

test('drop retains a persistent file handle when supplied by the browser', async () => {
  const h = setup(); await h.app.ready;
  let reads = 0;
  await h.nodes.pdfCanvas.emit('drop', { dataTransfer: { files: [file()], items: [{ kind: 'file',
    getAsFileSystemHandle: async () => ({ kind: 'file', getFile: async () => { reads++; return file(); } }) }] } });
  await h.key('r'); assert.equal(reads, 2);
  assert.equal(h.app.controller.source.kind, 'handle');
  h.app.dispose();
});

test('Ctrl+R and editable field shortcuts leave file source untouched', async () => {
  const h = setup({ server: true }); await h.app.ready;
  const count = h.requests.length;
  await h.key('r', { ctrlKey: true });
  await h.key('r', { target: { tagName: 'INPUT' } });
  assert.equal(h.requests.length, count);
  h.app.dispose();
});

test('initial quiet-period response retries the first open without enabling auto-refresh', async () => {
  const h = setup({ server: true });
  // The real server returns 503 while its first quiet period is running.
  // Replace the source reader at the network boundary for this test.
  let reads = 0;
  const original = h.app.controller.select.bind(h.app.controller);
  h.app.controller.select = (source, options) => {
    const read = source.read;
    source.read = async signal => {
      reads++;
      if (reads === 1) throw Object.assign(Error('still being written'), { busy: true });
      return read(signal);
    };
    return original(source, options);
  };
  // Flush startup until its retry timer has been registered.
  for (let n = 0; n < 12; n++) await Promise.resolve();
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  // Timer 1 is the poll interval; the subsequent timeout finishes initial open.
  const retry = [...h.timers.entries()].find(([id]) => id !== 1);
  assert.ok(retry, 'initial read should schedule a paced retry');
  retry[1]();
  await h.app.ready;
  assert.equal(reads, 2);
  assert.equal(h.nodes.reloadStatus.textContent, '');
  assert.equal(h.nodes.autoRefresh.checked, false);
  h.app.dispose();
});

test('failed zoom staging keeps active zoom and restores its dropdown value', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  h.app.controller.active.doc.getPage = async () => ({
    getViewport: ({ scale }) => ({ width: 300 * scale, height: 400 * scale }),
    render: () => ({ promise: Promise.reject(Error('page rendering failed')) }),
  });
  const old = h.nodes.pdfCanvas.drawn;
  h.nodes.zoomSelect.value = '6.0'; await h.nodes.zoomSelect.emit('change');
  assert.equal(h.nodes.pdfCanvas.drawn, old);
  assert.equal(h.nodes.zoomSelect.value, '1.5');
  h.app.dispose();
});


test('physical readout and staging transform remain aligned at DPR 1, 2 and 3', async () => {
  for (const dpr of [1, 2, 3]) {
    const h = setup({ dpr }); await h.app.ready; await h.choose();
    await h.nodes.pdfCanvas.emit('mousemove', { clientX: 120, clientY: 238 });
    assert.match(h.nodes.coordinates.textContent, /\(2.54cm,5.08cm\)/);
    assert.deepEqual(h.renders.at(-1).transform, [dpr, 0, 0, dpr, 0, 0]);
    assert.equal(h.nodes.pdfCanvas.width, 450 * dpr);
    assert.equal(h.nodes.overlayCanvas.width, h.nodes.pdfCanvas.width);
    h.app.dispose();
  }
});


test('integer zooms retain their exact HTML option spelling after rendering', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  for (const value of ['1.0', '2.0', '3.0', '6.0', '12.0']) {
    h.nodes.zoomSelect.value = value;
    await h.nodes.zoomSelect.emit('change');
    assert.equal(h.nodes.zoomSelect.value, value);
  }
  h.app.dispose();
});
