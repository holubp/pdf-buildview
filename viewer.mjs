/** Browser UI for the PDF.js coordinate viewer. PDF replacements render offscreen. */
import { AutoRefresh, ReloadController, fileSource, serverSource,
  formatCoordinates, isEditable, isReloadKey } from './viewer-core.mjs';
import { createNavigationPanels } from './viewer-panels.mjs';

const nonTextInputs = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image',
  'radio', 'range', 'reset', 'submit']);

function isTextEditing(target) {
  // SVG descendants lack isContentEditable, so read it from the nearest HTML element.
  let element = target;
  while (element && typeof element.isContentEditable !== 'boolean') element = element.parentElement;
  return element?.isContentEditable || target?.tagName === 'TEXTAREA' ||
    (target?.tagName === 'INPUT' && !nonTextInputs.has(target.type));
}

export function createViewer({ pdfjsLib, doc = document, win = window, nav = navigator, fetcher = fetch }) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = './pdfjs/pdf.worker.mjs';
  const el = id => doc.getElementById(id);
  const fileInput = el('fileInput'), zoomSelect = el('zoomSelect'), unitSelect = el('unitSelect');
  const canvas = el('pdfCanvas'), overlay = el('overlayCanvas'), wrapper = el('canvasWrapper');
  const container = el('canvasContainer'), tooltip = el('tooltip'), help = el('helpOverlay');
  const autoRefresh = el('autoRefresh');
  const DPR = win.devicePixelRatio || 1;
  const zoomSteps = Array.from(zoomSelect.options).map(option => Number(option.value));
  let page = 1, scale = Number(zoomSelect.value), lastX = 0, lastY = 0;
  let cssWidth = 0, cssHeight = 0, hasCrosshair = false, copyTimeout;
  let selectionIntent = 0, pageIntent = 0, disposed = false;
  let autoRefreshPreferred = true, initialServerOpen = false, startupRefreshGeneration = 0, cancelInitialRetry;
  const listeners = [];
  const listen = (target, name, fn, options) => {
    target.addEventListener(name, fn, options);
    listeners.push(() => target.removeEventListener(name, fn, options));
  };
  const report = text => { el('reloadStatus').textContent = text; };
  const getView = () => ({ page, scale, x: win.scrollX, y: win.scrollY,
    containerX: container.scrollLeft, containerY: container.scrollTop });

  async function prepare(bytes, view, existing = null) {
    let task, pdf;
    try {
      if (existing) pdf = existing.doc;
      else {
        // Keep our own whole-file snapshot: PDF.js may transfer its input buffer
        // to a worker. Never use a URL/range reader tied to the changing disk file.
        task = pdfjsLib.getDocument({ data: bytes.slice(), stopAtErrors: true });
        pdf = await task.promise;
      }
      const num = Math.min(Math.max(1, view.page), pdf.numPages);
      const viewport = (await pdf.getPage(num)).getViewport({ scale: view.scale });
      const stage = doc.createElement('canvas');
      stage.width = Math.round(viewport.width * DPR);
      stage.height = Math.round(viewport.height * DPR);
      const pdfPage = await pdf.getPage(num);
      await pdfPage.render({ canvasContext: stage.getContext('2d'), viewport,
        transform: [DPR, 0, 0, DPR, 0, 0] }).promise;
      return { doc: pdf, canvas: stage, page: num, scale: view.scale,
        width: viewport.width, height: viewport.height,
        destroy: existing?.destroy || (() => task.destroy()) };
    } catch (error) {
      if (task) { try { await task.destroy(); } catch {} }
      throw error;
    }
  }

  function syncZoom() {
    const options = Array.from(zoomSelect.options);
    let option = options.find(option => Number(option.value) === scale);
    if (!option) {
      option = options.find(option => option.customZoom);
      if (!option) { option = doc.createElement('option'); option.customZoom = true; zoomSelect.appendChild(option); }
      option.value = String(scale);
      option.textContent = `${Math.round(scale * 100)}%`;
    }
    // HTML uses values such as "2.0". Assign its exact spelling, not "2".
    zoomSelect.value = option.value;
  }

  function commit(candidate, view) {
    // No visible canvas is resized/cleared until staging has rendered successfully.
    page = candidate.page; scale = candidate.scale;
    cssWidth = candidate.width; cssHeight = candidate.height;
    for (const target of [canvas, overlay]) {
      target.width = candidate.canvas.width; target.height = candidate.canvas.height;
      target.style.width = `${cssWidth}px`; target.style.height = `${cssHeight}px`;
    }
    canvas.getContext('2d').drawImage(candidate.canvas, 0, 0);
    wrapper.style.width = `${cssWidth + canvas.clientLeft * 2}px`;
    wrapper.style.height = `${cssHeight + canvas.clientTop * 2}px`;
    overlay.style.left = `${canvas.clientLeft}px`; overlay.style.top = `${canvas.clientTop}px`;
    syncZoom();
    el('pageIndicator').textContent = `Page ${page} / ${candidate.doc.numPages}`;
    if (hasCrosshair) updateOverlays(lastX, lastY);
    container.scrollLeft = view.containerX; container.scrollTop = view.containerY;
    win.scrollTo(view.x, view.y);
    if (controller.active?.doc === candidate.doc) panels.setPage(page);
  }

  const controller = new ReloadController({ getView, prepare, commit, report,
    onSource() {
      syncAutoRefresh();
      panels.setDocument(controller.active?.doc ?? null, page);
    } });
  function beginPageChoice() {
    const intent = ++pageIntent, epoch = controller.epoch;
    return () => !disposed && pageIntent === intent && controller.epoch === epoch;
  }
  const panels = createNavigationPanels({ doc, win, isValidExplicitDest: pdfjsLib.isValidExplicitDest, beginPageChoice,
    goToPage(pdf, page, stillCurrent, reportError) {
      const epoch = controller.epoch;
      const guard = () => !disposed && controller.epoch === epoch && controller.active?.doc === pdf && stillCurrent();
      return guard() ? controller.navigate({ page }, { guard, reportError }) : Promise.resolve(false);
    } });

  async function metadata() {
    const response = await fetcher('/api/source', { cache: 'no-store' });
    if (!response.ok) throw Error('Server source information is unavailable');
    return response.json();
  }
  const poll = new AutoRefresh(controller, metadata, report);
  function syncAutoRefresh() {
    autoRefresh.disabled = disposed || controller.source?.kind !== 'server';
    autoRefresh.checked = !autoRefresh.disabled && autoRefreshPreferred;
    const enabled = autoRefresh.checked && !initialServerOpen;
    if (poll.enabled !== enabled) poll.setEnabled(enabled);
  }
  syncAutoRefresh();
  listen(autoRefresh, 'change', () => {
    if (autoRefresh.disabled) return;
    autoRefreshPreferred = autoRefresh.checked;
    if (!autoRefreshPreferred) {
      startupRefreshGeneration++;
      cancelInitialRetry?.();
    }
    syncAutoRefresh();
    return poll.tick();
  });
  const interval = win.setInterval(() => poll.tick(), 1000);

  function updateOverlays(x, y) {
    if (!controller.active) return;
    lastX = Math.max(0, Math.min(x, cssWidth)); lastY = Math.max(0, Math.min(y, cssHeight));
    hasCrosshair = true;
    win.clearTimeout(copyTimeout);
    const text = formatCoordinates(lastX, lastY, scale, unitSelect.value);
    el('coordinates').textContent = `Coordinates: ${text}`;
    tooltip.textContent = text; tooltip.style.display = 'block';
    tooltip.style.left = `${lastX + canvas.clientLeft + 8}px`;
    tooltip.style.top = `${lastY + canvas.clientTop + 8}px`;
    const ctx = overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.setLineDash([1, 2]); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.beginPath(); ctx.moveTo(lastX + .5, 0); ctx.lineTo(lastX + .5, cssHeight); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, lastY + .5); ctx.lineTo(cssWidth, lastY + .5); ctx.stroke();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  function clearOverlays() {
    tooltip.style.display = 'none';
    const ctx = overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, overlay.width, overlay.height);
    hasCrosshair = false;
  }
  function eventPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left - canvas.clientLeft, event.clientY - rect.top - canvas.clientTop];
  }
  listen(canvas, 'mousemove', event => updateOverlays(...eventPoint(event)));
  listen(canvas, 'mouseleave', clearOverlays);
  listen(unitSelect, 'change', () => { if (hasCrosshair) updateOverlays(lastX, lastY); });
  listen(canvas, 'click', async event => {
    if (!controller.active) return;
    updateOverlays(...eventPoint(event));
    if (!event.shiftKey && !el('autoCopy').checked) return;
    const text = formatCoordinates(lastX, lastY, scale, unitSelect.value, !event.shiftKey);
    try {
      await nav.clipboard.writeText(text);
      el('copyStatus').textContent = '';
      tooltip.textContent = `Copied: ${text}`;
      copyTimeout = win.setTimeout(() => { tooltip.style.display = 'none'; }, 1200);
    } catch (error) {
      el('copyStatus').textContent = `Copy failed: ${error.message}. Check browser clipboard permissions.`;
    }
  });

  async function selectFile(source, intent) {
    if (intent !== selectionIntent || disposed) return false;
    return controller.select(source, { retain: el('retainViewport').checked });
  }
  listen(el('openFile'), 'click', async () => {
    const intent = ++selectionIntent;
    if (typeof win.showOpenFilePicker !== 'function') { fileInput.click(); return; }
    try {
      const [handle] = await win.showOpenFilePicker({ multiple: false,
        types: [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }] });
      if (handle) await selectFile(fileSource(null, handle), intent);
    } catch (error) {
      if (error.name === 'AbortError' || intent !== selectionIntent) return;
      if (error.name === 'NotSupportedError' || error.name === 'SecurityError') fileInput.click();
      else report(`Could not open PDF: ${error.message}`);
    }
  });
  listen(fileInput, 'change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = ''; // Choosing the same pathname again must trigger change.
    if (file) await selectFile(fileSource(file), ++selectionIntent);
  });
  listen(canvas, 'dragover', event => event.preventDefault());
  listen(canvas, 'drop', async event => {
    event.preventDefault();
    const intent = ++selectionIntent;
    const file = event.dataTransfer.files?.[0];
    const item = Array.from(event.dataTransfer.items || []).find(item => item.kind === 'file');
    // Request the handle during the event, before awaiting anything.
    let handle;
    try { handle = await item?.getAsFileSystemHandle?.(); } catch { /* Ordinary drop remains available. */ }
    if (handle?.kind === 'file' || file) await selectFile(fileSource(file, handle?.kind === 'file' ? handle : null), intent);
  });

  const navigate = change => controller.navigate(change);
  function choosePage(change) {
    // Supersede pending panel work while keeping ordinary queued turns relative.
    beginPageChoice();
    return navigate(change);
  }
  const turnPage = delta => choosePage(view => ({ page: view.page + delta }));
  const zoom = direction => navigate(view => {
    const next = direction > 0 ? zoomSteps.find(step => step > view.scale) : [...zoomSteps].reverse().find(step => step < view.scale);
    return { scale: next ?? view.scale };
  });
  listen(el('prevPage'), 'click', () => turnPage(-1));
  listen(el('nextPage'), 'click', () => turnPage(1));
  listen(zoomSelect, 'change', async () => {
    const requested = Number(zoomSelect.value);
    if (!controller.active) { scale = requested; return; }
    await navigate({ scale: requested });
    syncZoom();
  });
  listen(el('helpBtn'), 'click', () => { help.style.display = 'flex'; });
  listen(help, 'click', () => { help.style.display = 'none'; });
  listen(doc, 'keydown', event => {
    if (event.key === 'Escape') { help.style.display = 'none'; event.preventDefault(); return; }
    const key = event.key?.toLowerCase();
    const letter = key === 'p' || key === 'n';
    if (letter || ['pageup', 'pagedown', 'home', 'end'].includes(key)) {
      if (!controller.active || event.defaultPrevented || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && !letter) ||
          isTextEditing(event.target)) return;
      event.preventDefault();
      if (key === 'home') return choosePage({ page: 1 });
      if (key === 'end') return choosePage(() => ({ page: controller.active.doc.numPages }));
      return turnPage(key === 'p' || key === 'pageup' ? -1 : 1);
    }
    if (isEditable(event.target)) return;
    if (isReloadKey(event)) { event.preventDefault(); return controller.reload(); }
    if (event.metaKey) return;
    if (!event.altKey && !event.ctrlKey && !event.shiftKey && event.key?.toLowerCase() === 'h') {
      help.style.display = 'flex'; event.preventDefault(); return;
    }
    if (!controller.active) return;
    if (event.altKey && !event.ctrlKey && !event.shiftKey && event.key.startsWith('Arrow')) {
      const [dx, dy] = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key] || [0, 0];
      updateOverlays(lastX + dx, lastY + dy); event.preventDefault(); return;
    }
    if (event.ctrlKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault(); return turnPage(event.key === 'ArrowLeft' ? -1 : 1);
    }
    if (event.ctrlKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      win.scrollBy(0, event.key === 'ArrowUp' ? -40 : 40); event.preventDefault(); return;
    }
    if (event.ctrlKey || event.altKey) return;
    if (['+', '=', '-'].includes(event.key)) { event.preventDefault(); return zoom(event.key === '-' ? -1 : 1); }
  });

  let touchX = null, touchDistance = null, pinching = false;
  const distance = touches => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  listen(canvas, 'touchstart', event => {
    if (event.touches.length === 1) { touchX = event.touches[0].clientX; pinching = false; }
    else if (event.touches.length === 2) { touchDistance = distance(event.touches); pinching = true; touchX = null; }
  });
  listen(canvas, 'touchmove', event => {
    if (!controller.active || event.touches.length !== 2 || !touchDistance) return;
    const next = distance(event.touches), ratio = next / touchDistance;
    if (ratio > 1.1 || ratio < .9) {
      touchDistance = next;
      event.preventDefault();
      return navigate(view => ({ scale: Math.max(.1, Math.min(12, view.scale * ratio)) }));
    }
  }, { passive: false });
  listen(canvas, 'touchend', event => {
    let result;
    if (controller.active && !pinching && touchX !== null && event.changedTouches.length === 1) {
      const delta = event.changedTouches[0].clientX - touchX;
      if (Math.abs(delta) > 50) result = turnPage(delta > 0 ? -1 : 1);
    }
    if (!event.touches?.length) { touchX = touchDistance = null; pinching = false; }
    return result;
  });
  listen(canvas, 'touchcancel', () => { touchX = touchDistance = null; pinching = false; });

  // Ordinary static hosting has no /api/source; discovery failure is harmless.
  const initialIntent = selectionIntent;
  const ready = (async () => {
    let status;
    try { status = await metadata(); } catch { return; }
    if (!status.available || selectionIntent !== initialIntent || disposed) return;
    const source = serverSource(fetcher);
    const startupCurrent = () => selectionIntent === initialIntent && !disposed && controller.source === source;
    initialServerOpen = true;
    try {
      let success = await controller.select(source);
      // Startup owns the first read and quiet-period retries until it finishes.
      while (!success && controller.lastBusy && startupCurrent() && autoRefreshPreferred) {
        const generation = startupRefreshGeneration;
        const retryCurrent = () => startupCurrent() && autoRefreshPreferred && startupRefreshGeneration === generation;
        await new Promise(resolve => {
          const timeout = win.setTimeout(resolve, 1000);
          cancelInitialRetry = () => { win.clearTimeout(timeout); resolve(); };
        });
        cancelInitialRetry = null;
        if (!retryCurrent() || controller.active) break;
        success = await controller.reload({ guard: retryCurrent });
      }
    } finally {
      initialServerOpen = false;
      syncAutoRefresh();
    }
  })();
  return { controller, poll, ready,
    dispose() {
      disposed = true; selectionIntent++;
      cancelInitialRetry?.();
      syncAutoRefresh(); win.clearInterval(interval); win.clearTimeout(copyTimeout);
      for (const remove of listeners) remove();
      controller.epoch++; controller._abort?.abort();
      panels.dispose();
      if (controller.active) void controller.dispose(controller.active);
    } };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  import('./pdfjs/pdf.mjs').then(pdfjsLib => createViewer({ pdfjsLib })).catch(error => {
    document.getElementById('reloadStatus').textContent = `Viewer could not start: ${error.message}`;
  });
}
