/** Integration checks execute the real viewer with small DOM and PDF.js fakes.
 * They do not replace real Firefox/Chrome/device verification. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readyAPI = fs.readFileSync(new URL('../viewer.mjs', import.meta.url), 'utf8').includes('export function createViewer');
let createViewer;
if (readyAPI) ({ createViewer } = await import('../viewer.mjs'));
const flush = () => new Promise(resolve => setImmediate(resolve));
const bytes = (body = 'good') => new TextEncoder().encode(`%PDF-1.7\n${body}\n%%EOF\n`);
const file = (body = 'good') => ({ name: 'test.pdf', type: 'application/pdf', arrayBuffer: async () => bytes(body).buffer });
const touch = (identifier, target, clientX, clientY = 40) => ({ identifier, target, clientX, clientY });
const sendTouch = (target, type, touches, changedTouches) => target.emit(type, {
  touches, changedTouches, targetTouches: touches.filter(contact => contact.target === target),
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
};

class Element {
  constructor(id = '', tagName = 'DIV', type = '') {
    Object.assign(this, { id, tagName, type, style: {}, textContent: '', value: '', checked: false,
      disabled: false, hidden: false, listeners: {}, scrollLeft: 0, scrollTop: 0, clientLeft: 2, clientTop: 2,
      width: 0, height: 0, options: [], children: [] });
    this.attributes = new Map();
    this.style.setProperty = (name, value) => { this.style[name] = value; };
    this.context = { canvas: this, setTransform() {}, clearRect() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      drawImage: canvas => { this.drawn = canvas; } };
  }
  get value() { return this._value; }
  set value(value) {
    value = String(value);
    this._value = this.tagName === 'SELECT' && this.options && !this.options.some(option => option.value === value) ? '' : value;
  }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  removeEventListener(name, fn) { this.listeners[name] = this.listeners[name]?.filter(x => x !== fn); }
  dispatch(name, properties = {}) {
    const event = { target: this, defaultPrevented: false, preventDefaultCalls: 0,
      preventDefault() { this.defaultPrevented = true; this.preventDefaultCalls++; },
      ...properties };
    const pending = [];
    // These page interactions bubble to the stable wrapper.
    const bubbles = /^(click|mousedown|mousemove|pointerdown|pointerup|pointermove|pointercancel|dragover|drop|touch(start|move|end|cancel))$/.test(name);
    for (let node = this; node; node = bubbles ? node.parentElement : null) {
      pending.push(...(node.listeners[name] || []).map(fn => fn(event)));
    }
    const finished = Promise.all(pending);
    return { event, finished };
  }
  async emit(name, properties) {
    const { event, finished } = this.dispatch(name, properties);
    await finished;
    return event;
  }
  click() { this.clicked = true; }
  showModal() { this.open = true; }
  close() { this.open = false; this.clearFocus(); }
  getContext() { return this.context; }
  getBoundingClientRect() { return { left: 10, top: 20, width: parseFloat(this.style.width || 300) + 4, height: parseFloat(this.style.height || 300) + 4 }; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = value; this.replaceChildren(); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  get firstChild() { return this.children[0] ?? null; }
  get childNodes() { return this.children; }
  get isConnected() {
    return this === this.ownerDocument?.body || Boolean(this.parentElement?.isConnected);
  }
  get isVisible() {
    return this.isConnected && !this.hidden && (this.tagName !== 'DIALOG' || this.open) &&
      (this.parentElement === this.ownerDocument || (this.parentElement?.isVisible ?? true));
  }
  get hidden() { return this._hidden; }
  set hidden(value) {
    this._hidden = value;
    if (value) this.clearFocus();
  }
  contains(element) {
    for (let node = element; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  clearFocus() {
    const doc = this.ownerDocument;
    if (doc && this.contains(doc.activeElement)) doc.activeElement = doc.body;
  }
  focus(options) {
    if (!this.isVisible) return;
    this.focusOptions = options;
    this.ownerDocument.activeElement = this;
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, next) {
    child.remove();
    const index = next === null ? this.children.length : this.children.indexOf(next);
    this.children.splice(index, 0, child); child.parentElement = this;
    if (child.tagName === 'OPTION') this.options.push(child);
    return child;
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  remove() {
    const parent = this.parentElement;
    if (parent) {
      this.clearFocus();
      parent.children.splice(parent.children.indexOf(this), 1);
    }
    this.parentElement = null;
  }
  replaceChildren(...children) {
    for (const child of [...(this.children || [])]) child.remove();
    this.children = [];
    this.append(...children);
  }
  setPointerCapture(id) { this.capturedPointer = id; }
  hasPointerCapture(id) { return this.capturedPointer === id; }
  releasePointerCapture(id) { if (this.capturedPointer === id) this.capturedPointer = null; }
}

function setup({ server = false, picker, metadata, sourceResponse, pdfResponse, clipboardError = false, dpr = 2,
  innerWidth = 1200, configurePDF, annotations, renderText, clipboardWrite, debug = false } = {}) {
  assert.ok(readyAPI, 'browser integration is missing');
  const names = ['fileInput', 'openFile', 'prevPage', 'nextPage', 'zoomSelect', 'unitSelect', 'autoCopy', 'autoRefresh',
    'retainViewport', 'helpBtn', 'helpOverlay', 'closeHelp', 'canvasContainer', 'canvasWrapper', 'pdfCanvas', 'overlayCanvas',
    'pageIndicator', 'coordinates', 'tooltip', 'reloadStatus', 'copyStatus', 'keyboardShortcuts'];
  const nodes = Object.fromEntries(names.map(id => [id, new Element(id)]));
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const id of ['startupStatus', 'viewerDiagnostics', 'viewerTrace', 'pageJump', 'pageNumber', 'goPage', 'pageTotal', 'pageJumpStatus', 'linkStatus', 'modeSelect', 'pageSurface', 'navigationColumn', 'navigationResize', 'thumbnailsToggle', 'thumbnailsPanel',
    'thumbnailsViewport', 'thumbnailsRows', 'thumbnailsStatus', 'bookmarksToggle',
    'bookmarksPanel', 'bookmarksList', 'bookmarksStatus', 'externalLinkDialog', 'externalLinkTitle',
    'externalLinkUrl', 'externalLinkCancel', 'externalLinkOpen']) {
    if (html.includes(`id="${id}"`)) nodes[id] = new Element(id);
  }
  for (const [id, element] of Object.entries(nodes)) {
    const [, tag, attributes] = html.match(new RegExp(`<(\\w+)([^>]* id="${id}"[^>]*)>`));
    element.tagName = tag.toUpperCase();
    element.type = attributes.match(/\btype="([^"]+)"/)?.[1] || { button: 'submit', select: 'select-one' }[tag] || '';
    if (tag === 'dialog') element.open = false;
    element.hidden = /\bhidden(?:\s|$)/.test(attributes);
    element.disabled = /\bdisabled(?:\s|$)/.test(attributes);
    for (const [, name, value] of attributes.matchAll(/\s((?:aria-[\w-]+)|role|tabindex)="([^"]+)"/g)) {
      element.setAttribute(name, value);
    }
    if (tag === 'select') {
      const markup = html.match(new RegExp(`<select[^>]* id="${id}"[^>]*>([\\s\\S]*?)<\\/select>`))[1];
      element.options = [...markup.matchAll(/<option value="([^"]+)"([^>]*)>/g)].map(match =>
        ({ value: match[1], selected: /\bselected\b/.test(match[2]) }));
      element.value = (element.options.find(option => option.selected) || element.options[0]).value;
    }
  }
  nodes.zoomSelect.value = '1.5'; nodes.unitSelect.value = 'cm';
  nodes.autoCopy.checked = true; nodes.retainViewport.checked = true;
  const doc = new Element();
  doc.body = new Element('', 'BODY');
  doc.append(doc.body);
  doc.documentElement = { scrollWidth: innerWidth, scrollHeight: 1600 };
  Object.assign(nodes.canvasContainer, { clientWidth: innerWidth, clientHeight: 900,
    scrollWidth: innerWidth, scrollHeight: 900 });
  doc.activeElement = doc.body;
  const owned = element => Object.assign(element, { ownerDocument: doc });
  [doc.body, ...Object.values(nodes)].forEach(owned);
  doc.body.append(...Object.values(nodes));
  nodes.canvasWrapper.append(nodes.pdfCanvas, nodes.overlayCanvas, nodes.tooltip);
  nodes.helpOverlay.append(nodes.keyboardShortcuts, nodes.closeHelp);
  nodes.pageJump?.append(nodes.goPage, nodes.pageNumber, nodes.pageTotal);
  if (nodes.pageSurface) nodes.canvasWrapper.append(nodes.pageSurface);
  nodes.navigationColumn.append(nodes.thumbnailsPanel, nodes.bookmarksPanel);
  nodes.thumbnailsPanel.append(nodes.thumbnailsStatus, nodes.thumbnailsViewport);
  nodes.thumbnailsViewport.append(nodes.thumbnailsRows);
  nodes.bookmarksPanel.append(nodes.bookmarksStatus, nodes.bookmarksList);
  nodes.externalLinkDialog?.append(nodes.externalLinkTitle, nodes.externalLinkUrl,
    nodes.externalLinkCancel, nodes.externalLinkOpen);
  doc.getElementById = id => nodes[id];
  doc.createElement = name => owned(new Element('', name.toUpperCase()));
  if (nodes.thumbnailsViewport) nodes.thumbnailsViewport.clientHeight = 576;
  const timers = new Map(); let timerId = 0, intervalId;
  const win = new Element();
  let now = 0;
  win.performance = { now: () => now };
  win.location = { hash: debug ? '#debug' : '' };
  const opened = [];
  Object.assign(win, { innerWidth, innerHeight: 900, devicePixelRatio: dpr, scrollX: 31, scrollY: 419,
    open(...args) { opened.push(args); },
    scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
    scrollBy(x, y) { this.scrollX += x; this.scrollY += y; },
    setTimeout(fn) {
      const id = ++timerId;
      timers.set(id, () => { timers.delete(id); return fn(); });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, delay) {
      assert.equal(delay, 1000);
      intervalId = ++timerId;
      timers.set(intervalId, fn);
      return intervalId;
    },
    clearInterval(id) { timers.delete(id); },
    showOpenFilePicker: picker,
  });
  const copied = [], documents = [], renders = [], pageReads = [], outlineReads = [], textRequests = [], textCancellations = [];
  const openOptions = [];
  const nav = { clipboard: { async writeText(text) { if (clipboardError) throw Error('permission denied'); copied.push(text); await clipboardWrite?.(); } } };
  const pdfjsLib = { GlobalWorkerOptions: {},
    AnnotationType: { LINK: 2 },
    isValidExplicitDest: destination => Array.isArray(destination) &&
      ({ Fit: 2, XYZ: 5, FitR: 6, FitH: 3 }[destination[1]?.name] === destination.length),
    TextLayer: class {
      constructor({ textContentSource, container, viewport }) {
        Object.assign(this, { textContentSource, container, viewport });
      }
      async render() {
        const { textContentSource, container } = this;
        await renderText?.(textContentSource, this.viewport);
        const span = doc.createElement('span');
        span.textContent = `${textContentSource.body.trim()} page ${textContentSource.page}`;
        container.append(span);
      }
      cancel() { textCancellations.push(this.textContentSource); }
    },
    getDocument(options) {
    openOptions.push(options);
    const { data } = options;
    const body = new TextDecoder().decode(data);
    const pdf = { body, destroyed: false, numPages: body.includes('short') ? 1 : 4,
      async getOutline() { outlineReads.push(this); return null; },
      async getPage(page) {
        if (this.destroyed) throw Error('retired document used');
        pageReads.push({ page, body });
        return { getViewport: ({ scale }) => ({ width: 300 * scale, height: 400 * scale, scale, userUnit: 1, rotation: 0,
          convertToViewportPoint: (x, y) => [x * scale, (400 - y) * scale],
          convertToPdfPoint: (x, y) => [x / scale, 400 - y / scale],
          }),
          getAnnotations(options) {
            assert.deepEqual(options, { intent: 'display' });
            return Promise.resolve(annotations?.({ page, body }) ?? []);
          },
          streamTextContent() {
            textRequests.push({ page, body });
            if (body.includes('bad-text')) throw Error('text extraction failed');
            return { page, body };
          },
          render({ canvasContext, viewport, transform }) {
            renders.push({ page, viewport, transform, body });
            return { promise: body.includes('bad-render') ? Promise.reject(Error('render failed')) : Promise.resolve() };
          } };
      } };
    configurePDF?.(pdf);
    documents.push(pdf);
    return { promise: body.includes('bad-load') ? Promise.reject(Error('invalid PDF')) : Promise.resolve(pdf),
      async destroy() { pdf.destroyed = true; } };
  } };
  let body = 'server-good', version = 'v1';
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    if (url === '/api/source') return sourceResponse ?? {
      ok: server, status: server ? 200 : 404,
      json: async () => metadata ? metadata() : ({ available: server, ready: true, version }),
    };
    const response = { ok: true, headers: { get: () => version }, arrayBuffer: async () => bytes(body).buffer };
    return pdfResponse ? pdfResponse(response) : response;
  };
  const app = createViewer({ pdfjsLib, doc, win, nav, fetcher });
  return { app, workerSrc: pdfjsLib.GlobalWorkerOptions.workerSrc, openOptions, nodes, doc, win, copied, opened, documents, renders, timers, requests, pageReads, outlineReads, textRequests, textCancellations,
    async setMode(mode) {
      assert.ok(nodes.modeSelect, 'mode control is missing');
      nodes.modeSelect.value = mode;
      await nodes.modeSelect.emit('change');
    },
    setServer(next, v) { body = next; version = v; },
    async choose(body = 'local-good') { nodes.fileInput.files = [file(body)]; await nodes.fileInput.emit('change'); },
    pdfRequests() { return requests.filter(request => request.url === '/api/pdf'); },
    tick(elapsed = 1000) { now += elapsed; return timers.get(intervalId)?.(); },
    retry() {
      const retry = [...timers.entries()].find(([id]) => id !== intervalId);
      assert.ok(retry, 'initial read should schedule a paced retry');
      return retry[1]();
    },
    key(key, properties = {}) { return doc.emit('keydown', { key, target: doc.activeElement, ...properties }); } };
}

test('Read is the default and switching modes does not rerender or reset the view', async () => {
  let textViewport;
  const h = setup({ renderText: (_, viewport) => { textViewport = viewport; }, configurePDF(pdf) {
    const getPage = pdf.getPage;
    pdf.getPage = async function (page) {
      const proxy = await getPage.call(this, page);
      proxy.getViewport = ({ scale }) => ({ width: 300 * scale, height: 400 * scale, scale, userUnit: 2, rotation: 90 });
      return proxy;
    };
  } });
  await h.app.ready; await h.choose();
  assert.equal(h.nodes.modeSelect?.value, 'read');
  assert.match(h.nodes.pageSurface.textContent, /local-good/);
  assert.equal(h.nodes.coordinates.style.visibility, 'hidden');
  await h.setMode('coordinates');
  assert.equal(h.nodes.pageSurface.textContent, '');
  Object.assign(h.win, { scrollX: 80, scrollY: 710 });
  Object.assign(h.nodes.canvasContainer, { scrollLeft: 31, scrollTop: 280 });
  h.nodes.unitSelect.value = 'mm';
  h.nodes.autoCopy.checked = false;
  await h.nodes.pdfCanvas.emit('mousemove', { clientX: 120, clientY: 238 });
  assert.equal(h.nodes.tooltip.style.display, 'block');
  const rendered = h.nodes.pdfCanvas.firstChild;
  await h.setMode('read');
  await flush();
  const host = h.nodes.pageSurface;
  assert.match(host.textContent, /local-good/);
  assert.equal(textViewport, h.renders.at(-1).viewport);
  assert.equal(host.firstChild.style['--total-scale-factor'], 3);
  assert.deepEqual([host.style.left, host.style.top, host.style.width, host.style.height], ['2px', '2px', '450px', '600px']);
  assert.equal(h.nodes.pdfCanvas.firstChild, rendered);
  assert.equal(h.nodes.tooltip.style.display, 'none');
  assert.equal(h.nodes.zoomSelect.value, '1.5');
  assert.equal(h.nodes.unitSelect.value, 'mm');
  assert.equal(h.nodes.autoCopy.checked, false);
  assert.deepEqual([h.win.scrollX, h.win.scrollY, h.nodes.canvasContainer.scrollLeft, h.nodes.canvasContainer.scrollTop], [80, 710, 31, 280]);
  h.nodes.modeSelect.focus();
  assert.equal((await h.key('PageDown')).defaultPrevented, true);
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 2 / 4');
  h.app.dispose();
});

test('mode changes hide coordinate feedback without removing its layout space', async () => {
  const h = setup({ clipboardError: true }); await h.app.ready; await h.setMode('coordinates');
  await h.choose();
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 });
  const { coordinates, copyStatus } = h.nodes;
  const original = [coordinates.textContent, copyStatus.textContent];
  assert.match(original[0], /2.54cm/);
  assert.match(original[1], /Copy failed/);
  await h.setMode('read');
  assert.deepEqual([coordinates.textContent, copyStatus.textContent], original);
  assert.deepEqual([coordinates.style.visibility, copyStatus.style.visibility], ['hidden', 'hidden']);
  await h.setMode('coordinates');
  assert.deepEqual([coordinates.textContent, copyStatus.textContent], original);
  assert.deepEqual([coordinates.style.visibility, copyStatus.style.visibility], ['', '']);
  h.app.dispose();
});

test('native PDF ranges are confined to displayed text without changing independent viewer selections', async () => {
  const h = setup({ server: true }); await h.app.ready; await h.setMode('read'); await flush();
  h.setServer('bad-load', 'v2'); await h.key('r');
  const layer = h.nodes.pageSurface.firstChild, word = layer.firstChild;
  const warning = h.nodes.reloadStatus, sidebar = h.nodes.bookmarksStatus;
  const changes = [];
  const selection = {
    rangeCount: 1, isCollapsed: false,
    getRangeAt: () => selection.range,
    extend(node, offset) { changes.push(['extend', node === layer, offset]); },
    setBaseAndExtent(anchor, anchorOffset, focus, focusOffset) {
      changes.push(['setBaseAndExtent', anchor === layer, anchorOffset, focus === word, focusOffset]);
    },
  };
  h.doc.getSelection = () => selection;
  async function select(anchorNode, focusNode, startContainer, startOffset = 1, event = 'selectionchange') {
    Object.assign(selection, { anchorNode, anchorOffset: 1, focusNode, focusOffset: 2,
      range: { startContainer, startOffset, intersectsNode: () => false } });
    assert.equal((await h.doc.emit(event)).defaultPrevented, false);
  }
  await select(word, warning, word);
  await select(word, sidebar, sidebar, 2);
  await select(warning, word, word, 2, 'copy');
  await select(sidebar, warning, sidebar);
  await select(word, word, word);
  assert.deepEqual(changes, [
    ['extend', true, 1],
    ['extend', true, 0],
    ['setBaseAndExtent', true, 1, true, 2],
  ]);
  assert.deepEqual(h.copied, []);
  h.app.dispose();
});

test('Read keeps chrome ranges when the selected page is retired', async () => {
  const h = setup(); await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const layer = h.nodes.pageSurface.firstChild, word = layer.firstChild;
  const warning = h.nodes.reloadStatus;
  const inside = { startContainer: word, endContainer: word, intersectsNode: node => node === layer };
  const outside = { startContainer: warning, endContainer: warning, intersectsNode: () => false };
  let ranges = [inside, outside];
  h.doc.getSelection = () => ({
    isCollapsed: false, get rangeCount() { return ranges.length; },
    getRangeAt: index => ranges[index],
    removeRange: range => { ranges = ranges.filter(candidate => candidate !== range); },
    removeAllRanges: () => { ranges = []; },
  });
  await h.key('n');
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0] === outside);
  h.app.dispose();
});

test('leaving Read cancels delayed text and it cannot reappear', async () => {
  const waiting = deferred();
  const h = setup({ renderText: () => waiting.promise });
  await h.app.ready; await h.choose(); await h.setMode('read');
  await flush();
  assert.equal(h.textRequests.length, 1);
  await h.setMode('coordinates');
  assert.equal(h.textCancellations.length, 1);
  waiting.resolve();
  await flush();
  assert.equal(h.nodes.pageSurface.textContent, '');
  h.app.dispose();
});

test('a successful reload retains Read and shows only the replacement text', async () => {
  const h = setup({ server: true }); await h.app.ready;
  await h.setMode('read'); await flush();
  assert.match(h.nodes.pageSurface.textContent, /server-good/);
  h.setServer('updated-content', 'v2');
  await h.key('r'); await flush();
  assert.equal(h.nodes.modeSelect.value, 'read');
  assert.match(h.nodes.pageSurface.textContent, /updated-content/);
  assert.doesNotMatch(h.nodes.pageSurface.textContent, /server-good/);
  h.app.dispose();
});

test('Read leaves drag selection native even while Auto-copy is on', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  await h.setMode('read'); await flush();
  const text = h.nodes.pageSurface.firstChild.firstChild;
  assert.equal((await text.emit('mousedown')).defaultPrevented, false);
  assert.equal((await text.emit('mousemove', { clientX: 120, clientY: 238 })).defaultPrevented, false);
  assert.equal((await text.emit('click', { clientX: 120, clientY: 238, shiftKey: true })).defaultPrevented, false);
  assert.equal((await h.key('c', { ctrlKey: true, target: text })).defaultPrevented, false);
  assert.equal((await h.key('c', { metaKey: true, target: text })).defaultPrevented, false);
  assert.deepEqual(h.copied, []);
  await h.setMode('coordinates');
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 });
  await h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238, shiftKey: true });
  assert.deepEqual(h.copied, ['(2.54cm,5.08cm)', '2.54cm,5.08cm']);
  h.app.dispose();
});

test('optional text errors preserve the displayed canvas and reload warning', async () => {
  const h = setup(); await h.app.ready; await h.choose('bad-text'); await h.key('r');
  const canvas = h.nodes.pdfCanvas.firstChild, warning = h.nodes.reloadStatus.textContent;
  await h.setMode('read'); await flush();
  assert.equal(h.nodes.pdfCanvas.firstChild, canvas);
  assert.match(warning, /Choose or drop/);
  assert.equal(h.nodes.reloadStatus.textContent, warning);
  assert.equal(h.nodes.pageSurface.textContent, '');
  await h.choose('has-text'); await flush();
  assert.match(h.nodes.pageSurface.textContent, /has-text/);
  h.app.dispose();
});

test('late text from an older page cannot replace the active page text', async () => {
  const waiting = deferred();
  const h = setup({ renderText: ({ page }) => page === 1 ? waiting.promise : undefined });
  await h.app.ready; await h.choose(); await h.setMode('read');
  await flush();
  await h.key('n'); await flush();
  assert.match(h.nodes.pageSurface.textContent, /page 2/);
  waiting.resolve();
  await flush();
  assert.doesNotMatch(h.nodes.pageSurface.textContent, /page 1/);
  assert.match(h.nodes.pageSurface.textContent, /page 2/);
  h.app.dispose();
});

test('a failed reload preserves the previous working text layer and warning', async () => {
  const h = setup({ server: true }); await h.app.ready; await h.setMode('read'); await flush();
  const text = h.nodes.pageSurface.firstChild;
  h.setServer('bad-render', 'v2'); await h.key('r'); await flush();
  assert.equal(h.nodes.pageSurface.firstChild, text);
  assert.match(h.nodes.pageSurface.textContent, /server-good/);
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  h.app.dispose();
});

test('dispose retires pending text and prevents late publication', async () => {
  const waiting = deferred();
  const h = setup({ renderText: () => waiting.promise });
  await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  h.app.dispose();
  assert.equal(h.textCancellations.length, 1);
  waiting.resolve();
  await flush();
  assert.equal(h.nodes.pageSurface.textContent, '');
});

test('in-flight coordinate copy feedback cannot cover text after entering Read', async () => {
  const waiting = deferred();
  const h = setup({ clipboardWrite: () => waiting.promise });
  await h.app.ready; await h.choose();
  const click = h.nodes.pdfCanvas.emit('click', { clientX: 120, clientY: 238 });
  await h.setMode('read');
  waiting.resolve();
  await click;
  assert.equal(h.nodes.tooltip.style.display, 'none');
  assert.doesNotMatch(h.nodes.tooltip.textContent, /Copied/);
  h.app.dispose();
});

for (const mode of ['coordinates', 'read']) {
  for (const reason of ['opening the first page', 'replacing the page', 'changing mode', 'starting outside the page']) {
    test(`touch ownership in ${mode} rejects a continued gesture after ${reason}`, async () => {
      const h = setup(); await h.app.ready;
      if (reason !== 'opening the first page') await h.choose();
      await h.setMode(reason === 'changing mode' ? (mode === 'read' ? 'coordinates' : 'read') : mode);
      const canvas = h.nodes.pdfCanvas;
      const outside = reason === 'starting outside the page';
      const firstTarget = outside ? h.nodes.modeSelect : canvas;
      const first = touch(7, firstTarget, 10);
      await sendTouch(firstTarget, 'touchstart', [first], [first]);

      if (reason === 'opening the first page') await h.choose();
      if (reason === 'replacing the page') await h.key('n');
      if (reason === 'changing mode') await h.setMode(mode);
      await flush();
      const secondTarget = mode === 'read' ? h.nodes.pageSurface.firstChild.firstChild : canvas;
      const second = touch(19, secondTarget, 60);
      await sendTouch(secondTarget, 'touchstart', [first, second], [second]);
      const moved = { ...second, clientX: 110 };
      const blocked = await sendTouch(secondTarget, 'touchmove', [moved, first], [moved]);
      await sendTouch(firstTarget, 'touchend', [moved], [first]);

      // A third identifier cannot take over while the second contact is still held.
      const third = touch(31, canvas, 60);
      await sendTouch(canvas, 'touchstart', [moved, third], [third]);
      const movedThird = { ...third, clientX: 10 };
      await sendTouch(canvas, 'touchmove', [moved, movedThird], [movedThird]);
      await sendTouch(canvas, 'touchend', [moved], [movedThird]);
      await sendTouch(secondTarget, 'touchend', [], [moved]);
      assert.equal(h.app.controller.active.scale, 1.5);
      assert.equal(blocked.defaultPrevented, false);

      // Each target sees only its own targetTouches. The global list may reorder.
      const freshFirst = touch(41, canvas, 10);
      const freshSecond = touch(52, secondTarget, 60);
      await sendTouch(canvas, 'touchstart', [freshFirst], [freshFirst]);
      const start = await sendTouch(secondTarget, 'touchstart', [freshSecond, freshFirst], [freshSecond]);
      const spread = { ...freshSecond, clientX: 110 };
      const move = await sendTouch(secondTarget, 'touchmove', [freshFirst, spread], [spread]);
      assert.equal(start.defaultPrevented, true);
      assert.equal(move.defaultPrevented, true);
      assert.equal(h.app.controller.active.scale, mode === 'read' ? 1.5 : 3);
      await sendTouch(canvas, 'touchend', [spread], [freshFirst]);
      await sendTouch(secondTarget, 'touchend', [], [spread]);
      assert.equal(h.app.controller.active.scale, 3);
      h.app.dispose();
    });
  }
}

test('Coordinates swipes only when the page contact remains the sole active finger', async () => {
  const h = setup(); await h.app.ready; await h.setMode('coordinates');
  await h.choose();
  const canvas = h.nodes.pdfCanvas;
  const outside = h.nodes.modeSelect;
  const first = touch(7, canvas, 140);
  const second = touch(19, outside, 150);
  const swiped = { ...first, clientX: 40 };

  await sendTouch(canvas, 'touchstart', [first], [first]);
  await sendTouch(outside, 'touchstart', [first, second], [second]);
  await sendTouch(outside, 'touchend', [first], [second]);
  await sendTouch(canvas, 'touchend', [], [swiped]);
  assert.equal(h.app.controller.active.page, 1);

  await sendTouch(canvas, 'touchstart', [first], [first]);
  await sendTouch(canvas, 'touchend', [], [swiped]);
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('Read leaves a one-finger pan native and preserves two-finger viewer zoom', async () => {
  const h = setup(); await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const text = h.nodes.pageSurface.firstChild.firstChild;
  const first = touch(7, text, 25);
  const panned = { ...first, clientX: 140 };
  assert.equal((await sendTouch(text, 'touchstart', [first], [first])).defaultPrevented, false);
  assert.equal((await sendTouch(text, 'touchmove', [panned], [panned])).defaultPrevented, false);
  assert.equal((await sendTouch(text, 'touchend', [], [panned])).defaultPrevented, false);
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 1 / 4');
  const pair = [touch(19, text, 10), touch(31, text, 60)];
  await sendTouch(text, 'touchstart', pair, pair);
  const moved = { ...pair[1], clientX: 110 };
  const pinch = await sendTouch(text, 'touchmove', [pair[0], moved], [moved]);
  assert.equal(pinch.defaultPrevented, true);
  assert.equal(h.nodes.zoomSelect.value, '1.5', 'keep the gesture target connected until release');
  await sendTouch(text, 'touchend', [moved], [pair[0]]);
  await sendTouch(text, 'touchend', [], [moved]);
  assert.equal(h.nodes.zoomSelect.value, '3.0');
  assert.equal((await h.nodes.canvasWrapper.emit('click', { clientX: 120, clientY: 238 })).defaultPrevented, true);
  assert.deepEqual(h.copied, []);
  h.app.dispose();
});

test('a Coordinates pinch can update its own view but cannot zoom a different committed page', async () => {
  const h = setup(); await h.app.ready; await h.setMode('coordinates');
  await h.choose();
  const canvas = h.nodes.pdfCanvas;
  const pair = [touch(7, canvas, 10), touch(19, canvas, 60)];
  const move = end => {
    const moved = { ...pair[1], clientX: end };
    return sendTouch(canvas, 'touchmove', [pair[0], moved], [moved]);
  };
  await sendTouch(canvas, 'touchstart', pair, pair);
  await move(110);
  assert.equal(h.renders.at(-1).viewport.scale, 3);
  await move(210);
  assert.equal(h.renders.at(-1).viewport.scale, 6);
  await h.choose('replacement');
  const renders = h.renders.length;
  await move(310);
  assert.equal(h.renders.length, renders, 'the old gesture cannot zoom the replacement');
  assert.equal(h.renders.at(-1).viewport.scale, 6);
  await sendTouch(canvas, 'touchend', [], [pair[0], { ...pair[1], clientX: 310 }]);
  await sendTouch(canvas, 'touchstart', pair, pair);
  await move(110);
  assert.equal(h.renders.at(-1).viewport.scale, 12, 'the replacement accepts a fresh pinch');
  h.app.dispose();
});

test('queued Coordinates pinch work cannot run after a preceding page turn', async () => {
  const h = setup(); await h.app.ready; await h.setMode('coordinates'); await h.choose();
  const canvas = h.nodes.pdfCanvas;
  const pair = [touch(7, canvas, 10), touch(19, canvas, 60)];
  await sendTouch(canvas, 'touchstart', pair, pair);
  const moved = { ...pair[1], clientX: 110 };
  await Promise.all([h.key('n'), sendTouch(canvas, 'touchmove', [pair[0], moved], [moved])]);
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 2 / 4');
  assert.equal(h.renders.at(-1).viewport.scale, 1.5);
  h.app.dispose();
});

test('Read allows native text dragging and opens a file dropped on text', async () => {
  const h = setup(); await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const text = h.nodes.pageSurface.firstChild.firstChild;
  const stringTransfer = { types: ['text/plain'], items: [{ kind: 'string' }], files: [] };
  assert.equal((await text.emit('dragover', { dataTransfer: stringTransfer })).defaultPrevented, false);
  assert.equal((await text.emit('drop', { dataTransfer: stringTransfer })).defaultPrevented, false);
  const dataTransfer = { types: ['Files'], items: [{ kind: 'file' }], files: [file('dropped-in-read')] };
  assert.equal((await text.emit('dragover', { dataTransfer })).defaultPrevented, true);
  assert.equal((await text.emit('drop', { dataTransfer })).defaultPrevented, true);
  await flush();
  assert.match(h.nodes.pageSurface.textContent, /dropped-in-read/);
  h.app.dispose();
});

test('click uses its own position; Shift bypasses auto-copy and removes parentheses', async () => {
  const h = setup(); await h.app.ready; await h.setMode('coordinates');
  await h.choose();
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
  const h = setup(); await h.app.ready; await h.setMode('coordinates');
  await h.choose();
  await h.nodes.pdfCanvas.emit('mousemove', { clientX: 120, clientY: 238 });
  const renders = h.renders.length;
  h.nodes.unitSelect.value = 'in'; await h.nodes.unitSelect.emit('change');
  assert.match(h.nodes.coordinates.textContent, /\(1.00in,2.00in\)/);
  assert.equal(h.renders.length, renders);
  await h.choose('other'); assert.equal(h.nodes.unitSelect.value, 'in');
  h.app.dispose();
});

test('clipboard failure never reports success and does not clear reload warning', async () => {
  const h = setup({ clipboardError: true }); await h.app.ready; await h.setMode('coordinates');
  await h.choose(); await h.key('r');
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
    const original = h.nodes.pdfCanvas.firstChild;
    h.setServer(bad, 'v2'); await h.key('r');
    assert.equal(h.nodes.pdfCanvas.firstChild, original);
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

test('R can retry a failed first handle after a failed ordinary file selection', async () => {
  let reads = 0, accessible = false;
  const handle = { async getFile() {
    reads++;
    if (!accessible) throw Error('file unavailable');
    return file('recovered-handle');
  } };
  const h = setup({ picker: async () => [handle] });
  await h.app.ready;
  await h.choose('bad-load');
  assert.equal(h.app.controller.active, null);
  await h.nodes.openFile.emit('click');
  assert.equal(reads, 1);
  assert.match(h.nodes.reloadStatus.textContent, /file unavailable/);
  accessible = true;
  assert.equal((await h.key('r')).defaultPrevented, true);
  assert.equal(reads, 2);
  assert.equal(h.app.controller.source.kind, 'handle');
  assert.match(h.renders.at(-1).body, /recovered-handle/);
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

test('automatic refresh starts enabled and retries corrupt output at the same version', async () => {
  const h = setup({ server: true }); await h.app.ready;
  assert.equal(h.nodes.autoRefresh.disabled, false);
  assert.equal(h.nodes.autoRefresh.checked, true);
  await h.tick();
  assert.equal(h.pdfRequests().length, 1, 'an unchanged version needs no reread');
  h.setServer('bad-render', 'v2');
  await h.tick(); await h.tick();
  assert.equal(h.pdfRequests().length, 2);
  assert.equal(h.app.controller.version, 'v1');
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  h.setServer('fixed', 'v2'); await h.tick(4000);
  assert.equal(h.pdfRequests().length, 3);
  assert.equal(h.app.controller.version, 'v2');
  assert.equal(h.nodes.autoRefresh.checked, true);
  assert.equal(h.nodes.reloadStatus.textContent, '');
  h.app.dispose();
});

test('opt-out invalidates an in-flight poll and survives rereads and source changes', async () => {
  const waiting = deferred(), reading = deferred();
  const h = setup({ server: true, pdfResponse: response => {
    if (response.headers.get() !== 'pending') return response;
    reading.resolve();
    return waiting.promise.then(() => response);
  } });
  await h.app.ready;
  assert.equal(h.nodes.autoRefresh.checked, true);
  const server = h.app.controller.source;
  h.setServer('pending', 'pending');
  const tick = h.tick();
  await reading.promise;
  h.nodes.autoRefresh.checked = false;
  await h.nodes.autoRefresh.emit('change');
  waiting.resolve();
  await tick;
  assert.equal(h.app.controller.version, 'v1');
  h.setServer('bad-load', 'v2'); await h.key('r');
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  assert.equal(h.nodes.autoRefresh.checked, false);
  h.setServer('updated', 'v2'); await h.key('r');
  assert.equal(h.app.controller.version, 'v2');
  assert.equal(h.nodes.autoRefresh.checked, false);
  await h.choose();
  await h.app.controller.select(server);
  assert.equal(h.nodes.autoRefresh.disabled, false);
  assert.equal(h.nodes.autoRefresh.checked, false);
  h.setServer('should not poll', 'v3');
  const count = h.requests.length;
  await h.tick();
  assert.equal(h.requests.length, count);
  h.app.dispose();
});

test('manual R joined to a pending poll commits even after opting out', async () => {
  const reading = deferred(), waiting = deferred();
  const h = setup({ server: true, pdfResponse: response => {
    if (response.headers.get() === 'v1') return response;
    reading.resolve();
    return waiting.promise.then(() => response);
  } });
  await h.app.ready;
  h.setServer('manually-requested', 'v2');
  const tick = h.tick();
  await reading.promise;
  const manual = h.key('r');
  h.nodes.autoRefresh.checked = false;
  await h.nodes.autoRefresh.emit('change');
  waiting.resolve();
  const [, event] = await Promise.all([tick, manual]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(h.app.controller.version, 'v2');
  assert.match(h.renders.at(-1).body, /manually-requested/);
  assert.equal(h.nodes.autoRefresh.checked, false);
  assert.equal(h.pdfRequests().length, 2);
  h.app.dispose();
});

test('failed selection retains the server document and polling; file sources suspend it', async () => {
  const h = setup({ server: true, picker: async () => [{ getFile: async () => file('handle') }] });
  await h.app.ready;
  const server = h.app.controller.source;
  const original = h.nodes.pdfCanvas.firstChild;
  await h.choose('bad-load');
  assert.equal(h.app.controller.source, server);
  assert.equal(h.nodes.pdfCanvas.firstChild, original);
  assert.equal(h.nodes.autoRefresh.checked, true);
  h.setServer('updated', 'v2'); await h.tick();
  assert.equal(h.app.controller.version, 'v2');
  for (const select of [() => h.choose(), () => h.nodes.openFile.emit('click')]) {
    await select();
    assert.equal(h.nodes.autoRefresh.disabled, true);
    assert.equal(h.nodes.autoRefresh.checked, false);
    const count = h.requests.length;
    await h.tick();
    assert.equal(h.requests.length, count);
    await h.app.controller.select(server);
    assert.equal(h.nodes.autoRefresh.disabled, false);
    assert.equal(h.nodes.autoRefresh.checked, true);
  }
  h.app.dispose();
});

test('initial invalid PDF keeps polling and recovers at the same version after a failed selection', async () => {
  const h = setup({ server: true }); h.setServer('bad-load', 'v1'); await h.app.ready;
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  assert.equal(h.nodes.autoRefresh.disabled, false);
  assert.equal(h.nodes.autoRefresh.checked, true);
  const server = h.app.controller.source;
  await h.choose('bad-load');
  assert.equal(h.app.controller.source, server);
  assert.equal(h.nodes.autoRefresh.checked, true);
  h.setServer('fixed', 'v1'); await h.tick();
  assert.equal(h.pdfRequests().length, 2);
  assert.equal(h.app.controller.version, 'v1');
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

test('horizontal arrows turn pages and Ctrl+Home/End jump to presentation boundaries', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  for (const [key, page, properties] of [
    ['ArrowRight', 2, { target: h.nodes.nextPage }], ['ArrowLeft', 1], ['ArrowLeft', 1],
    ['End', 4, { ctrlKey: true, target: h.nodes.zoomSelect }],
    ['ArrowRight', 4], ['ArrowLeft', 3],
    ['Home', 1, { ctrlKey: true }],
  ]) {
    assert.equal((await h.key(key, properties)).defaultPrevented, true);
    assert.equal(h.app.controller.active.page, page);
  }
  for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) {
    assert.equal((await h.key(key, { ctrlKey: true, target: h.nodes.pageNumber })).defaultPrevented, false);
    assert.equal((await h.key(key, { shiftKey: true })).defaultPrevented, false);
  }
  h.app.dispose();
});

test('server overrides replace, disable and take precedence over default shortcuts', async () => {
  const metadata = deferred();
  const h = setup({ server: true, metadata: () => metadata.promise });
  assert.equal((await h.key('m')).defaultPrevented, false);
  metadata.resolve({ available: false,
    keybindings: { nextPage: ['B', 'Ctrl+Shift+J', 'ArrowUp'], prevPage: [], mode: ['Q'], help: ['F2'],
      reload: ['Ctrl+Shift+R'], zoomIn: ['Shift+Plus'] } });
  await h.app.ready;
  assert.equal((await h.key('m')).defaultPrevented, false);
  assert.equal((await h.key('q')).defaultPrevented, true);
  assert.equal(h.nodes.modeSelect.value, 'coordinates');
  await h.choose();
  assert.equal((await h.key('ArrowUp', { target: h.nodes.zoomSelect })).defaultPrevented, false);
  assert.equal((await h.key('ArrowRight')).defaultPrevented, false);
  assert.equal((await h.key('N')).defaultPrevented, false);
  assert.equal((await h.key('b')).defaultPrevented, true);
  assert.equal(h.app.controller.active.page, 2);
  assert.equal((await h.key('j', { ctrlKey: true })).defaultPrevented, false);
  assert.equal((await h.key('J', { ctrlKey: true, shiftKey: true,
    target: h.nodes.pageNumber })).defaultPrevented, false);
  await h.key('J', { ctrlKey: true, shiftKey: true });
  assert.equal(h.app.controller.active.page, 3);
  assert.equal((await h.key('p')).defaultPrevented, false);
  assert.equal((await h.key('r')).defaultPrevented, false);
  assert.equal((await h.key('R', { ctrlKey: true, shiftKey: true, target: h.nodes.zoomSelect })).defaultPrevented, false);
  assert.equal((await h.key('R', { ctrlKey: true, shiftKey: true })).defaultPrevented, true);
  assert.match(h.nodes.reloadStatus.textContent, /cannot be re-read/);
  assert.equal((await h.key('=')).defaultPrevented, false);
  await h.key('+', { shiftKey: true });
  assert.equal(h.app.controller.active.scale, 2);
  await h.key('Home', { ctrlKey: true });
  assert.equal(h.app.controller.active.page, 1);
  assert.equal((await h.key('F2')).defaultPrevented, true);
  assert.match(h.nodes.helpOverlay.textContent, /Ctrl\+Shift\+J/);
  await h.key('Escape');
  assert.equal(h.nodes.helpOverlay.open, false);
  h.app.dispose();
});

test('default R leaves editable controls and modified browser shortcuts alone', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  for (const properties of [
    { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true },
    { target: h.nodes.zoomSelect }, { target: h.nodes.pageNumber },
    { target: { tagName: 'TEXTAREA' } }, { target: { isContentEditable: true } },
  ]) {
    assert.equal((await h.key('r', properties)).defaultPrevented, false);
  }
  assert.equal(h.nodes.reloadStatus.textContent, '');
  assert.equal((await h.key('r')).defaultPrevented, true);
  assert.match(h.nodes.reloadStatus.textContent, /cannot be re-read/);
  h.app.dispose();
});

test('an HTML server error leaves keyboard shortcuts inactive and manual controls usable', async () => {
  const h = setup({ sourceResponse: new Response('Error page', {
    status: 500, headers: { 'Content-Type': 'text/html' },
  }) });
  await h.app.ready;
  assert.equal((await h.key('m')).defaultPrevented, false);
  assert.equal(h.nodes.modeSelect.value, 'read');
  await h.nodes.helpBtn.emit('click');
  assert.match(h.nodes.helpOverlay.textContent, /shortcuts unavailable/i);
  await h.key('Escape');
  await h.choose();
  await h.nodes.nextPage.emit('click');
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('a successful static HTML fallback uses default shortcuts', async () => {
  const h = setup({ sourceResponse: new Response('Viewer HTML', { headers: { 'Content-Type': 'text/html' } }) });
  await h.app.ready;
  assert.equal((await h.key('m')).defaultPrevented, true);
  assert.equal(h.nodes.modeSelect.value, 'coordinates');
  h.app.dispose();
});

test('M cycles the Mode dropdown without disrupting the current view or control focus', async () => {
  const h = setup();
  await h.app.ready;
  await h.choose();
  await h.key('n');
  const { modeSelect, zoomSelect, canvasContainer, canvasWrapper, pageNumber, pageIndicator, helpBtn } = h.nodes;
  zoomSelect.focus();
  canvasContainer.scrollLeft = 30;
  canvasContainer.scrollTop = 42;

  assert.equal((await h.key('m')).defaultPrevented, true);
  assert.equal(modeSelect.value, 'coordinates');
  assert.equal(canvasWrapper.getAttribute('data-mode'), 'coordinates');
  assert.equal(h.doc.activeElement, zoomSelect);
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  assert.equal(zoomSelect.value, '1.5');
  assert.deepEqual([canvasContainer.scrollLeft, canvasContainer.scrollTop], [30, 42]);

  for (const properties of [{ target: pageNumber }, { target: { isContentEditable: true } },
    { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { defaultPrevented: true }]) {
    const event = await h.key('m', properties);
    assert.equal(event.preventDefaultCalls, 0);
    assert.equal(modeSelect.value, 'coordinates');
  }
  await h.key('m', { repeat: true });
  assert.equal(modeSelect.value, 'coordinates');
  await helpBtn.emit('click');
  await h.key('m');
  assert.equal(modeSelect.value, 'coordinates');
  await h.key('Escape');
  modeSelect.focus();
  assert.equal((await h.key('M', { shiftKey: true })).defaultPrevented, true);
  assert.equal(modeSelect.value, 'read');
  assert.equal(canvasWrapper.getAttribute('data-mode'), 'read');
  assert.equal(h.doc.activeElement, modeSelect);
  h.app.dispose();
});

test('screen paging reads the current PDF to its edge before turning and saves only page turns in history', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  const { win, nodes: { pdfCanvas, zoomSelect, canvasContainer } } = h;
  const originalRect = pdfCanvas.getBoundingClientRect.bind(pdfCanvas);
  pdfCanvas.getBoundingClientRect = () => ({ ...originalRect(), top: 40 - win.scrollY });
  Object.assign(win, { innerHeight: 200, scrollY: 0, scrollX: 9 });
  canvasContainer.scrollLeft = 14;
  zoomSelect.focus();
  const position = () => [h.app.controller.active.page, win.scrollY];
  const renders = h.renders.length;
  assert.equal((await h.key('PageUp')).defaultPrevented, true);
  assert.deepEqual(position(), [1, 0]);
  await Promise.all([h.key('PageDown'), h.key('PageDown')]);
  assert.deepEqual(position(), [1, 360]);
  await h.key('PageDown');
  assert.deepEqual(position(), [1, 442]); // PDF starts at 42 and is 600 CSS pixels high.
  assert.equal(h.renders.length, renders);
  assert.equal((await h.key('b')).defaultPrevented, false);
  await h.key('PageDown');
  assert.equal(h.app.controller.active.page, 2);
  assert.ok(pdfCanvas.getBoundingClientRect().top + pdfCanvas.clientTop >= -1);
  await h.key('b');
  assert.deepEqual(position(), [1, 442]);
  await h.key('f');
  await h.key('PageUp');
  assert.deepEqual(position(), [1, 442]);
  await h.key('PageUp');
  assert.deepEqual(position(), [1, 262]);
  await h.key('PageUp'); await h.key('PageUp');
  assert.deepEqual(position(), [1, 42]);
  await h.key('PageUp');
  assert.deepEqual(position(), [1, 42]);
  assert.equal(win.scrollX, 9);
  assert.equal(canvasContainer.scrollLeft, 14);
  assert.equal(h.doc.activeElement, zoomSelect);
  h.app.dispose();
});

test('admins can remap screen paging independently of whole-page turns', async () => {
  const h = setup({ server: true, metadata: async () => ({ available: false,
    keybindings: { nextScreen: ['J'], nextPage: ['PageDown'] } }) });
  await h.app.ready; await h.choose();
  Object.assign(h.win, { innerHeight: 200, scrollY: 0 });
  assert.equal((await h.key('j')).defaultPrevented, true);
  assert.equal(h.app.controller.active.page, 1);
  assert.ok(h.win.scrollY > 0);
  await h.key('PageDown');
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('page shortcuts consume defaults across nontext controls and keep focus and zoom', async () => {
  const h = setup({ server: true }); await h.app.ready;
  const { zoomSelect, unitSelect, autoRefresh, autoCopy, retainViewport, openFile,
    prevPage, nextPage, helpBtn, pdfCanvas } = h.nodes;
  zoomSelect.value = '2.0'; await zoomSelect.emit('change');
  unitSelect.value = 'mm';
  for (const target of [zoomSelect, unitSelect, autoRefresh, autoCopy, retainViewport,
    openFile, prevPage, nextPage, helpBtn, pdfCanvas, h.doc.body]) {
    target.focus();
    for (const [key, page] of [
      ['N', 2], ['P', 1], ['PageDown', 2], ['PageUp', 1], ['End', 4], ['Home', 1],
      ['p', 1], ['PageUp', 1], ['End', 4], ['n', 4], ['PageDown', 4], ['Home', 1],
    ]) {
      const { event, finished } = h.doc.dispatch('keydown', { key, target: h.doc.activeElement });
      assert.equal(event.defaultPrevented, true, `${key} at ${target.id || target.tagName}`);
      await finished;
      assert.equal(h.nodes.pageIndicator.textContent, `Page ${page} / 4`);
      assert.ok(h.doc.activeElement === target, `Focus changed at ${target.id || target.tagName}`);
      assert.equal(zoomSelect.value, '2.0');
      assert.equal(unitSelect.value, 'mm');
      assert.deepEqual([autoRefresh.checked, autoCopy.checked, retainViewport.checked], [true, true, true]);
    }
  }
  h.app.dispose();
});

test('page shortcuts preserve native control behavior, text editing and modifier combinations', async () => {
  const h = setup(); await h.app.ready;
  const { zoomSelect, unitSelect, pageIndicator, autoCopy, nextPage } = h.nodes;
  zoomSelect.focus();
  for (const key of ['n', 'p', 'PageDown', 'PageUp', 'End', 'Home']) {
    assert.equal((await h.key(key)).defaultPrevented, false, `${key} without a PDF`);
  }
  await h.choose();
  await h.key('n'); // Page 2 makes either direction and either jump observable.
  unitSelect.value = 'mm';
  for (const target of [zoomSelect, unitSelect, autoCopy, nextPage]) {
    const nativeKeys = ['ArrowUp', 'ArrowDown', 'Tab', ' ', 'Enter'];
    if (target !== nextPage) nativeKeys.push('ArrowLeft', 'ArrowRight');
    for (const key of nativeKeys) {
      assert.equal((await h.key(key, { target })).defaultPrevented, false, `${key} at ${target.id}`);
      assert.equal(pageIndicator.textContent, 'Page 2 / 4');
    }
  }
  for (const target of [new Element('', 'INPUT', 'text'), new Element('', 'INPUT', 'search'),
    new Element('', 'TEXTAREA'), { tagName: 'DIV', isContentEditable: true },
    // HTMLElement.isContentEditable also returns true for descendants.
    { tagName: 'SPAN', isContentEditable: true },
    { tagName: 'path', parentElement: { tagName: 'svg', parentElement: { isContentEditable: true } } }]) {
    for (const key of ['n', 'p', 'PageDown', 'PageUp', 'End', 'Home']) {
      assert.equal((await h.key(key, { target })).defaultPrevented, false, `${key} at ${target.tagName}`);
      assert.equal(pageIndicator.textContent, 'Page 2 / 4');
    }
  }
  for (const key of ['n', 'p', 'PageDown', 'PageUp', 'End', 'Home']) {
    const control = ['Home', 'End'].includes(key) ? { ctrlKey: true, shiftKey: true } : { ctrlKey: true };
    for (const properties of [control, { metaKey: true }, { altKey: true },
      { isComposing: true }, { defaultPrevented: true }]) {
      const event = await h.key(key, properties);
      assert.equal(event.preventDefaultCalls, 0, `${key} with ${Object.keys(properties)[0]}`);
      assert.equal(pageIndicator.textContent, 'Page 2 / 4');
    }
  }
  for (const key of ['PageDown', 'PageUp', 'End', 'Home']) {
    assert.equal((await h.key(key, { shiftKey: true })).defaultPrevented, false);
    assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  }
  assert.equal(zoomSelect.value, '1.5');
  assert.equal(unitSelect.value, 'mm');
  assert.equal(autoCopy.checked, true);
  assert.equal((await h.key('N', { shiftKey: true })).defaultPrevented, true);
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
  assert.equal((await h.key('ArrowLeft', { ctrlKey: true })).defaultPrevented, false, 'select keeps its existing scope');
  h.doc.body.focus();
  assert.equal((await h.key('ArrowLeft', { ctrlKey: true })).defaultPrevented, true);
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  assert.equal((await h.key('ArrowRight', { ctrlKey: true })).defaultPrevented, true);
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
  h.app.dispose();
});

test('queued End uses the last page of the document active at execution', async () => {
  const h = setup(); await h.app.ready; await h.choose('short');
  const choosing = h.choose('long');
  const ending = h.key('End');
  await Promise.all([choosing, ending]);
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 4 / 4');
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

test('an interval tick during a slow initial read makes no additional requests', async () => {
  const waiting = deferred(), reading = deferred();
  const h = setup({ server: true, pdfResponse: response => {
    reading.resolve();
    return waiting.promise.then(() => response);
  } });
  await reading.promise;
  assert.equal(h.nodes.autoRefresh.disabled, false);
  const checkedDuringRead = h.nodes.autoRefresh.checked;
  const tick = h.tick();
  waiting.resolve();
  await Promise.all([h.app.ready, tick]);
  assert.equal(h.pdfRequests().length, 1);
  assert.equal(h.requests.length, 2, 'only discovery and the initial PDF read');
  assert.equal(checkedDuringRead, true);
  h.app.dispose();
});

test('startup owns quiet-period retries and hands off to default polling', async () => {
  let busy = true;
  const h = setup({ server: true, pdfResponse: response => {
    if (!busy) return response;
    return { ok: false, status: 503, text: async () => 'still being written' };
  } });
  // Wait for startup to process the response and schedule its timeout.
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  assert.equal(h.pdfRequests().length, 1);
  const tick = h.tick();
  busy = false;
  h.retry();
  await Promise.all([h.app.ready, tick]);
  assert.equal(h.pdfRequests().length, 2);
  assert.equal(h.requests.length, 3, 'startup needs only discovery and its two PDF reads');
  h.setServer('updated', 'v2'); await h.tick();
  assert.equal(h.pdfRequests().length, 3);
  assert.equal(h.app.controller.version, 'v2');
  assert.equal(h.nodes.reloadStatus.textContent, '');
  assert.equal(h.nodes.autoRefresh.checked, true);
  h.app.dispose();
});

test('startup opt-out cancels a busy wait, allows R, and hands off when re-enabled', async () => {
  let busy = true;
  const h = setup({ server: true, pdfResponse: response => busy ? {
    ok: false, status: 503, text: async () => 'busy',
  } : response });
  await settlePanels();
  assert.equal(h.pdfRequests().length, 1);
  assert.equal(h.timers.size, 2);
  const { autoRefresh } = h.nodes;
  assert.equal(autoRefresh.checked, true);
  autoRefresh.checked = false;
  await autoRefresh.emit('change');
  assert.equal(h.timers.size, 1, 'the startup retry timer was removed, leaving only the interval');
  await h.app.ready;
  busy = false;
  await h.tick();
  assert.equal(h.pdfRequests().length, 1);
  assert.equal(h.app.controller.active, null);
  await h.key('r');
  assert.equal(h.pdfRequests().length, 2);
  assert.equal(h.app.controller.version, 'v1');
  assert.equal(autoRefresh.checked, false);
  h.setServer('updated', 'v2');
  autoRefresh.checked = true;
  await autoRefresh.emit('change');
  assert.equal(h.app.controller.version, 'v2');
  assert.equal(h.pdfRequests().length, 3);
  h.app.dispose();
});

for (const joined of [false, true]) {
  test(`startup opt-out ${joined ? 'honors joined R' : 'invalidates an automatic retry already reading'}`, async () => {
    const started = deferred(), release = deferred();
    let attempts = 0;
    const h = setup({ server: true, pdfResponse: async response => {
      if (++attempts === 1) return { ok: false, status: 503, text: async () => 'busy' };
      if (attempts === 2) { started.resolve(); await release.promise; }
      return response;
    } });
    await settlePanels();
    h.retry();
    await started.promise;
    const manual = joined ? h.key('r') : undefined;
    h.nodes.autoRefresh.checked = false;
    await h.nodes.autoRefresh.emit('change');
    release.resolve();
    await Promise.all([h.app.ready, manual]);
    assert.equal(h.pdfRequests().length, 2, 'R shares the current read');
    assert.equal(h.app.controller.version, joined ? 'v1' : null);
    assert.equal(h.nodes.autoRefresh.checked, false);
    await h.tick();
    assert.equal(h.pdfRequests().length, 2);
    h.setServer('updated', 'v2');
    h.nodes.autoRefresh.checked = true;
    await h.nodes.autoRefresh.emit('change');
    assert.equal(h.app.controller.version, 'v2');
    h.app.dispose();
  });
}

test('disposal cancels a pending initial quiet-period retry', async () => {
  const h = setup({ server: true, pdfResponse: () => ({ ok: false, status: 503, text: async () => 'busy' }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.timers.size, 2);
  h.app.dispose();
  assert.equal(h.timers.size, 0);
  await h.app.ready;
  assert.equal(h.pdfRequests().length, 1);
  assert.equal(h.app.controller.active, null);
});

test('disposal rejects a pending first read and stops the poll timer', async () => {
  const waiting = deferred(), reading = deferred();
  const h = setup({ server: true, pdfResponse: response => {
    reading.resolve();
    return waiting.promise.then(() => response);
  } });
  await reading.promise;
  h.app.dispose();
  assert.equal(h.timers.size, 0);
  assert.equal(h.pdfRequests()[0].options.signal.aborted, true);
  waiting.resolve();
  await h.app.ready;
  assert.equal(h.pdfRequests().length, 1);
  assert.equal(h.app.controller.active, null);
});

test('failed zoom staging keeps active zoom and restores its dropdown value', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  h.app.controller.active.doc.getPage = async () => ({
    getViewport: ({ scale }) => ({ width: 300 * scale, height: 400 * scale }),
    render: () => ({ promise: Promise.reject(Error('page rendering failed')) }),
  });
  const old = h.nodes.pdfCanvas.firstChild;
  h.nodes.zoomSelect.value = '6.0'; await h.nodes.zoomSelect.emit('change');
  assert.equal(h.nodes.pdfCanvas.firstChild, old);
  assert.equal(h.nodes.zoomSelect.value, '1.5');
  h.app.dispose();
});


test('physical readout and staging transform remain aligned at DPR 1, 2 and 3', async () => {
  for (const dpr of [1, 2, 3]) {
    const h = setup({ dpr }); await h.app.ready; await h.setMode('coordinates');
    await h.choose();
    await h.nodes.pdfCanvas.emit('mousemove', { clientX: 120, clientY: 238 });
    assert.match(h.nodes.coordinates.textContent, /\(2.54cm,5.08cm\)/);
    assert.deepEqual(h.renders.at(-1).transform, [dpr, 0, 0, dpr, 0, 0]);
    assert.equal(h.nodes.pdfCanvas.firstChild.width, 450 * dpr);
    assert.equal(h.nodes.overlayCanvas.style.width, h.nodes.pdfCanvas.style.width);
    assert.equal(h.nodes.overlayCanvas.style['--crosshair-x'], '108px');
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

const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
const findText = (element, text) => descendants(element).find(child => child.textContent === text && child.tagName === 'BUTTON');
const settlePanels = () => new Promise(resolve => setImmediate(resolve));
const fit = page => [page, { name: 'Fit' }];

function assertPanelFocus(doc, panel) {
  const focused = doc.activeElement;
  assert.ok(focused.isConnected && focused.isVisible && panel.contains(focused),
    'focus remains on a connected, visible control inside the panel');
  assert.ok(focused.tagName === 'BUTTON' || focused.getAttribute('tabindex') !== null);
  assert.equal(focused.focusOptions?.preventScroll, true);
}

test('thumbnail virtualization gives a focused discarded row a visible in-panel fallback', async () => {
  const h = setup({ configurePDF(pdf) { pdf.numPages = 100; } });
  await h.app.ready; await h.choose();
  const { thumbnailsToggle, thumbnailsPanel, thumbnailsRows, pageIndicator } = h.nodes;
  await thumbnailsToggle.emit('click'); await settlePanels();
  const first = findText(thumbnailsRows, '1');
  first.focus();
  await h.key('End');
  assert.equal(pageIndicator.textContent, 'Page 100 / 100');
  assert.equal(first.isConnected, false);
  assertPanelFocus(h.doc, thumbnailsPanel);
  await h.key('Home');
  assert.equal(pageIndicator.textContent, 'Page 1 / 100');
  assertPanelFocus(h.doc, thumbnailsPanel);
  h.app.dispose();
});

for (const panel of ['thumbnails', 'bookmarks']) {
  test(`${panel} replacement and closing keep focus available when a focused row disappears`, async () => {
    const h = setup({ configurePDF(pdf) {
      pdf.getOutline = async () => pdf.numPages === 1 ? [] : [{ title: 'Fourth', dest: fit(3), items: [] }];
    } });
    await h.app.ready; await h.choose();
    const toggle = h.nodes[`${panel}Toggle`], section = h.nodes[`${panel}Panel`];
    const list = panel === 'thumbnails' ? h.nodes.thumbnailsRows : h.nodes.bookmarksList;
    await toggle.emit('click'); await settlePanels();
    const fourth = findText(list, panel === 'thumbnails' ? '4' : 'Fourth');
    fourth.focus();
    await h.choose('short'); await settlePanels();
    assert.equal(fourth.isConnected, false);
    assertPanelFocus(h.doc, section);
    await toggle.emit('click');
    assert.equal(h.doc.activeElement, toggle);
    assert.ok(toggle.isConnected && toggle.isVisible);
    assert.equal(toggle.focusOptions?.preventScroll, true);
    await toggle.emit('click'); await settlePanels();
    h.nodes.zoomSelect.focus();
    await h.choose(); await settlePanels();
    await toggle.emit('click');
    assert.equal(h.doc.activeElement, h.nodes.zoomSelect, 'replacing or closing a panel does not steal outside focus');
    h.app.dispose();
  });
}

for (const [name, choosePage, expected] of [
  ['thumbnail', h => findText(h.nodes.thumbnailsRows, '2').emit('click'), 2],
  ['Next button', h => h.nodes.nextPage.emit('click'), 2],
  ['two relative keys', h => Promise.all([h.key('n'), h.key('PageDown')]), 3],
  ['Home', h => h.key('Home'), 1],
]) {
  test(`a deferred bookmark cannot undo a later ${name} choice`, async () => {
    const destination = deferred();
    let referenceReads = 0;
    const h = setup({ configurePDF(pdf) {
      pdf.getOutline = async () => [{ title: 'Slow', dest: 'late', items: [] }];
      pdf.getDestination = () => destination.promise;
      pdf.getPageIndex = async () => { referenceReads++; return 3; };
    } });
    await h.app.ready; await h.choose();
    const { thumbnailsToggle, bookmarksToggle, bookmarksList, pageIndicator } = h.nodes;
    await bookmarksToggle.emit('click'); await thumbnailsToggle.emit('click'); await settlePanels();
    const jumping = findText(bookmarksList, 'Slow').emit('click');
    await choosePage(h);
    assert.equal(pageIndicator.textContent, `Page ${expected} / 4`);
    destination.resolve(fit({ num: 10, gen: 0 }));
    await jumping;
    assert.equal(pageIndicator.textContent, `Page ${expected} / 4`);
    assert.equal(referenceReads, 0, 'a superseded named result does not start a reference lookup');
    h.app.dispose();
  });
}

test('a later page turn invalidates an already staging bookmark', async () => {
  const staging = deferred(), release = deferred();
  const h = setup({ configurePDF(pdf) {
    pdf.getOutline = async () => [{ title: 'Fourth', dest: fit(3), items: [] }];
    const get = pdf.getPage.bind(pdf);
    pdf.getPage = async number => {
      const result = await get(number);
      if (number === 4) result.render = () => {
        staging.resolve();
        return { promise: release.promise };
      };
      return result;
    };
  } });
  await h.app.ready; await h.choose();
  const { bookmarksToggle, bookmarksList, pageIndicator } = h.nodes;
  await bookmarksToggle.emit('click'); await settlePanels();
  const jumping = findText(bookmarksList, 'Fourth').emit('click');
  await staging.promise;
  const next = h.key('PageDown');
  release.resolve();
  await Promise.all([jumping, next]);
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  h.app.dispose();
});

test('a closed bookmark panel skips the deferred named destination reference lookup', async () => {
  const destination = deferred();
  let referenceReads = 0;
  const h = setup({ configurePDF(pdf) {
    pdf.getOutline = async () => [{ title: 'Slow', dest: 'late', items: [] }];
    pdf.getDestination = () => destination.promise;
    pdf.getPageIndex = async () => { referenceReads++; return 3; };
  } });
  await h.app.ready; await h.choose();
  const { bookmarksToggle, bookmarksList, bookmarksStatus, pageIndicator } = h.nodes;
  await bookmarksToggle.emit('click'); await settlePanels();
  const jumping = findText(bookmarksList, 'Slow').emit('click');
  await bookmarksToggle.emit('click');
  destination.resolve(fit({ num: 10, gen: 0 }));
  await jumping;
  assert.equal(pageIndicator.textContent, 'Page 1 / 4');
  assert.equal(bookmarksStatus.textContent, '');
  assert.equal(referenceReads, 0);
  h.app.dispose();
});

test('panel toggles start closed, bind lazily, and share a resizable left column', async () => {
  const h = setup({ innerWidth: 350 }); await h.app.ready;
  const { thumbnailsToggle, bookmarksToggle, navigationColumn, navigationResize,
    thumbnailsPanel, bookmarksPanel, thumbnailsStatus, bookmarksStatus } = h.nodes;
  assert.ok(thumbnailsToggle && bookmarksToggle, 'navigation toggle buttons are missing');
  assert.equal(thumbnailsToggle.getAttribute('aria-controls'), 'thumbnailsPanel');
  assert.equal(bookmarksToggle.getAttribute('aria-controls'), 'bookmarksPanel');
  assert.ok(thumbnailsPanel.hidden && bookmarksPanel.hidden && navigationColumn.hidden && navigationResize.hidden);
  assert.equal(thumbnailsToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(bookmarksToggle.getAttribute('aria-expanded'), 'false');
  bookmarksToggle.focus();
  for (const key of ['Enter', ' ']) assert.equal((await h.key(key)).defaultPrevented, false);
  await thumbnailsToggle.emit('click');
  assert.match(thumbnailsStatus.textContent, /Open a PDF/);
  assert.equal(navigationColumn.hidden, false);
  assert.equal(navigationResize.hidden, false);
  assert.equal(navigationColumn.style.width, '20vw');
  assert.equal(navigationResize.getAttribute('aria-valuenow'), '20');
  assert.deepEqual(h.pageReads, []);
  assert.deepEqual(h.outlineReads, []);
  await thumbnailsToggle.emit('click');
  await h.choose();
  await settlePanels();
  assert.equal(h.pageReads.length, 1, 'only main staging requested a page');
  assert.deepEqual(h.outlineReads, []);
  await thumbnailsToggle.emit('click');
  await bookmarksToggle.emit('click');
  await settlePanels();
  assert.equal(thumbnailsToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(bookmarksToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(h.outlineReads.length, 1);
  assert.match(bookmarksStatus.textContent, /No bookmarks/);
  const resizing = { pointerId: 7, button: 0 };
  await navigationResize.emit('pointerdown', { ...resizing, clientX: 70 });
  assert.equal(navigationResize.hasPointerCapture(7), true);
  await navigationResize.emit('pointermove', { ...resizing, clientX: 350 });
  assert.equal(navigationResize.getAttribute('aria-valuenow'), '50');
  await navigationResize.emit('pointercancel', resizing);
  await navigationResize.emit('pointermove', { ...resizing, clientX: 0 });
  assert.equal(navigationResize.hasPointerCapture(7), false);
  assert.equal(navigationResize.getAttribute('aria-valuenow'), '50');
  for (let i = 0; i < 12; i++) await navigationResize.emit('keydown', { key: 'ArrowLeft' });
  assert.equal(navigationResize.getAttribute('aria-valuenow'), '10');
  assert.equal(navigationColumn.style.width, '10vw');
  assert.equal(h.nodes.zoomSelect.value, '1.5');
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 1 / 4');
  navigationResize.focus();
  await h.key('End');
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 4 / 4');
  await thumbnailsToggle.emit('click');
  assert.ok(!bookmarksPanel.hidden && !navigationResize.hidden);
  await bookmarksToggle.emit('click');
  assert.ok(navigationColumn.hidden && navigationResize.hidden);
  await bookmarksToggle.emit('click');
  await navigationResize.emit('pointerdown', { ...resizing, clientX: 35 });
  h.app.dispose();
  assert.equal(navigationResize.hasPointerCapture(7), false);
  assert.equal(Object.values(navigationResize.listeners).flat().length, 0);
});

test('5,000-page thumbnails virtualize, reuse and bound rows, renders and backing buffers', async () => {
  const pending = deferred(), firstStarted = deferred();
  const buffers = [], cleaned = [];
  let activeJobs = 0, peakJobs = 0, cancelled = 0;
  const h = setup({ dpr: 3, configurePDF(pdf) {
    pdf.numPages = 5000;
    pdf.getPage = async page => ({
      getViewport: ({ scale }) => ({ width: (page % 2 ? 800 : 400) * scale, height: (page % 2 ? 400 : 800) * scale }),
      cleanup: () => cleaned.push(page),
      render({ canvasContext, transform }) {
        if (transform) return { promise: Promise.resolve() };
        buffers.push(canvasContext.canvas);
        activeJobs++;
        peakJobs = Math.max(peakJobs, activeJobs);
        const isFirst = buffers.length === 1;
        if (isFirst) firstStarted.resolve();
        const promise = (isFirst ? pending.promise : page === 1002 ?
          Promise.reject(Error('preview failed')) : Promise.resolve()).finally(() => { activeJobs--; });
        return { promise, cancel() { cancelled++; pending.reject(Error('cancelled')); } };
      },
    });
  } });
  await h.app.ready; await h.choose();
  const { thumbnailsToggle, thumbnailsViewport, thumbnailsRows, navigationResize } = h.nodes;
  assert.ok(thumbnailsRows, 'thumbnail viewport is missing');
  assert.equal(buffers.length, 0);
  await thumbnailsToggle.emit('click');
  await firstStarted.promise;
  assert.equal(buffers.length, 1, 'only one render may be outstanding');
  assert.ok(descendants(thumbnailsRows).filter(child => child.tagName === 'BUTTON').length <= 8);
  thumbnailsViewport.scrollTop = 128 * 1000 + 40;
  await thumbnailsViewport.emit('scroll');
  await settlePanels();
  assert.equal(cancelled, 1);
  assert.equal(peakJobs, 1);
  let buttons = descendants(thumbnailsRows).filter(child => child.tagName === 'BUTTON');
  assert.ok(buttons.length <= 8);
  assert.ok(buffers.length <= 9, 'only the initial render and the new mounted rows were fetched');
  assert.ok(buffers.some(canvas => canvas.width === 128));
  assert.ok(buffers.some(canvas => canvas.height === 96));
  assert.ok(buffers.every(canvas => canvas.width <= 128 && canvas.height <= 96));
  assert.equal(buffers[0].width, 0);
  assert.ok(cleaned.length >= 2);
  const failed = buttons.find(button => button.textContent === '1002');
  assert.ok(failed);
  failed.focus();
  const previousScroll = thumbnailsViewport.scrollTop;
  const count = buffers.length;
  h.nodes.zoomSelect.value = '2.0'; await h.nodes.zoomSelect.emit('change');
  assert.equal(thumbnailsViewport.scrollTop, previousScroll, 'same-page zoom keeps thumbnail browsing position');
  assert.equal(buffers.length, count, 'same-page zoom reuses mounted preview buffers');
  await thumbnailsViewport.emit('scroll');
  await navigationResize.emit('keydown', { key: 'ArrowLeft' });
  assert.equal(buffers.length, count, 'failed/rasterized rows are reused after scrolling and resizing');
  assert.ok(descendants(thumbnailsRows).includes(failed));
  assert.equal(h.doc.activeElement, failed);
  await failed.emit('click');
  assert.equal(failed.getAttribute('aria-current'), 'page');
  assert.equal(h.nodes.pageIndicator.textContent, 'Page 1002 / 5000');
  await h.key('Home');
  assert.equal(thumbnailsViewport.scrollTop, 0);
  await h.key('End');
  assert.ok(thumbnailsViewport.scrollTop >= 128 * 4995);
  await thumbnailsToggle.emit('click'); await settlePanels();
  assert.equal(thumbnailsRows.children.length, 0);
  await thumbnailsToggle.emit('click'); await settlePanels();
  assert.equal(findText(thumbnailsRows, '5000').getAttribute('aria-current'), 'page');
  h.app.dispose(); await settlePanels();
  assert.ok(buffers.every(canvas => canvas.width === 0 && canvas.height === 0));
});

test('replacement retires deferred thumbnail reads and keeps an open panel bound to the committed PDF', async () => {
  const started = deferred(), gate = deferred();
  let staleRenders = 0;
  const h = setup({ configurePDF(pdf) {
    if (!pdf.body.includes('old')) return;
    const get = pdf.getPage.bind(pdf);
    let readCount = 0;
    pdf.getPage = async page => {
      if (++readCount !== 3) return get(page);
      started.resolve();
      await gate.promise;
      return { render() { staleRenders++; throw Error('stale page rendered'); } };
    };
  } });
  await h.app.ready;
  const { thumbnailsRows, thumbnailsToggle, pdfCanvas } = h.nodes;
  assert.ok(thumbnailsRows, 'thumbnail viewport is missing');
  await thumbnailsToggle.emit('click');
  await h.choose('old');
  await started.promise;
  await h.choose('short');
  const committed = pdfCanvas.firstChild;
  gate.resolve();
  await settlePanels();
  assert.equal(staleRenders, 0);
  assert.equal(pdfCanvas.firstChild, committed);
  assert.equal(h.documents[0].destroyed, true);
  assert.equal(findText(thumbnailsRows, '1').getAttribute('aria-current'), 'page');
  assert.equal(findText(thumbnailsRows, '2'), undefined);
  h.app.dispose();
});

test('bookmark labels are literal and internal destinations preserve page view and reload warnings', async () => {
  const calls = [];
  const h = setup({ server: true, configurePDF(pdf) {
    pdf.getOutline = async () => {
      calls.push('outline');
      return [
        { title: 'External', url: 'https://example.test/', dest: fit(3), items: [
          { title: '<Title>', dest: fit({ num: 10, gen: 0 }), items: [] },
          { title: 'Named', dest: 'second', items: [] },
        ] },
        { title: 'Action', action: 'Print', items: [{ title: 'Fourth', dest: fit(3), items: [] }] },
        { title: 'Missing', dest: 'unknown', items: [] },
        { title: 'Out of range', dest: fit(50), items: [] },
      ];
    };
    pdf.getDestination = async name => { calls.push(name); return name === 'second' ? fit(1) : null; };
    pdf.getPageIndex = async ref => { assert.deepEqual(ref, { num: 10, gen: 0 }); return 2; };
  } });
  await h.app.ready;
  const { bookmarksToggle, bookmarksList, bookmarksStatus, pageIndicator, zoomSelect, canvasContainer, reloadStatus } = h.nodes;
  assert.ok(bookmarksToggle, 'bookmark toggle is missing');
  await bookmarksToggle.emit('click'); await settlePanels();
  assert.deepEqual(calls, ['outline']);
  const literal = findText(bookmarksList, '<Title>');
  assert.ok(literal);
  assert.equal(literal.children.length, 0, 'title is a literal text node');
  assert.ok(literal.parentElement.parentElement.parentElement.textContent.includes('External'));
  assert.equal(findText(bookmarksList, 'External'), undefined);
  assert.equal(findText(bookmarksList, 'Action'), undefined);
  zoomSelect.value = '2.0'; await zoomSelect.emit('change');
  Object.assign(h.win, { scrollX: 12, scrollY: 173 });
  Object.assign(canvasContainer, { scrollLeft: 41, scrollTop: 52 });
  h.setServer('bad-render', 'failed');
  await h.key('r');
  const warning = reloadStatus.textContent;
  assert.match(warning, /Reload failed/);
  literal.focus();
  assert.equal((await h.key('Enter')).defaultPrevented, false);
  assert.equal((await h.key(' ')).defaultPrevented, false);
  await literal.emit('click');
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
  await h.key('p');
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  await findText(bookmarksList, 'Fourth').emit('click');
  assert.equal(pageIndicator.textContent, 'Page 4 / 4');
  await findText(bookmarksList, 'Named').emit('click');
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  for (const title of ['Missing', 'Out of range']) {
    await findText(bookmarksList, title).emit('click');
    assert.match(bookmarksStatus.textContent, /unavailable/i);
    assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  }
  assert.equal(reloadStatus.textContent, warning);
  assert.equal(zoomSelect.value, '2.0');
  assert.deepEqual([h.win.scrollX, h.win.scrollY, canvasContainer.scrollLeft, canvasContainer.scrollTop], [12, 173, 41, 52]);
  assert.equal(findText(bookmarksList, '<Title>'), literal);
  h.setServer('fixed', 'v3'); await h.key('r'); await settlePanels();
  assert.equal(calls.filter(call => call === 'outline').length, 2);
  assert.notEqual(findText(bookmarksList, '<Title>'), literal);
  h.app.dispose();
});

test('bookmark retry and latest activation ignore stale outline work and destination errors', async () => {
  const old = deferred(), closing = deferred(), disposing = deferred();
  let outlineRequests = 0;
  const h = setup({ configurePDF(pdf) {
    pdf.getOutline = async () => {
      if (!outlineRequests++) throw Error('outline unreadable');
      return [
        { title: 'Old', dest: 'old', items: [] },
        { title: 'Fast', dest: fit(2), items: [] },
        { title: 'Closing', dest: 'closing', items: [] },
        { title: 'Disposing', dest: 'disposing', items: [] },
      ];
    };
    pdf.getDestination = name => ({ old, closing, disposing })[name].promise;
  } });
  await h.app.ready; await h.choose();
  const { bookmarksToggle, bookmarksList, bookmarksStatus, pageIndicator, reloadStatus } = h.nodes;
  assert.ok(bookmarksToggle, 'bookmark toggle is missing');
  await bookmarksToggle.emit('click'); await settlePanels();
  assert.match(bookmarksStatus.textContent, /outline unreadable/);
  await bookmarksToggle.emit('click');
  await bookmarksToggle.emit('click'); await settlePanels();
  const activate = title => findText(bookmarksList, title).emit('click');
  const pending = activate('Old');
  await activate('Fast');
  old.resolve(fit(1)); await pending;
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
  const closed = activate('Closing');
  await bookmarksToggle.emit('click');
  closing.reject(Error('stale destination')); await closed;
  assert.doesNotMatch(bookmarksStatus.textContent, /stale destination/);
  assert.equal(reloadStatus.textContent, '');
  await bookmarksToggle.emit('click'); await settlePanels();
  assert.equal(outlineRequests, 2);
  const retired = activate('Disposing');
  h.app.dispose();
  disposing.resolve(fit(0)); await retired;
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
});

test('closing thumbnails during a render cancels it and leaves reopening and disposal usable', async () => {
  const begun = deferred(), pending = deferred();
  let renders = 0, cancels = 0;
  const h = setup({ configurePDF(pdf) {
    const get = pdf.getPage.bind(pdf);
    pdf.getPage = async page => {
      const result = await get(page);
      const mainRender = result.render;
      result.render = options => {
        if (options.transform) return mainRender(options);
        if (renders++ > 0) return { promise: Promise.resolve() };
        begun.resolve(options.canvasContext.canvas);
        return { promise: pending.promise,
          cancel() { cancels++; pending.reject(Error('cancelled')); } };
      };
      return result;
    };
  } });
  await h.app.ready; await h.choose();
  const { thumbnailsRows, thumbnailsToggle, pdfCanvas } = h.nodes;
  assert.ok(thumbnailsRows, 'thumbnail viewport is missing');
  const committed = pdfCanvas.firstChild;
  await thumbnailsToggle.emit('click');
  const canvas = await begun.promise;
  await thumbnailsToggle.emit('click'); await settlePanels();
  assert.equal(cancels, 1);
  assert.equal(canvas.width, 0);
  assert.equal(thumbnailsRows.children.length, 0);
  assert.equal(pdfCanvas.firstChild, committed);
  await thumbnailsToggle.emit('click'); await settlePanels();
  assert.ok(findText(thumbnailsRows, '1'));
  h.app.dispose();
});

test('a thumbnail clicked while another document is being selected never jumps the replacement', async () => {
  const reading = deferred(), release = deferred();
  const h = setup(); await h.app.ready; await h.choose();
  const { thumbnailsRows, thumbnailsToggle, pageIndicator } = h.nodes;
  assert.ok(thumbnailsRows, 'thumbnail viewport is missing');
  await thumbnailsToggle.emit('click'); await settlePanels();
  const oldButton = findText(thumbnailsRows, '4');
  const choosing = h.app.controller.select({
    kind: 'handle', reloadable: true,
    async read() { reading.resolve(); await release.promise; return { bytes: bytes('replacement') }; },
  }, { retain: false });
  await reading.promise;
  const jumping = oldButton.emit('click');
  release.resolve();
  await Promise.all([choosing, jumping]);
  assert.equal(pageIndicator.textContent, 'Page 1 / 4');
  await h.key('PageDown');
  assert.equal(pageIndicator.textContent, 'Page 2 / 4');
  h.app.dispose();
});

test('thumbnail cleanup failures stay local, and cancelling a retired job cannot fail a new PDF', async () => {
  const started = deferred(), pending = deferred();
  const h = setup({ configurePDF(pdf) {
    const get = pdf.getPage.bind(pdf);
    pdf.getPage = async number => {
      const page = await get(number);
      const normalRender = page.render;
      page.cleanup = () => { throw Error('thumbnail cleanup failed'); };
      page.render = options => {
        if (options.transform || !pdf.body.includes('old')) return normalRender(options);
        started.resolve();
        return { promise: pending.promise,
          cancel() { throw Error('thumbnail cancellation failed'); } };
      };
      return page;
    };
  } });
  await h.app.ready; await h.choose('old');
  const { thumbnailsToggle, thumbnailsRows, reloadStatus } = h.nodes;
  await thumbnailsToggle.emit('click'); await started.promise;
  await h.choose('short');
  pending.reject(Error('retired render failed')); await settlePanels();
  assert.equal(h.app.controller.active.doc, h.documents.at(-1));
  assert.equal(h.documents.at(-1).destroyed, false);
  assert.equal(h.documents[0].destroyed, true);
  assert.equal(reloadStatus.textContent, '');
  const button = findText(thumbnailsRows, '1');
  assert.ok(button);
  assert.equal(button.children[0].tagName, 'CANVAS');
  h.app.dispose();
});

test('a late outline read cannot repopulate a closed or replaced panel', async () => {
  const started = deferred(), late = deferred();
  const h = setup({ configurePDF(pdf) {
    pdf.getOutline = async () => {
      if (pdf.body.includes('old')) { started.resolve(); return late.promise; }
      return [{ title: 'Replacement', dest: fit(0), items: [] }];
    };
  } });
  await h.app.ready; await h.choose('old');
  const { bookmarksToggle, bookmarksList, bookmarksStatus } = h.nodes;
  await bookmarksToggle.emit('click'); await started.promise;
  await bookmarksToggle.emit('click');
  await h.choose('short');
  await bookmarksToggle.emit('click'); await settlePanels();
  late.reject(Error('retired outline failed')); await settlePanels();
  assert.ok(findText(bookmarksList, 'Replacement'));
  assert.equal(bookmarksStatus.textContent, '');
  h.app.dispose();
});

test('nested bookmarks keep readable row sizing inside the narrowest column', async () => {
  const h = setup({ innerWidth: 350, configurePDF(pdf) {
    pdf.getOutline = async () => [{ title: 'Chapter', dest: null, items: [
      { title: 'Section', dest: null, items: [
        { title: 'A nested bookmark', dest: fit(2), items: [] },
      ] },
    ] }];
  } });
  await h.app.ready; await h.choose();
  const { bookmarksToggle, bookmarksList, navigationColumn, navigationResize, pageIndicator } = h.nodes;
  await bookmarksToggle.emit('click'); await settlePanels();
  for (let step = 0; step < 2; step++) await navigationResize.emit('keydown', { key: 'ArrowLeft' });
  assert.equal(navigationColumn.style.width, '10vw');

  // The fake DOM does not resolve CSS layout. Check the markup and sizing
  // rules that keep the indent from squeezing the deepest bookmark's row.
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<ul class="navigationList" id="bookmarksList"/);
  assert.match(html, /\.navigationList\s*\{[^}]*overflow:\s*auto/);
  assert.match(html, /#bookmarksList li\s*\{[^}]*min-inline-size:\s*12rem/,
    'each outline row needs its own readable width inside the scrolling list');

  const button = findText(bookmarksList, 'A nested bookmark');
  await button.emit('click');
  assert.equal(pageIndicator.textContent, 'Page 3 / 4');
  h.app.dispose();
});

const link = (rect, dest, extra = {}) => ({ annotationType: 2, rect, dest, ...extra });
const fitLink = page => [page - 1, { name: 'Fit' }];
function linksIn(node) {
  return node.children.flatMap(child => child.getAttribute('role') === 'link' ? [child] : linksIn(child));
}
function pointer(x, y, props = {}) {
  return { pointerId: 1, isPrimary: true, button: 0, detail: 1, clientX: x + 12, clientY: y + 22, ...props };
}
async function tap(target, x, y, props) {
  const point = pointer(x, y, props);
  await target.emit('pointerdown', { ...point, timeStamp: 100 });
  await target.emit('pointerup', { ...point, timeStamp: 120 });
  return target.emit('click', { ...point, timeStamp: 121 });
}

test('Read links use individual quads, native pointer handling, and keyboard activation', async () => {
  const h = setup({ annotations: ({ page }) => page !== 1 ? [] : [
    link([10, 340, 80, 390], fitLink(2), { quadPoints: new Float32Array([
      10, 390, 80, 390, 10, 380, 80, 380,
      10, 350, 80, 350, 10, 340, 80, 340,
    ]) }),
    link([100, 380, 150, 390], fitLink(3)),
    link([170, 380, 190, 390], fitLink(4), { annotationFlags: 2 }),
  ] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const { pageSurface, modeSelect } = h.nodes;
  const controls = linksIn(pageSurface);
  assert.equal(controls.length, 2);
  assert.equal(controls[0].type, 'button');
  assert.ok(controls[0].getAttribute('aria-label'));
  const text = pageSurface.children.find(child => child.className === 'textLayer').children[0];
  const a = pointer(30, 20), b = pointer(180, 20);
  await text.emit('pointerdown', a);
  await text.emit('pointerup', b);
  await text.emit('click', b);
  await tap(text, 30, 60); // The gap between the lines.
  await text.emit('pointerdown', a);
  const moving = await text.emit('pointermove', pointer(80, 20));
  await text.emit('pointermove', a);
  await text.emit('pointerup', a);
  await text.emit('click', a);
  assert.equal(moving.defaultPrevented, false);
  assert.equal(h.app.controller.active.page, 1);
  controls[1].focus();
  await controls[1].emit('click', { detail: 0 }); // Native Enter click.
  assert.equal(h.app.controller.active.page, 3);
  assert.equal(h.doc.activeElement, modeSelect);
  assert.deepEqual(modeSelect.focusOptions, { preventScroll: true });
});

test('one touch gesture follows only the last eligible overlapping link', async () => {
  const h = setup({ annotations: () => [
    link([10, 340, 80, 390], fitLink(2)), link([10, 340, 80, 390], fitLink(3)),
  ] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const { pdfCanvas } = h.nodes;
  const point = pointer(30, 20, { pointerType: 'touch' });
  await pdfCanvas.emit('pointerdown', { ...point, timeStamp: 100 });
  await pdfCanvas.emit('pointerup', { ...point, timeStamp: 120 });
  await h.nodes.canvasWrapper.emit('pointerleave', point); // Non-hover pointers can leave before click.
  const first = pdfCanvas.dispatch('click', { ...point, timeStamp: 130 });
  const duplicate = pdfCanvas.dispatch('click', { ...point, timeStamp: 131 });
  await Promise.all([first.finished, duplicate.finished]);
  assert.equal(h.app.controller.active.page, 3);
  assert.equal(h.renders.length, 2);
});

function setupLinkScroll(h) {
  const { canvasContainer, pdfCanvas } = h.nodes;
  Object.assign(h.win, { scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 200 });
  h.doc.documentElement = { scrollWidth: 1200, scrollHeight: 1000 };
  Object.assign(canvasContainer, { clientLeft: 0, clientTop: 0, clientWidth: 160, clientHeight: 720,
    scrollWidth: 620, scrollHeight: 720,
    getBoundingClientRect: () => ({ left: 12, top: 22 - h.win.scrollY }),
  });
  pdfCanvas.getBoundingClientRect = () => ({
    left: 10 - canvasContainer.scrollLeft, top: 20 - h.win.scrollY,
  });
}

for (const dpr of [1, 2]) {
  test(`internal XYZ uses the cropped CSS viewport at DPR ${dpr} and does not persist its scroll`, async () => {
    const h = setup({ dpr, annotations: () => [link([10, 280, 90, 318],
      [0, { name: 'XYZ' }, 40, 270, 7])],
    configurePDF(pdf) {
      const getPage = pdf.getPage.bind(pdf);
      pdf.getPage = async page => {
        const result = await getPage(page);
        result.getViewport = ({ scale }) => ({ scale, width: 200 * scale, height: 300 * scale, userUnit: 1,
          convertToViewportPoint: (x, y) => [(x - 10) * scale, (320 - y) * scale],
          convertToPdfPoint: (x, y) => [10 + x / scale, 320 - y / scale],
        });
        return result;
      };
    } });
    setupLinkScroll(h);
    h.nodes.zoomSelect.value = '2.0';
    await h.nodes.zoomSelect.emit('change');
    await h.choose();
    await h.setMode('read');
    await flush();
    await linksIn(h.nodes.pageSurface)[0]?.emit('click', { detail: 0 });
    assert.equal(h.nodes.canvasContainer.scrollLeft, 60);
    assert.equal(h.win.scrollY, 100);
    assert.equal(h.app.controller.active.scale, 2);
    assert.equal(h.nodes.pdfCanvas.firstChild.width, 400 * dpr);
    h.nodes.canvasContainer.scrollLeft = 41;
    h.win.scrollY = 70;
    await h.nodes.nextPage.emit('click');
    assert.equal(h.nodes.canvasContainer.scrollLeft, 41);
    assert.equal(h.win.scrollY, 70);
  });
}

test('page selection, touch cancellation, and long presses suppress only their own Read gestures', async () => {
  const h = setup({ annotations: () => [link([10, 340, 80, 390], fitLink(2))] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const layer = h.nodes.pageSurface.children.find(child => child.className === 'textLayer');
  const text = layer.children[0];
  const point = pointer(30, 20, { pointerType: 'touch' });
  const chrome = h.nodes.modeSelect;
  let selected = text;
  h.doc.getSelection = () => ({ rangeCount: 1, isCollapsed: false, anchorNode: selected, focusNode: selected,
    getRangeAt: () => ({ intersectsNode: target => target.contains(selected) }), removeRange() {},
  });
  await tap(text, 30, 20, point);
  selected = chrome;
  await text.emit('pointerdown', { ...point, timeStamp: 100 });
  await text.emit('pointerup', { ...point, timeStamp: 700 });
  await text.emit('click', { ...point, timeStamp: 701 });
  await text.emit('pointerdown', { ...point, timeStamp: 800 });
  await text.emit('pointercancel', { ...point, timeStamp: 810 });
  await text.emit('pointerup', { ...point, timeStamp: 820 });
  await text.emit('click', { ...point, timeStamp: 821 });
  await text.emit('pointerdown', { ...point, timeStamp: 900 });
  const pair = [touch(7, text, 30, 20), touch(19, text, 70, 20)];
  await sendTouch(text, 'touchstart', pair, pair);
  await sendTouch(text, 'touchend', [], pair);
  await text.emit('pointerup', { ...point, timeStamp: 920 });
  await text.emit('click', { ...point, timeStamp: 921 });
  assert.equal(h.app.controller.active.page, 1);
  await tap(text, 30, 20, point);
  assert.equal(h.app.controller.active.page, 2);
});

test('link extraction is lazy and a failed read leaves the committed text available', async () => {
  let attempts = 0;
  const h = setup({ annotations() { attempts++; throw Error('link extraction failed'); } });
  await h.setMode('coordinates');
  await h.choose();
  assert.equal(attempts, 0);
  await h.setMode('read');
  await flush();
  assert.equal(attempts, 1);
  assert.match(h.nodes.pageSurface.textContent, /local-good.*page 1/s);
  assert.equal(linksIn(h.nodes.pageSurface).length, 0);
  assert.equal(h.nodes.reloadStatus.textContent, '');
});

test('successful and failed reloads change link ownership only on a successful commit', async () => {
  const h = setup({ server: true,
    annotations: ({ body }) => [link([10, 340, 80, 390], fitLink(body.includes('replacement') ? 3 : 2)),
      link([120, 340, 180, 390], 'broken')],
    configurePDF(pdf) { pdf.getDestination = async () => null; },
  });
  await h.app.ready;
  await h.setMode('read');
  await flush();
  const original = linksIn(h.nodes.pageSurface);
  const pdf = h.app.controller.active.doc;
  h.setServer('bad-render', 'v2');
  assert.equal(await h.app.controller.reload(), false);
  assert.equal(h.app.controller.active.doc, pdf);
  assert.deepEqual(linksIn(h.nodes.pageSurface), original);
  await original[1]?.emit('click', { detail: 0 });
  assert.match(h.nodes.linkStatus?.textContent || '', /destination/i);
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  await original[0]?.emit('click', { detail: 0 });
  assert.equal(h.app.controller.active.page, 2);
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  h.setServer('replacement', 'v3');
  assert.equal(await h.app.controller.reload(), true);
  await flush();
  assert.notEqual(h.app.controller.active.doc, pdf);
  assert.ok(original.every(control => !control.isConnected));
  await original[0]?.emit('click', { detail: 0 });
  assert.equal(h.app.controller.active.page, 2);
  await linksIn(h.nodes.pageSurface)[0]?.emit('click', { detail: 0 });
  assert.equal(h.app.controller.active.page, 3);
});

test('nonfinite and degenerate internal destinations leave the committed view unchanged', async () => {
  const h = setup({ annotations: () => [
    link([10, 340, 80, 390], [3, { name: 'XYZ' }, Infinity, 340, null]),
    link([120, 340, 180, 390], [3, { name: 'FitR' }, 20, 30, 20, 40]),
  ] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const controls = linksIn(h.nodes.pageSurface);
  assert.equal(controls.length, 2);
  const { canvasContainer } = h.nodes;
  canvasContainer.scrollLeft = 33;
  h.win.scrollY = 80;
  for (const button of controls) {
    await button.emit('click', { detail: 0 });
    assert.equal(h.app.controller.active.page, 1);
    assert.equal(canvasContainer.scrollLeft, 33);
    assert.equal(h.win.scrollY, 80);
    assert.match(h.nodes.linkStatus.textContent, /destination/i);
  }
});

for (const delay of ['resolution', 'render']) {
  for (const newer of ['toolbar', 'keyboard', 'panel', 'link']) {
    test(`a newer ${newer} choice wins over a slow internal link ${delay}`, async () => {
      const pending = deferred();
      let stageStarted = false;
      const h = setup({
        annotations: () => [
          link([10, 340, 80, 390], delay === 'resolution' ? 'slow' : fitLink(4)),
          link([120, 340, 180, 390], fitLink(2)),
        ],
        configurePDF(pdf) {
          pdf.getDestination = async () => { stageStarted = true; return pending.promise; };
          pdf.getOutline = async () => [{ title: 'Third', dest: fitLink(3), items: [] }];
          const getPage = pdf.getPage.bind(pdf);
          pdf.getPage = async page => {
            const result = await getPage(page);
            if (delay === 'render' && page === 4) {
              result.render = () => { stageStarted = true; return { promise: pending.promise }; };
            }
            return result;
          };
        },
      });
      await h.choose();
      await h.setMode('read');
      await h.nodes.bookmarksToggle.emit('click');
      await settlePanels();
      const controls = linksIn(h.nodes.pageSurface);
      const stale = controls[0].dispatch('click', { detail: 0 });
      await flush();
      assert.ok(stageStarted);
      let winner;
      switch (newer) {
        case 'toolbar': winner = h.nodes.nextPage.emit('click'); break;
        case 'keyboard': winner = h.key('n'); break;
        case 'panel': winner = h.nodes.bookmarksList.children[0].children[0].emit('click'); break;
        case 'link': winner = controls[1].emit('click', { detail: 0 }); break;
      }
      await flush();
      pending.resolve(fitLink(4));
      await Promise.all([stale.finished, winner]);
      assert.equal(h.app.controller.active.page, newer === 'panel' ? 3 : 2);
      assert.equal(h.nodes.linkStatus.textContent, '');
    });
  }
}

test('late annotation work belongs to its committed mode and PDF page', async () => {
  const old = deferred();
  const h = setup({ annotations: ({ body }) => body.includes('old') ? old.promise :
    [link([10, 340, 80, 390], fitLink(3))] });
  await h.choose('old');
  await h.setMode('read');
  await flush();
  await h.setMode('coordinates');
  await h.choose('new');
  await h.setMode('read');
  await flush();
  const [current] = linksIn(h.nodes.pageSurface);
  old.resolve([link([10, 340, 80, 390], fitLink(2))]);
  await flush();
  assert.deepEqual(linksIn(h.nodes.pageSurface), [current]);
  await current.emit('click', { detail: 0 });
  assert.equal(h.app.controller.active.page, 3);
});

test('FitR keeps a visible rectangle in view and aligns an oversized rectangle at its displayed top-left', async () => {
  const h = setup({ annotations: () => [
    link([10, 340, 80, 390], [0, { name: 'FitR' }, 40, 310, 60, 340]),
    link([100, 340, 160, 390], [0, { name: 'FitR' }, 160, 50, 295, 310]),
  ] });
  setupLinkScroll(h);
  await h.choose();
  await h.setMode('read');
  await flush();
  await linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
  assert.equal(h.nodes.canvasContainer.scrollLeft, 0);
  assert.equal(h.win.scrollY, 0);
  await linksIn(h.nodes.pageSurface)[1].emit('click', { detail: 0 });
  assert.equal(h.nodes.canvasContainer.scrollLeft, 240);
  assert.equal(h.win.scrollY, 157);
});

test('link scrolling is clamped to both actual scroll ranges', async () => {
  const h = setup({ annotations: () => [link([10, 340, 80, 390], [3, { name: 'XYZ' }, 999, -999, null])] });
  setupLinkScroll(h);
  await h.choose();
  await h.setMode('read');
  await flush();
  await linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
  assert.equal(h.app.controller.active.page, 4);
  assert.equal(h.nodes.canvasContainer.scrollLeft, 460);
  assert.equal(h.win.scrollY, 800);
});

test('a rectangle wider than the visible viewport aligns both axes at its top-left', async () => {
  const h = setup({ annotations: () => [
    link([10, 340, 80, 390], [0, { name: 'FitR' }, 160, 300, 295, 330]),
  ] });
  setupLinkScroll(h);
  await h.choose();
  await h.setMode('read');
  await flush();
  await linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
  assert.equal(h.nodes.canvasContainer.scrollLeft, 240);
  assert.equal(h.win.scrollY, 105);
});

test('unfinished pointer activation retires across a mode change', async () => {
  const h = setup({ annotations: () => [link([10, 340, 80, 390], fitLink(2))] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const { pdfCanvas } = h.nodes;
  await pdfCanvas.emit('pointerdown', pointer(30, 20));
  await h.setMode('coordinates');
  await h.setMode('read');
  await flush();
  await pdfCanvas.emit('pointerup', pointer(30, 20));
  await pdfCanvas.emit('click', pointer(30, 20));
  await tap(pdfCanvas, 30, 20, { ctrlKey: true });
  await tap(pdfCanvas, 30, 20, { shiftKey: true });
  await tap(pdfCanvas, 30, 20, { button: 1 });
  assert.equal(h.app.controller.active.page, 1);
  assert.deepEqual(h.copied, []);
});

test('a Read pointer gesture cannot write coordinates when its mode changes before the click', async () => {
  const h = setup({ annotations: () => [link([10, 340, 80, 390], fitLink(2))] });
  await h.choose();
  await h.setMode('read');
  await flush();
  const { pdfCanvas } = h.nodes;
  const point = pointer(30, 20);
  await pdfCanvas.emit('pointerdown', point);
  await h.setMode('coordinates');
  await pdfCanvas.emit('pointerup', point);
  await pdfCanvas.emit('click', point);
  assert.deepEqual(h.copied, []);
  await tap(pdfCanvas, 30, 20);
  assert.equal(h.copied.length, 1);
});

for (const [name, clientTop, destination] of [
  ['XYZ below the viewport', 250, [0, { name: 'XYZ' }, 40, 350, null]],
  ['oversized FitR below the viewport', 250, [0, { name: 'FitR' }, 40, 165, 250, 350]],
  ['oversized FitR clipped by the viewport', 195, [0, { name: 'FitR' }, 40, 165, 250, 350]],
]) {
  test(`window scrolling reveals ${name}`, async () => {
    const h = setup({ annotations: () => [link([10, 340, 80, 390], destination)] });
    setupLinkScroll(h);
    const { canvasContainer, pdfCanvas } = h.nodes;
    canvasContainer.getBoundingClientRect = () => ({ left: 12, top: clientTop - h.win.scrollY });
    pdfCanvas.getBoundingClientRect = () => ({
      left: 10 - canvasContainer.scrollLeft, top: clientTop + 10 - h.win.scrollY,
    });
    h.nodes.zoomSelect.value = '2.0';
    await h.nodes.zoomSelect.emit('change');
    await h.choose();
    await h.setMode('read');
    await flush();
    await linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
    assert.equal(canvasContainer.scrollTop, 0);
    assert.equal(canvasContainer.scrollLeft, 80);
    assert.equal(pdfCanvas.getBoundingClientRect().top + pdfCanvas.clientTop + 100, 0);
  });
}

for (const change of ['mode round trip', 'page commit']) {
  test(`a Coordinates press cannot copy after a ${change}`, async () => {
    const h = setup();
    await h.setMode('coordinates');
    await h.choose();
    const { pdfCanvas } = h.nodes;
    const point = pointer(30, 20);
    await pdfCanvas.emit('pointerdown', point);
    if (change === 'mode round trip') {
      await h.setMode('read');
      await h.setMode('coordinates');
    } else {
      await h.nodes.nextPage.emit('click');
    }
    await pdfCanvas.emit('pointerup', point);
    await pdfCanvas.emit('click', point);
    assert.deepEqual(h.copied, []);
    await tap(pdfCanvas, 30, 20);
    assert.equal(h.copied.length, 1);
  });
}

const externalUrl = 'https://example.invalid/a%20b?paper=one&view=full#methods';
const externalAnnotation = link([10, 340, 80, 390], undefined, {
  url: 'HTTPS://EXAMPLE.INVALID:443/a b?paper=one&view=full#methods',
  unsafeUrl: 'HTTPS://EXAMPLE.INVALID:443/a b?paper=one&view=full#methods',
});

async function externalLinkViewer(options = {}) {
  const h = setup({ annotations: () => [externalAnnotation], ...options });
  await h.app.ready;
  if (!options.server) await h.choose();
  await h.setMode('read');
  await flush();
  return h;
}

async function showExternalLink(h) {
  const [invoker] = linksIn(h.nodes.pageSurface);
  assert.ok(invoker, 'a validated web annotation should have a focusable link control');
  invoker.focus();
  await invoker.emit('click', { detail: 0, button: 0 });
  assert.equal(h.nodes.externalLinkDialog?.open, true);
  return invoker;
}

test('a Read pointer click shows the canonical external URL with Cancel focused and no side effects', async () => {
  const h = await externalLinkViewer();
  await tap(h.nodes.canvasWrapper, 30, 30);
  const { externalLinkDialog, externalLinkTitle, externalLinkUrl, externalLinkCancel, pageSurface } = h.nodes;
  assert.equal(externalLinkDialog?.open, true);
  assert.equal(externalLinkDialog.tagName, 'DIALOG');
  assert.equal(externalLinkDialog.getAttribute('aria-labelledby'), externalLinkTitle.id);
  assert.equal(externalLinkDialog.getAttribute('aria-describedby'), externalLinkUrl.id);
  assert.equal(externalLinkUrl.textContent, externalUrl);
  assert.equal(externalLinkUrl.children.length, 0);
  assert.equal(h.doc.activeElement, externalLinkCancel);
  const [control] = linksIn(pageSurface);
  assert.equal(control.tagName, 'BUTTON');
  assert.equal(control.getAttribute('href'), null);
  assert.equal(control.getAttribute('formaction'), null);
  assert.equal(control.getAttribute('ping'), null);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.copied, []);
  assert.equal(h.requests.some(({ url }) => url === externalUrl), false);
});

test('secondary and modified clicks and the context menu cannot bypass the modal', async () => {
  const h = await externalLinkViewer();
  const [invoker] = linksIn(h.nodes.pageSurface);
  assert.ok(invoker);
  const target = h.nodes.canvasWrapper;
  await tap(target, 30, 30, { button: 1 });
  await tap(target, 30, 30, { button: 2 });
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    await tap(target, 30, 30, { [modifier]: true });
    await invoker.emit('click', { detail: 0, button: 0, [modifier]: true });
  }
  await invoker.emit('click', { detail: 0, button: 1 });
  await invoker.emit('contextmenu', { button: 2 });
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.copied, []);
  assert.equal(h.requests.some(({ url }) => url === externalUrl), false);
});

test('rejected external destinations cannot become controls, navigate or trigger a request', async () => {
  const h = await externalLinkViewer({ annotations: () => [
    ...['mailto:a@b.invalid', 'javascript:void(0)', 'ftp://example.invalid/', 'file:///local.pdf',
      'relative.pdf', '/local.pdf', '//example.invalid/', 'https://', 'https://[invalid]/', 'http:local.pdf',
      ['https://example.invalid/']]
      .map(url => ({ ...externalAnnotation, url })),
    { ...externalAnnotation, url: undefined, unsafeUrl: externalUrl },
    { ...externalAnnotation, annotationType: 1 },
    { ...externalAnnotation, dest: fitLink(2) },
    { ...externalAnnotation, action: 'NextPage' },
    { ...externalAnnotation, resetForm: {} },
    { ...externalAnnotation, setOCGState: {} },
    { ...externalAnnotation, attachment: {} },
    link([10, 340, 80, 390], fitLink(2), { attachment: {} }),
  ] });
  assert.equal(linksIn(h.nodes.pageSurface).length, 0);
  await tap(h.nodes.canvasWrapper, 30, 30);
  assert.equal(h.nodes.externalLinkDialog?.open, false);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.copied, []);
  assert.deepEqual(h.requests.map(({ url }) => url), ['/api/source']);
  assert.equal(h.app.controller.active.page, 1);
});

test('Cancel restores the visible external link without opening a tab', async () => {
  const h = await externalLinkViewer();
  const invoker = await showExternalLink(h);
  await h.nodes.externalLinkCancel.emit('click');
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(h.doc.activeElement, invoker);
  assert.deepEqual(invoker.focusOptions, { preventScroll: true });
  assert.deepEqual(h.opened, []);
});

test('Escape dismisses an external link prompt and normal viewer keys leave an open prompt alone', async () => {
  const h = await externalLinkViewer();
  const invoker = await showExternalLink(h);
  const initialRequests = [...h.requests];
  for (const key of ['n', 'Home', 'End', 'PageDown', 'r', 'h', '+']) await h.key(key);
  assert.equal(h.app.controller.active.page, 1);
  assert.equal(h.nodes.zoomSelect.value, '1.5');
  assert.notEqual(h.nodes.helpOverlay.style.display, 'flex');
  assert.deepEqual(h.requests, initialRequests);
  assert.equal(h.nodes.externalLinkDialog.open, true);
  assert.equal((await h.key('Escape')).defaultPrevented, true);
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(h.doc.activeElement, invoker);
  assert.deepEqual(h.opened, []);
});

test('a native dialog cancel request dismisses the external link and restores focus', async () => {
  const h = await externalLinkViewer();
  const invoker = await showExternalLink(h);
  assert.equal((await h.nodes.externalLinkDialog.emit('cancel')).defaultPrevented, true);
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(h.doc.activeElement, invoker);
  assert.deepEqual(h.opened, []);
});

test('confirm opens the displayed URL synchronously in a separate isolated tab', async () => {
  const h = await externalLinkViewer();
  h.nodes.zoomSelect.value = '2.0';
  await h.nodes.zoomSelect.emit('change');
  await flush();
  const before = h.app.controller.active;
  const invoker = await showExternalLink(h);
  const { externalLinkOpen, externalLinkDialog, externalLinkUrl } = h.nodes;
  const { finished } = externalLinkOpen.dispatch('click');
  assert.equal(externalLinkUrl.textContent, '');
  assert.deepEqual(h.opened, [[externalUrl, '_blank', 'noopener,noreferrer']]);
  await finished;
  assert.equal(externalLinkDialog.open, false);
  assert.equal(h.doc.activeElement, invoker);
  assert.equal(h.app.controller.active, before);
  assert.equal(h.nodes.zoomSelect.value, '2.0');
  assert.deepEqual(h.copied, []);
});

test('double confirmation consumes the external link only once', async () => {
  const h = await externalLinkViewer();
  await showExternalLink(h);
  const confirm = h.nodes.externalLinkOpen;
  const first = confirm.dispatch('click');
  const second = confirm.dispatch('click');
  await Promise.all([first.finished, second.finished]);
  assert.deepEqual(h.opened, [[externalUrl, '_blank', 'noopener,noreferrer']]);
});

test('changing modes invalidates a pending external link and restores focus to Mode', async () => {
  const h = await externalLinkViewer();
  const invoker = await showExternalLink(h);
  await h.setMode('coordinates');
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(invoker.isConnected, false);
  assert.equal(h.doc.activeElement, h.nodes.modeSelect);
  await h.nodes.externalLinkOpen.emit('click');
  assert.deepEqual(h.opened, []);
  assert.equal(h.requests.some(({ url }) => url === externalUrl), false);
});

test('failed replacement retains external confirmation while successful publication invalidates it', async () => {
  const h = await externalLinkViewer({ server: true });
  const invoker = await showExternalLink(h);
  h.setServer('bad-render', 'v2');
  assert.equal(await h.app.controller.reload(), false);
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  assert.equal(h.nodes.externalLinkDialog.open, true);
  assert.equal(h.nodes.externalLinkUrl.textContent, externalUrl);
  assert.equal(invoker.isConnected, true);
  h.setServer('replacement', 'v3');
  assert.equal(await h.app.controller.reload(), true);
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(invoker.isConnected, false);
  assert.equal(h.doc.activeElement, h.nodes.modeSelect);
  await h.nodes.externalLinkOpen.emit('click');
  await invoker.emit('click', { detail: 0, button: 0 });
  assert.deepEqual(h.opened, []);
  assert.equal(h.requests.some(({ url }) => url === externalUrl), false);
});

test('disposal closes and invalidates an external confirmation', async () => {
  const h = await externalLinkViewer();
  const invoker = await showExternalLink(h);
  h.app.dispose();
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(invoker.isConnected, false);
  assert.equal(h.doc.activeElement, h.nodes.modeSelect);
  await h.nodes.externalLinkOpen.emit('click');
  assert.deepEqual(h.opened, []);
  assert.equal(h.requests.some(({ url }) => url === externalUrl), false);
});

test('HTTP confirmation uses the normalized URL independently of unsafeUrl', async () => {
  const h = await externalLinkViewer({ annotations: () => [
    { ...externalAnnotation, url: 'http://example.invalid/resource', unsafeUrl: 'https://different.invalid/' },
  ] });
  await showExternalLink(h);
  assert.equal(h.nodes.externalLinkUrl.textContent, 'http://example.invalid/resource');
  await h.nodes.externalLinkOpen.emit('click');
  assert.deepEqual(h.opened, [['http://example.invalid/resource', '_blank', 'noopener,noreferrer']]);
});

test('publishing a different zoom retires an outstanding external confirmation', async () => {
  const h = await externalLinkViewer();
  await showExternalLink(h);
  h.nodes.zoomSelect.value = '2.0';
  await h.nodes.zoomSelect.emit('change');
  assert.equal(h.nodes.externalLinkDialog.open, false);
  assert.equal(h.doc.activeElement, h.nodes.modeSelect);
  assert.equal(h.app.controller.active.scale, 2);
  await h.nodes.externalLinkOpen.emit('click');
  assert.deepEqual(h.opened, []);
});

test('repair: raster is bounded while large CSS zoom and coordinate mapping are preserved', async () => {
  const h = setup({ dpr: 3 }); await h.app.ready;
  h.nodes.zoomSelect.value = '12.0';
  await h.nodes.zoomSelect.emit('change');
  await h.setMode('coordinates');
  await h.choose();
  const { canvas, width, height } = h.app.controller.active;
  assert.equal(width, 3600);
  assert.equal(height, 4800);
  assert.ok(canvas.width <= 4096 && canvas.height <= 4096);
  assert.ok(canvas.width * canvas.height <= 8388608);
  assert.equal(h.nodes.pdfCanvas.firstChild === canvas, true);
  assert.equal(h.nodes.overlayCanvas.tagName, 'DIV');
  await h.nodes.pdfCanvas.emit('click', { clientX: 876, clientY: 886 });
  assert.equal(h.copied.at(-1), '(2.54cm,2.54cm)');
  h.app.dispose();
});

test('repair: successfully prepared canvases publish without drawing into the current surface', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  const before = h.app.controller.active.canvas;
  h.nodes.pdfCanvas.context.drawImage = () => { throw Error('visible copy failed'); };
  await h.nodes.nextPage.emit('click');
  assert.equal(h.app.controller.active.page, 2);
  assert.equal(h.nodes.pdfCanvas.firstChild === h.app.controller.active.canvas, true);
  assert.equal(before.width, 0);
  h.app.dispose();
});

test('repair: boundary page and zoom commands retain the current Read text and bitmap', async () => {
  const h = setup(); await h.app.ready; await h.choose('short');
  h.nodes.zoomSelect.value = '12.0';
  await h.nodes.zoomSelect.emit('change');
  await h.setMode('read'); await flush();
  const count = h.renders.length, text = h.nodes.pageSurface.firstChild;
  await h.nodes.prevPage.emit('click'); await h.nodes.nextPage.emit('click'); await h.key('+');
  assert.equal(h.renders.length, count);
  assert.equal(h.nodes.pageSurface.firstChild === text, true);
  h.app.dispose();
});

for (const delay of ['resolution', 'render']) {
  test(`repair: accepted external prompt supersedes internal link ${delay}`, async () => {
    const pending = deferred();
    const h = setup({
      annotations: () => [link([10, 340, 80, 390], delay === 'resolution' ? 'slow' : fitLink(3)),
        { ...externalAnnotation, rect: [100, 340, 180, 390] }],
      configurePDF(pdf) {
        pdf.getDestination = () => pending.promise;
        const getPage = pdf.getPage.bind(pdf);
        pdf.getPage = async page => {
          const result = await getPage(page);
          if (delay === 'render' && page === 3) result.render = () => ({ promise: pending.promise });
          return result;
        };
      },
    });
    await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
    const [internal, external] = linksIn(h.nodes.pageSurface);
    const jump = internal.emit('click', { detail: 0 });
    await flush();
    await external.emit('click', { detail: 0 });
    pending.resolve(fitLink(3));
    await jump;
    assert.equal(h.app.controller.active.page, 1);
    assert.equal(h.nodes.externalLinkDialog.open, true);
    h.app.dispose();
  });
}

test('repair: link visual cues retain authored annotation borders', async () => {
  const h = setup({ annotations: () => [
    link([10, 340, 80, 390], fitLink(2), { borderStyle: { width: 2, style: 5 }, borderColor: new Uint8ClampedArray([32, 64, 128]) }),
    link([90, 340, 150, 390], fitLink(2), { borderStyle: { width: 1, style: 2 }, borderColor: [60, 10, 30] }),
  ] });
  await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const [underline, dashed] = linksIn(h.nodes.pageSurface);
  assert.equal(underline.firstChild.style.borderBottom, '3px solid rgb(32, 64, 128)');
  assert.equal(dashed.firstChild.style.border, '1.5px dashed rgb(60, 10, 30)');
  h.app.dispose();
});

test('repair: Read does not capture extended word selection modifiers', async () => {
  const h = setup(); await h.app.ready; await h.choose(); await h.setMode('read');
  for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) {
    assert.equal((await h.key(key, { ctrlKey: true, shiftKey: true })).defaultPrevented, false);
  }
  assert.equal(h.app.controller.active.page, 1);
  assert.equal((await h.key('ArrowRight', { ctrlKey: true })).defaultPrevented, true);
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('repair: Help is modal, keeps viewer shortcuts inactive, and restores focus', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  h.nodes.helpBtn.focus();
  await h.nodes.helpBtn.emit('click');
  assert.equal(h.nodes.helpOverlay.tagName, 'DIALOG');
  assert.equal(h.nodes.helpOverlay.open, true);
  assert.equal(h.doc.activeElement?.id, 'closeHelp');
  await h.key('n');
  assert.equal(h.app.controller.active.page, 1);
  await h.key('Escape');
  assert.equal(h.nodes.helpOverlay.open, false);
  assert.equal(h.doc.activeElement?.id, 'helpBtn');
  h.app.dispose();
});

test('repair: canceling the native chooser does not displace pending server discovery', async () => {
  const pending = deferred();
  const h = setup({ server: true, metadata: () => pending.promise,
    picker: async () => { throw Object.assign(Error('cancelled'), { name: 'AbortError' }); } });
  await h.nodes.openFile.emit('click');
  pending.resolve({ available: true, ready: true, version: 'v1' });
  await h.app.ready;
  assert.equal(h.app.controller.source?.kind, 'server');
  assert.equal(h.pdfRequests().length, 1);
  h.app.dispose();
});

test('repair: repeated corrupt-version metadata backs off but a new version jumps the queue', async () => {
  const h = setup({ server: true }); await h.app.ready;
  h.setServer('bad-render', 'v2');
  await h.tick(); await h.tick(); await h.tick();
  assert.equal(h.pdfRequests().length, 2);
  assert.match(h.nodes.reloadStatus.textContent, /Reload failed/);
  h.setServer('valid', 'v3');
  await h.tick();
  assert.equal(h.app.controller.version, 'v3');
  assert.equal(h.pdfRequests().length, 3);
  h.app.dispose();
});

test('Read hover uses the hand cursor only on actionable parts of the current page', async () => {
  const h = setup({ annotations: ({ page }) => page !== 1 ? [] : [
    link([10, 340, 80, 390], fitLink(2), { quadPoints: new Float32Array([
      10, 390, 80, 390, 10, 380, 80, 380,
      10, 350, 80, 350, 10, 340, 80, 340,
    ]) }),
    { ...externalAnnotation, rect: [100, 380, 150, 390] },
  ] });
  await h.app.ready; await h.setMode('coordinates');
  await h.choose();
  const wrapper = h.nodes.canvasWrapper;
  const hasHand = () => wrapper.getAttribute('data-link-hover') !== null;
  const hover = (x, y, pointerType = 'mouse') =>
    wrapper.emit('pointermove', pointer(x, y, { pointerType }));

  await hover(30, 20);
  assert.equal(hasHand(), false, 'Coordinates still measures link positions');
  await h.setMode('read'); await flush();
  assert.equal((await hover(30, 20)).defaultPrevented, false);
  assert.equal(hasHand(), true);
  await hover(30, 60);
  assert.equal(hasHand(), false, 'the gap between link quads is inert');
  await hover(180, 20);
  assert.equal(hasHand(), true, 'external links use the same cursor');
  await hover(180, 20, 'touch');
  assert.equal(hasHand(), false);
  await hover(180, 20);
  await wrapper.emit('pointerleave');
  assert.equal(hasHand(), false);
  await hover(30, 20);
  await h.setMode('coordinates');
  assert.equal(hasHand(), false, 'switching modes clears the cursor');
  await h.setMode('read'); await flush();
  await hover(30, 20);
  await h.key('n');
  assert.equal(hasHand(), false, 'a page commit clears old link hover');
  h.app.dispose();
});

test('page number form jumps by submit and reports invalid values without navigation', async () => {
  const h = setup(); await h.app.ready;
  const { pageJump, pageNumber, goPage, pageTotal, pageJumpStatus } = h.nodes;
  assert.ok(pageJump && pageNumber && goPage, 'page number form missing');
  assert.equal(pageNumber.disabled, true);
  assert.equal(goPage.disabled, true);
  await h.choose();
  assert.equal(pageNumber.value, '1');
  assert.equal(pageTotal.textContent, '/ 4');
  assert.equal(pageNumber.disabled, false);
  pageNumber.focus();
  pageNumber.value = '3';
  assert.equal((await pageJump.emit('submit')).defaultPrevented, true);
  assert.equal(h.doc.activeElement?.id, 'goPage');
  assert.equal(h.app.controller.active.page, 3);
  assert.equal(pageNumber.value, '3');
  for (const invalid of ['', '0', '5', '2.5', 'Infinity']) {
    pageNumber.value = invalid;
    await pageJump.emit('submit');
    assert.equal(h.app.controller.active.page, 3);
    assert.equal(pageNumber.getAttribute('aria-invalid'), 'true');
    assert.match(pageJumpStatus.textContent, /1.*4/);
  }
  pageNumber.value = '2';
  await pageJump.emit('submit');
  assert.equal(h.app.controller.active.page, 2);
  assert.equal(pageNumber.getAttribute('aria-invalid'), null);
  h.app.dispose();
});

test('B/F restore page, zoom and both scroll owners and a new jump clears F', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  const { canvasContainer, zoomSelect } = h.nodes;
  const move = (x, y, containerX, containerY) => {
    Object.assign(h.win, { scrollX: x, scrollY: y });
    Object.assign(canvasContainer, { scrollLeft: containerX, scrollTop: containerY });
  };
  const scroll = () => [h.win.scrollX, h.win.scrollY, canvasContainer.scrollLeft, canvasContainer.scrollTop];
  move(40, 260, 25, 16);
  await h.key('n');
  zoomSelect.value = '2.0'; await zoomSelect.emit('change');
  move(70, 310, 35, 29);
  assert.equal((await h.key('b', { target: zoomSelect })).defaultPrevented, true);
  assert.equal(h.app.controller.active.page, 1);
  assert.equal(h.app.controller.active.scale, 1.5);
  assert.deepEqual(scroll(), [40, 260, 25, 16]);
  await h.key('f');
  assert.equal(h.app.controller.active.page, 2);
  assert.equal(h.app.controller.active.scale, 2);
  assert.deepEqual(scroll(), [70, 310, 35, 29]);
  await h.key('b');
  await h.key('End');
  assert.equal(h.app.controller.active.page, 4);
  assert.equal((await h.key('f')).defaultPrevented, false);
  assert.equal(h.app.controller.active.page, 4);
  h.app.dispose();
});

test('B/F restore a same-page reference and ignore editable fields', async () => {
  const h = setup({ annotations: () => [link([10, 340, 80, 390], [0, { name: 'XYZ' }, 40, 200, null])] });
  await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const origin = [h.win.scrollX, h.win.scrollY];
  await linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
  const destination = [h.win.scrollX, h.win.scrollY];
  assert.notDeepEqual(destination, origin);
  assert.equal(h.app.controller.active.page, 1);
  const field = h.nodes.pageNumber || new Element('', 'INPUT', 'text');
  assert.equal((await h.key('b', { target: field })).defaultPrevented, false);
  assert.deepEqual([h.win.scrollX, h.win.scrollY], destination);
  await h.key('b');
  assert.deepEqual([h.win.scrollX, h.win.scrollY], origin);
  await h.key('f');
  assert.deepEqual([h.win.scrollX, h.win.scrollY], destination);
  h.app.dispose();
});

test('B/F keep history through reload and discard it after a different PDF opens', async () => {
  const h = setup({ server: true }); await h.app.ready;
  await h.key('n');
  h.setServer('new-content', 'v2'); await h.key('r');
  await h.key('b');
  assert.equal(h.app.controller.active.page, 1);
  await h.key('f');
  assert.equal(h.app.controller.active.page, 2);
  await h.choose('other');
  assert.equal((await h.key('b')).defaultPrevented, false);
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('queued B/F follows a pending page turn using committed history', async () => {
  const h = setup(); await h.app.ready; await h.choose();
  const next = h.key('n');
  const back = h.key('b');
  const forward = h.key('f');
  await Promise.all([next, back, forward]);
  assert.equal(h.app.controller.active.page, 2);
  await h.key('b');
  assert.equal(h.app.controller.active.page, 1);
  h.app.dispose();
});

test('F with no forward view cannot cancel an internal link whose render is pending', async () => {
  const rendering = deferred();
  let started = false;
  const h = setup({ annotations: () => [link([10, 340, 80, 390], fitLink(2))],
    configurePDF(pdf) {
      const getPage = pdf.getPage.bind(pdf);
      pdf.getPage = async page => {
        const proxy = await getPage(page);
        if (page === 2) proxy.render = () => {
          started = true;
          return { promise: rendering.promise };
        };
        return proxy;
      };
    },
  });
  await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const linkClick = linksIn(h.nodes.pageSurface)[0].emit('click', { detail: 0 });
  await flush();
  assert.equal(started, true);
  const forward = h.key('f');
  rendering.resolve();
  await Promise.all([linkClick, forward]);
  assert.equal(h.app.controller.active.page, 2);
  h.app.dispose();
});

test('page number returns to the displayed page when the requested page cannot render', async () => {
  const h = setup({ configurePDF(pdf) {
    const getPage = pdf.getPage.bind(pdf);
    pdf.getPage = async page => {
      const proxy = await getPage(page);
      if (page === 2) proxy.render = () => ({ promise: Promise.reject(Error('page unavailable')) });
      return proxy;
    };
  } });
  await h.app.ready; await h.choose();
  h.nodes.pageNumber.value = '2';
  await h.nodes.pageJump.emit('submit');
  assert.equal(h.app.controller.active.page, 1);
  assert.equal(h.nodes.pageNumber.value, '1');
  assert.match(h.nodes.reloadStatus.textContent, /page unavailable/);
  h.app.dispose();
});

test('a same-source reread preserves a focused page-number draft', async () => {
  const h = setup({ server: true }); await h.app.ready;
  h.nodes.pageNumber.focus();
  h.nodes.pageNumber.value = '3';
  await h.nodes.pageNumber.emit('input');
  h.setServer('new-content', 'v2');
  await h.app.controller.reload();
  assert.equal(h.app.controller.active.page, 1);
  assert.equal(h.nodes.pageNumber.value, '3');
  await h.nodes.pageJump.emit('submit');
  assert.equal(h.app.controller.active.page, 3);
  h.app.dispose();
});

test('a queued page-number jump belongs to the source used to validate it', async () => {
  for (const replacement of ['other', 'bad-load']) {
    const h = setup(); await h.app.ready; await h.choose();
    const waiting = deferred();
    const selecting = h.app.controller.select({
      kind: 'snapshot', reloadable: false, async read() {
        await waiting.promise;
        return { bytes: bytes(replacement) };
      },
    });
    h.nodes.pageNumber.value = '4';
    const submit = h.nodes.pageJump.emit('submit');
    waiting.resolve();
    await Promise.all([selecting, submit]);
    const expected = replacement === 'other' ? 1 : 4;
    assert.equal(h.app.controller.active.page, expected);
    assert.equal(h.nodes.pageNumber.value, String(expected));
    h.app.dispose();
  }
});

test('B waiting for history cannot supersede a newer bookmark activation', async () => {
  const rendering = deferred();
  let started = false;
  const h = setup({ configurePDF(pdf) {
    pdf.getOutline = async () => [{ title: 'Last page', dest: fitLink(4) }];
    const getPage = pdf.getPage.bind(pdf);
    pdf.getPage = async page => {
      const proxy = await getPage(page);
      if (page === 2) proxy.render = () => {
        started = true;
        return { promise: rendering.promise };
      };
      return proxy;
    };
  } });
  await h.app.ready; await h.choose();
  await h.nodes.bookmarksToggle.emit('click'); await flush();
  const next = h.key('n');
  await flush();
  assert.equal(started, true);
  const back = h.key('b');
  const bookmark = h.nodes.bookmarksList.firstChild.firstChild.emit('click');
  await flush();
  rendering.resolve();
  await Promise.all([next, back, bookmark]);
  assert.equal(h.app.controller.active.page, 4);
  h.app.dispose();
});

test('Read hover updates when delayed annotations become clickable under a stationary pointer', async () => {
  const annotations = deferred();
  const h = setup({ annotations: () => annotations.promise });
  await h.app.ready; await h.choose(); await h.setMode('read'); await flush();
  const wrapper = h.nodes.canvasWrapper;
  await wrapper.emit('pointermove', pointer(30, 20, { pointerType: 'mouse' }));
  assert.equal(wrapper.hasAttribute('data-link-hover'), false);
  annotations.resolve([link([10, 340, 80, 390], fitLink(2))]);
  await flush();
  assert.equal(wrapper.hasAttribute('data-link-hover'), true);
  const surface = h.nodes.pdfCanvas;
  const initialRect = surface.getBoundingClientRect();
  surface.getBoundingClientRect = () => ({ ...initialRect, top: initialRect.top + 100 });
  await h.win.emit('scroll');
  assert.equal(wrapper.hasAttribute('data-link-hover'), false);
  surface.getBoundingClientRect = () => initialRect;
  await h.nodes.canvasContainer.emit('scroll');
  assert.equal(wrapper.hasAttribute('data-link-hover'), true);
  await wrapper.emit('pointerleave');
  assert.equal(wrapper.hasAttribute('data-link-hover'), false);
  h.app.dispose();
});


test('PDF.js resolves the worker from its own module without duplicating the directory', async () => {
  const h = setup(); await h.app.ready;
  try {
    const pdfModule = new URL('../pdfjs/pdf.mjs', import.meta.url);
    assert.equal(new URL(h.workerSrc, pdfModule).href, new URL('../pdfjs-worker.mjs', pdfModule).href);
  } finally {
    h.app.dispose();
  }
});

test('viewer installs the URL parser before opening a PDF in an older runtime', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(URL, 'parse');
  delete URL.parse;
  const h = setup();
  try {
    await h.app.ready;
    assert.equal(URL.parse('/link', 'https://example.invalid/').href, 'https://example.invalid/link');
    assert.equal(URL.parse('/invalid-without-base'), null);
  } finally {
    h.app.dispose();
    if (descriptor) Object.defineProperty(URL, 'parse', descriptor);
    else delete URL.parse;
  }
});

test('startup diagnostics distinguish a missed server discovery from a PDF render failure', async () => {
  const unreachable = setup({ server: true, metadata() { throw Error('connection lost'); } });
  await unreachable.app.ready;
  assert.match(unreachable.nodes.startupStatus?.textContent || '', /server.*connection lost/i);
  unreachable.app.dispose();

  const broken = setup({ server: true });
  broken.setServer('bad-render', 'v1');
  await broken.app.ready;
  assert.match(broken.nodes.startupStatus?.textContent || '', /render.*page 1/i);
  assert.match(broken.nodes.startupStatus?.textContent || '', /render failed/i);
  await broken.choose();
  assert.equal(broken.nodes.startupStatus.textContent, '');
  broken.app.dispose();
});


test('debug trace shows the raster and committed page and static hosting prompts for a file', async () => {
  const h = setup({ debug: true }); await h.app.ready;
  assert.equal(h.nodes.viewerDiagnostics.hidden, false);
  assert.match(h.nodes.startupStatus.textContent, /choose or drop/i);
  await h.choose();
  assert.equal(h.nodes.startupStatus.textContent, '');
  assert.match(h.nodes.viewerTrace.textContent, /Page raster: 900 × 1200 pixels/);
  assert.match(h.nodes.viewerTrace.textContent, /Displayed page 1 of 4/);
  assert.equal(h.requests.some(request => request.url === '/api/debug'), false);
  h.app.dispose();
});

test('server debug enables browser diagnostics and relays the render trace', async () => {
  const h = setup({
    server: true,
    metadata: () => ({ available: true, ready: true, version: 'v1', debug: true }),
  });
  await h.app.ready;
  assert.equal(h.nodes.viewerDiagnostics.hidden, false);
  assert.equal(h.nodes.viewerDiagnostics.open, true);
  const messages = h.requests.filter(request => request.url === '/api/debug').map(({ options }) => {
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    return JSON.parse(options.body).message;
  });
  assert.ok(messages.some(message => /^#\d+ Displayed page 1 of 4/.test(message)));
  assert.ok(messages.some(message => /Canvas CSS box:/.test(message)));
  h.app.dispose();
});

test('Read opens the external confirmation on a native short tap without a follow-up click', async () => {
  const h = await externalLinkViewer();
  const text = h.nodes.pageSurface.children.find(child => child.className === 'textLayer').firstChild;
  const finger = touch(39, text, 42, 52);
  await text.emit('touchstart', { touches: [finger], changedTouches: [finger], timeStamp: 100 });
  const end = await text.emit('touchend', { touches: [], changedTouches: [finger], timeStamp: 170 });
  assert.equal(end.defaultPrevented, true);
  assert.equal(h.nodes.externalLinkDialog.open, true);
  assert.equal(h.nodes.externalLinkUrl.textContent, externalUrl);
  assert.deepEqual(h.opened, []);
  await text.emit('click', pointer(30, 30, { pointerType: 'touch', pointerId: 7, timeStamp: 171 }));
  assert.equal(h.nodes.externalLinkDialog.open, true);
  await h.nodes.externalLinkOpen.emit('click', { detail: 1 });
  await h.nodes.externalLinkOpen.emit('click', { detail: 0, pointerType: 'touch' });
  assert.equal(h.nodes.externalLinkDialog.open, true);
  assert.deepEqual(h.opened, [], 'an orphan compatibility click cannot confirm the prompt');
  const confirm = h.nodes.externalLinkOpen;
  const confirmFinger = touch(40, confirm, 110, 150);
  await sendTouch(confirm, 'touchstart', [confirmFinger], [confirmFinger]);
  await h.nodes.externalLinkOpen.emit('click', { detail: 1 });
  assert.equal(h.opened.length, 1, 'a separate tap can confirm');
  h.app.dispose();
});

test('Read leaves a native text drag or long press alone', async () => {
  for (const kind of ['drag', 'long press', 'cancel']) {
    const h = await externalLinkViewer();
    const text = h.nodes.pageSurface.children.find(child => child.className === 'textLayer').firstChild;
    const finger = touch(39, text, 42, 52);
    await text.emit('touchstart', { touches: [finger], changedTouches: [finger], timeStamp: 100 });
    if (kind === 'drag') {
      const moved = { ...finger, clientX: 75 };
      await text.emit('touchmove', { touches: [moved], changedTouches: [moved], timeStamp: 130 });
    }
    if (kind === 'cancel') {
      await text.emit('touchcancel', { touches: [], changedTouches: [finger], timeStamp: 140 });
    }
    const end = await text.emit('touchend', { touches: [], changedTouches: [finger],
      timeStamp: kind === 'long press' ? 800 : 170 });
    assert.equal(end.defaultPrevented, false, kind);
    assert.equal(h.nodes.externalLinkDialog.open, false, kind);
    h.app.dispose();
  }
});

test('PDF.js opens documents without dynamic evaluation or XFA and with a decoded image limit', async () => {
  const h = setup();
  await h.app.ready;
  await h.choose();
  const options = h.openOptions[0];
  assert.equal(options.isEvalSupported, false);
  assert.equal(options.enableXfa, false);
  assert.equal(options.useWasm, false);
  assert.ok(options.maxImageSize > 0 && options.maxImageSize <= 16777216);
  h.app.dispose();
});

test('static HTML declares a no-eval policy and loads the external viewer bootstrap', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"[^>]+script-src 'self'/);
  assert.match(html, /<script type="module" src="\.\/viewer-entry\.mjs"><\/script>/);
});

test('navigating away cleans up a retired page without cleaning the current zoomed page', async () => {
  const cleaned = [];
  const h = setup({ configurePDF(pdf) {
    const read = pdf.getPage;
    pdf.getPage = async page => Object.assign(await read.call(pdf, page), { cleanup() { cleaned.push(page); } });
  } });
  await h.app.ready;
  await h.choose();
  h.nodes.zoomSelect.value = '2.0';
  await h.nodes.zoomSelect.emit('change');
  assert.deepEqual(cleaned, []);
  await h.key('n');
  assert.deepEqual(cleaned, [1]);
  h.app.dispose();
});

test('excessive link geometry and bookmark depth are limited with a visible notice', async () => {
  let item = { title: 'Too deep', dest: fit(1) };
  for (let i = 0; i < 50; i++) item = { title: 'Section ' + i, items: [item] };
  const h = setup({
    annotations: () => Array.from({ length: 600 }, () => link([10, 340, 80, 390], fitLink(2))),
    configurePDF(pdf) { pdf.getOutline = async () => [item]; },
  });
  await h.app.ready;
  await h.choose();
  await h.setMode('read');
  await flush();
  assert.ok(linksIn(h.nodes.pageSurface).length <= 512);
  assert.match(h.nodes.linkStatus.textContent, /limit/i);
  await h.nodes.bookmarksToggle.emit('click');
  await flush();
  assert.doesNotMatch(h.nodes.bookmarksList.textContent, /Too deep/);
  assert.match(h.nodes.bookmarksStatus.textContent, /limit/i);
  h.app.dispose();
});

test('link overlay stops inspecting additional annotations after exhausting its quad budget', async () => {
  const outsidePage = new Float32Array(512 * 8);
  for (let offset = 0; offset < outsidePage.length; offset += 8) {
    outsidePage.set([0, -20, 1, -20, 0, -10, 1, -10], offset);
  }
  const clipped = link([0, -20, 1, -10], fitLink(2), { quadPoints: outsidePage });
  const h = setup({ annotations: () => [...Array(5).fill(clipped), link([10, 340, 80, 390], fitLink(2))] });
  await h.app.ready;
  await h.choose();
  await h.setMode('read');
  await flush();
  assert.match(h.nodes.linkStatus.textContent, /limit/i);
  assert.equal(linksIn(h.nodes.pageSurface).length, 0);
  h.app.dispose();
});
