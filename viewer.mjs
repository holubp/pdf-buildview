/** Browser UI for PDF BuildView. PDF replacements render offscreen. */
import { AutoRefresh, ReloadController, fileSource, serverSource,
  formatCoordinates, isEditable } from './viewer-core.mjs';
import { CROSSHAIR_STEPS, SHORTCUTS, displayChord, eventChord, resolveKeybindings } from './viewer-keybindings.mjs';
import { createNavigationPanels } from './viewer-panels.mjs';
import { createPageSurface } from './viewer-page-surface.mjs';
import { installUrlParse } from './pdfjs-url-compat.mjs';
import { destinationViewportTarget, resolvePdfDestination } from './viewer-links.mjs';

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
  const needsUrlParse = typeof URL.parse !== 'function';
  installUrlParse();
  // PDF.js resolves fallback imports relative to its own module.
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdfjs-worker.mjs', import.meta.url).href;
  const el = id => doc.getElementById(id);
  const fileInput = el('fileInput'), zoomSelect = el('zoomSelect'), unitSelect = el('unitSelect');
  const canvas = el('pdfCanvas'), overlay = el('overlayCanvas'), wrapper = el('canvasWrapper');
  const container = el('canvasContainer'), tooltip = el('tooltip'), help = el('helpOverlay');
  const modeSelect = el('modeSelect'), surfaceHost = el('pageSurface');
  const helpButton = el('helpBtn'), closeHelpButton = el('closeHelp');
  let helpInvoker;
  const coordinates = el('coordinates'), copyStatus = el('copyStatus');
  const linkStatus = el('linkStatus');
  const pageNumber = el('pageNumber'), pageTotal = el('pageTotal');
  const goPage = el('goPage'), pageJumpStatus = el('pageJumpStatus');
  const externalDialog = el('externalLinkDialog'), externalAddress = el('externalLinkUrl');
  const cancelExternal = el('externalLinkCancel'), openExternal = el('externalLinkOpen');
  let pendingExternalLink;
  const reportLink = text => { linkStatus.textContent = text; };
  const surface = createPageSurface({ doc, pdfjsLib, host: surfaceHost, onInternalLink, onExternalLink,
    onFocusLost() { modeSelect.focus({ preventScroll: true }); },
    onLinksChanged(count, limited) {
      updateLinkHover();
      if (count !== undefined) {
        log(`Page ${page}: ${count} actionable PDF links`);
        if (limited) reportLink('Some PDF links were omitted because this page exceeded the link limit.');
      }
    } });
  let mode, viewGeneration = 0, coordinatePinch, pointerView, hoverPoint;
  const autoRefresh = el('autoRefresh');
  const DPR = win.devicePixelRatio || 1;
  const zoomSteps = Array.from(zoomSelect.options).map(option => Number(option.value));
  let page = 1, scale = Number(zoomSelect.value), lastX = 0, lastY = 0;
  let cssWidth = 0, cssHeight = 0, hasCrosshair = false, copyTimeout;
  let selectionIntent = 0, pickerIntent = 0, pageIntent = 0, pageIntentSerial = 0, disposed = false;
  const backViews = [], forwardViews = [];
  let historySource, pendingHistory = 0;
  let pageDraft = false, pageFieldRevision = 0;
  let autoRefreshPreferred = true, initialServerOpen = false, startupRefreshGeneration = 0, cancelInitialRetry;
  const listeners = [];
  const listen = (target, name, fn, options) => {
    target.addEventListener(name, fn, options);
    listeners.push(() => target.removeEventListener(name, fn, options));
  };
  const startupStatus = el('startupStatus');
  let debug = win.location?.hash === '#debug', terminalDebug = false, logNumber = 0;
  const diagnostics = el('viewerDiagnostics'), viewerTrace = el('viewerTrace');
  const trace = [];
  function showDiagnostics() {
    diagnostics.hidden = false;
    diagnostics.open = true;
  }
  if (debug) showDiagnostics();
  function log(message) {
    if (!debug) return;
    if (trace.length === 30) trace.shift();
    trace.push(message);
    viewerTrace.textContent = trace.join('\n');
    viewerTrace.scrollTop = viewerTrace.scrollHeight;
    if (terminalDebug) {
      // Number events so the terminal trace remains readable even if requests finish out of order.
      const body = JSON.stringify({ message: `#${++logNumber} ${message.slice(0, 256)}` });
      void fetcher('/api/debug', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      }).catch(() => {});
    }
  }
  function inspectCanvas(bitmap) {
    if (!debug) return;
    try {
      const rect = bitmap.getBoundingClientRect();
      const style = win.getComputedStyle?.(bitmap);
      log(`Canvas CSS box: ${Math.round(rect.width)} × ${Math.round(rect.height)}; ` +
        `display=${style?.display ?? 'unknown'}, visibility=${style?.visibility ?? 'unknown'}, opacity=${style?.opacity ?? 'unknown'}`);
      // Read only a tiny downscaled bitmap to avoid a full-size JavaScript pixel array.
      const sample = doc.createElement('canvas');
      sample.width = sample.height = 16;
      const ctx = sample.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, 16, 16);
      const { data } = ctx.getImageData(0, 0, 16, 16);
      let visible = 0, nonWhite = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue;
        visible++;
        if (Math.min(data[i], data[i + 1], data[i + 2]) < 245) nonWhite++;
      }
      log(`Canvas sample: ${visible}/256 pixels with opacity, ${nonWhite}/256 non-white pixels`);
    } catch (error) {
      log(`Canvas sample unavailable: ${error.message}`);
    }
  }
  function traceTouch(label, contact) {
    if (!debug || mode !== 'read' || !contact) return;
    const point = eventPoint(contact);
    log(`${label} on page ${page} at (${point.map(Math.round).join(', ')}), link hit: ${surface.hasLinkAt(point)}`);
  }
  function startup(message) {
    if (!controller.active) startupStatus.textContent = message;
    log(message);
  }
  const report = text => {
    el('reloadStatus').textContent = text;
    if (text) startup(text);
  };
  const getView = () => ({ page, scale, x: win.scrollX, y: win.scrollY,
    containerX: container.scrollLeft, containerY: container.scrollTop });

  function onExternalLink(url, invoker, fromTap) {
    if (pendingExternalLink || disposed || mode !== 'read') return;
    beginPageChoice();
    pendingExternalLink = { url, invoker, generation: viewGeneration, awaitingPress: fromTap };
    externalAddress.textContent = url;
    externalDialog.showModal();
    cancelExternal.focus({ preventScroll: true });
  }

  function closeExternalLink() {
    if (!pendingExternalLink) return;
    const { invoker, generation } = pendingExternalLink;
    pendingExternalLink = null;
    externalDialog.close();
    externalAddress.textContent = '';
    const target = generation === viewGeneration && invoker.isConnected ? invoker : modeSelect;
    target.focus({ preventScroll: true });
  }

  listen(cancelExternal, 'click', closeExternalLink);
  listen(externalDialog, 'cancel', event => {
    event.preventDefault();
    closeExternalLink();
  });
  const confirmPress = () => {
    if (pendingExternalLink) pendingExternalLink.awaitingPress = false;
  };
  listen(openExternal, 'pointerdown', confirmPress);
  listen(openExternal, 'touchstart', confirmPress);
  listen(openExternal, 'click', event => {
    const pending = pendingExternalLink;
    // A click synthesized from the tap that opened the modal cannot confirm it.
    if (!pending || !externalDialog.open || (pending.awaitingPress && (event.detail !== 0 || event.pointerType))) return;
    closeExternalLink();
    if (!disposed && mode === 'read' && pending.generation === viewGeneration && pending.invoker.isConnected) {
      win.open(pending.url, '_blank', 'noopener,noreferrer');
    }
  });

  async function prepare(bytes, view, existing = null) {
    let task, pdf, stage;
    let phase = 'Open PDF';
    try {
      if (existing) pdf = existing.doc;
      else {
        startup('Opening PDF…');
        // Keep our own whole-file snapshot: PDF.js may transfer its input buffer
        // to a worker. Never use a URL/range reader tied to the changing disk file.
        task = pdfjsLib.getDocument({
          data: bytes.slice(),
          stopAtErrors: true,
          isEvalSupported: false,
          enableXfa: false,
          useWasm: false,
          maxImageSize: 16 * 1024 * 1024,
          canvasMaxAreaInBytes: 32 * 1024 * 1024,
        });
        pdf = await task.promise;
      }
      const num = Math.min(Math.max(1, view.page), pdf.numPages);
      phase = `Read PDF page ${num}`;
      const pdfPage = await pdf.getPage(num);
      phase = `Render PDF page ${num}`;
      startup(`Rendering page ${num} of ${pdf.numPages}…`);
      if (view.linkDestination && !view.linkDestination.current()) throw Error('Superseded PDF reference');
      const viewport = pdfPage.getViewport({ scale: view.scale });
      const { width, height } = viewport;
      if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
        throw Error('Invalid PDF page dimensions');
      }
      // CSS coordinates retain their requested zoom. Only the bitmap is bounded.
      const rasterScale = Math.min(DPR, 4096 / width, 4096 / height, Math.sqrt(8388608 / width / height));
      stage = doc.createElement('canvas');
      const release = () => { stage.width = stage.height = 0; };
      stage.width = Math.max(1, Math.floor(width * rasterScale));
      stage.height = Math.max(1, Math.floor(height * rasterScale));
      log(`Page raster: ${stage.width} × ${stage.height} pixels at ${Math.round(view.scale * 100)}% zoom`);
      const context = stage.getContext('2d');
      if (!context) throw Error('Could not allocate the page canvas');
      await pdfPage.render({ canvasContext: context, viewport,
        transform: [stage.width / width, 0, 0, stage.height / height, 0, 0] }).promise;
      return { doc: pdf, pdfPage, viewport, canvas: stage, page: num, scale: view.scale,
        width, height, release, destroy: existing?.destroy || (() => task.destroy()) };
    } catch (error) {
      if (stage) stage.width = stage.height = 0;
      if (task) { try { await task.destroy(); } catch {} }
      throw new Error(`${phase}: ${error.message}`, { cause: error });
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

  function visibleCanvasFrame() {
    const viewportWidth = doc.documentElement?.clientWidth || win.innerWidth;
    const viewportHeight = doc.documentElement?.clientHeight || win.innerHeight;
    const pageRect = canvas.getBoundingClientRect();
    const frame = container.getBoundingClientRect();
    const left = frame.left + container.clientLeft, top = frame.top + container.clientTop;
    const visibleLeft = Math.max(0, left), visibleTop = Math.max(0, top);
    const windowX = -pageRect.left - canvas.clientLeft, windowY = -pageRect.top - canvas.clientTop;
    return {
      x: visibleLeft + windowX, y: visibleTop + windowY,
      windowX, windowY, viewportWidth, viewportHeight,
      width: Math.max(0, Math.min(viewportWidth, left + container.clientWidth) - visibleLeft),
      height: Math.max(0, Math.min(viewportHeight, top + container.clientHeight) - visibleTop),
    };
  }

  // The canvas container expands to the PDF's height. Vertical reading uses
  // the window and stops at the PDF edges, excluding status text below it.
  function readingBounds() {
    const height = doc.documentElement.clientHeight || win.innerHeight;
    const top = win.scrollY + canvas.getBoundingClientRect().top + canvas.clientTop;
    const end = Math.max(0, top + cssHeight - height);
    return { top, start: Math.max(0, Math.min(top, end)), end, height };
  }

  function scrollToLink({ left, top, right, bottom }) {
    const frame = visibleCanvasFrame();
    const width = Math.min(frame.viewportWidth, container.clientWidth);
    const height = Math.min(frame.viewportHeight, container.clientHeight);
    const alignTopLeft = right === undefined || right - left > width || bottom - top > height;
    function scrollDelta(start, end, origin, size) {
      if (alignTopLeft || start < origin) return start - origin;
      return Math.max(0, end - origin - size);
    }
    const clamp = (value, max) => Math.min(Math.max(0, value), Math.max(0, max));
    container.scrollLeft = clamp(container.scrollLeft + scrollDelta(left, right, frame.x, frame.width),
      container.scrollWidth - container.clientWidth);
    container.scrollTop = clamp(container.scrollTop + scrollDelta(top, bottom, frame.y, frame.height),
      container.scrollHeight - container.clientHeight);
    // Read the actual position after the inner scroll. The window may still clip
    // a destination that is aligned inside the container.
    const moved = visibleCanvasFrame();
    function windowDelta(start, end, origin, size, windowOrigin, windowSize) {
      if (!size) return scrollDelta(start, end, windowOrigin, windowSize);
      if (alignTopLeft && end !== undefined) {
        const room = Math.max(0, windowSize - (end - start));
        return start - Math.min(origin, windowOrigin + room);
      }
      return scrollDelta(start, end, origin, size);
    }
    const dx = windowDelta(left, right, moved.x, moved.width, moved.windowX, moved.viewportWidth);
    const dy = windowDelta(top, bottom, moved.y, moved.height, moved.windowY, moved.viewportHeight);
    const root = doc.scrollingElement || doc.documentElement;
    win.scrollTo(clamp(win.scrollX + dx, root.scrollWidth - moved.viewportWidth),
      clamp(win.scrollY + dy, root.scrollHeight - moved.viewportHeight));
  }

  function commit(candidate, view) {
    let linkTarget;
    if (view.linkDestination) {
      const samePage = page === candidate.page;
      const { x, y } = samePage ? visibleCanvasFrame() : { x: 0, y: 0 };
      linkTarget = destinationViewportTarget(view.linkDestination.explicit, candidate.viewport, [x, y]);
      if (!Object.values(linkTarget).every(Number.isFinite)) throw Error('Invalid PDF reference position');
    }
    // Publish the prepared bitmap directly through the stable input surface.
    // The old bitmap is never resized or copied into as part of staging.
    canvas.replaceChildren(candidate.canvas);
    const previous = controller.active;
    previous?.release();
    viewGeneration++;
    if (view.coordinatePinch) view.coordinatePinch.generation = viewGeneration;
    page = candidate.page; scale = candidate.scale;
    cssWidth = candidate.width; cssHeight = candidate.height;
    for (const target of [canvas, overlay]) {
      target.style.width = `${cssWidth}px`; target.style.height = `${cssHeight}px`;
    }
    wrapper.style.width = `${cssWidth + canvas.clientLeft * 2}px`;
    wrapper.style.height = `${cssHeight + canvas.clientTop * 2}px`;
    overlay.style.left = surfaceHost.style.left = `${canvas.clientLeft}px`;
    overlay.style.top = surfaceHost.style.top = `${canvas.clientTop}px`;
    surfaceHost.style.width = `${cssWidth}px`;
    surfaceHost.style.height = `${cssHeight}px`;
    reportLink('');
    surface.setPage({ pdf: candidate.doc, pdfPage: candidate.pdfPage, viewport: candidate.viewport });
    if (previous?.doc === candidate.doc && previous.page !== candidate.page) {
      try { previous.pdfPage.cleanup?.(); } catch { /* Cleanup cannot invalidate the new page. */ }
    }
    closeExternalLink();
    syncZoom();
    el('pageIndicator').textContent = `Page ${page} / ${candidate.doc.numPages}`;
    startupStatus.textContent = '';
    log(`Displayed page ${page} of ${candidate.doc.numPages}`);
    inspectCanvas(candidate.canvas);
    pageNumber.disabled = goPage.disabled = false;
    if (!pageDraft || doc.activeElement !== pageNumber) syncPageNumber();
    pageTotal.textContent = `/ ${candidate.doc.numPages}`;
    if (hasCrosshair) updateOverlays(lastX, lastY);
    container.scrollLeft = view.containerX; container.scrollTop = view.containerY;
    win.scrollTo(view.x, view.readingEdge ? readingBounds()[view.readingEdge] : view.y);
    if (linkTarget) scrollToLink(linkTarget);
    if (controller.active?.doc === candidate.doc) panels.setPage(page);
  }

  const controller = new ReloadController({ getView, prepare, commit, report,
    onSource() {
      updateHistorySource();
      syncAutoRefresh();
      panels.setDocument(controller.active?.doc ?? null, page);
    } });
  function beginPageChoice() {
    const intent = ++pageIntentSerial, epoch = controller.epoch;
    pageIntent = intent;
    return () => !disposed && pageIntent === intent && controller.epoch === epoch;
  }
  async function onInternalLink(destination) {
    const latestChoice = beginPageChoice();
    const pdf = controller.active?.doc, generation = viewGeneration;
    const current = () => latestChoice() && viewGeneration === generation && controller.active?.doc === pdf;
    if (!pdf) return;
    try {
      const target = await resolvePdfDestination(pdf, destination, pdfjsLib.isValidExplicitDest, current);
      if (!current()) return;
      if (!target) {
        reportLink('Could not find the PDF link destination.');
        return;
      }
      return navigateWithHistory({ page: target.page, linkDestination: { explicit: target.explicit, current } },
        { guard: current, reportError: reportLink });
    } catch {
      if (current()) reportLink('Could not find the PDF link destination.');
    }
  }

  const panels = createNavigationPanels({ doc, win, isValidExplicitDest: pdfjsLib.isValidExplicitDest, beginPageChoice,
    goToPage(pdf, page, stillCurrent, reportError) {
      const epoch = controller.epoch;
      const guard = () => !disposed && controller.epoch === epoch && controller.active?.doc === pdf && stillCurrent();
      return guard() ? navigateWithHistory({ page }, { guard, reportError }) : Promise.resolve(false);
    } });

  async function metadata(optional = false) {
    const response = await fetcher('/api/source', { cache: 'no-store' });
    if (optional && (response.status === 404 || (response.ok &&
        response.headers?.get('Content-Type')?.toLowerCase().startsWith('text/html')))) return { available: false };
    if (!response.ok) throw Error(`Server source request returned HTTP ${response.status}`);
    const status = await response.json();
    if (typeof status?.available !== 'boolean') throw Error('Invalid server source response');
    if (status.debug === true && !terminalDebug) {
      debug = terminalDebug = true;
      showDiagnostics();
      log(`Browser: ${nav.userAgent ?? 'unknown'}`);
      if (needsUrlParse) log('Enabled PDF.js URL parsing compatibility');
      log(`Server source: ${status.available ? status.mode ?? 'available' : 'no configured file'}`);
    }
    return status;
  }
  const poll = new AutoRefresh(controller, metadata, report, () => win.performance.now());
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
    if (!controller.active || mode !== 'coordinates') return;
    lastX = Math.max(0, Math.min(x, cssWidth)); lastY = Math.max(0, Math.min(y, cssHeight));
    hasCrosshair = true;
    win.clearTimeout(copyTimeout);
    const text = formatCoordinates(lastX, lastY, scale, unitSelect.value);
    coordinates.textContent = `Coordinates: ${text}`;
    tooltip.textContent = text; tooltip.style.display = 'block';
    tooltip.style.left = `${lastX + canvas.clientLeft + 8}px`;
    tooltip.style.top = `${lastY + canvas.clientTop + 8}px`;
    overlay.style.setProperty('--crosshair-x', `${lastX}px`);
    overlay.style.setProperty('--crosshair-y', `${lastY}px`);
    overlay.hidden = false;
  }
  function clearOverlays() {
    tooltip.style.display = 'none';
    overlay.hidden = true;
    hasCrosshair = false;
  }
  function eventPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left - canvas.clientLeft, event.clientY - rect.top - canvas.clientTop];
  }
  function updateLinkHover() {
    const visible = hoverPoint && (!doc.elementFromPoint ||
      wrapper.contains(doc.elementFromPoint(hoverPoint.clientX, hoverPoint.clientY)));
    const hovering = mode === 'read' && Boolean(visible) && surface.hasLinkAt(eventPoint(hoverPoint));
    if (hovering === wrapper.hasAttribute('data-link-hover')) return;
    if (hovering) wrapper.setAttribute('data-link-hover', '');
    else wrapper.removeAttribute('data-link-hover');
  }
  function clearLinkHover() {
    hoverPoint = null;
    updateLinkHover();
  }
  listen(win, 'scroll', updateLinkHover);
  listen(win, 'resize', updateLinkHover);
  listen(container, 'scroll', updateLinkHover);
  listen(wrapper, 'mousemove', event => updateOverlays(...eventPoint(event)));
  listen(wrapper, 'mouseleave', clearOverlays);
  function setMode(nextMode) {
    if (nextMode === mode) return;
    mode = nextMode;
    modeSelect.value = mode;
    clearLinkHover();
    viewGeneration++;
    wrapper.setAttribute('data-mode', mode);
    win.clearTimeout(copyTimeout);
    clearOverlays();
    // Keep feedback rows in flow so a mode switch cannot clamp scroll.
    coordinates.style.visibility = copyStatus.style.visibility = mode === 'read' ? 'hidden' : '';
    linkStatus.style.visibility = mode === 'read' ? '' : 'hidden';
    surface.setMode(mode);
    closeExternalLink();
  }
  listen(modeSelect, 'change', () => setMode(modeSelect.value));
  listen(unitSelect, 'change', () => { if (hasCrosshair) updateOverlays(lastX, lastY); });
  listen(wrapper, 'click', async event => {
    const started = event.detail === 0 ? null : pointerView;
    if (event.detail !== 0) pointerView = null;
    if (suppressTouchClick && event.detail !== 0) {
      suppressTouchClick = false;
      surface.cancelLinkGesture();
      event.preventDefault();
      return;
    }
    if (!controller.active || (started && (started.mode !== mode || started.generation !== viewGeneration))) return;
    if (mode === 'read') return surface.clickLink(event, eventPoint(event));
    updateOverlays(...eventPoint(event));
    if (!event.shiftKey && !el('autoCopy').checked) return;
    const text = formatCoordinates(lastX, lastY, scale, unitSelect.value, !event.shiftKey);
    const generation = viewGeneration;
    const stillCurrent = () => !disposed && viewGeneration === generation;
    try {
      await nav.clipboard.writeText(text);
      if (!stillCurrent()) return;
      copyStatus.textContent = '';
      tooltip.textContent = `Copied: ${text}`;
      copyTimeout = win.setTimeout(() => { tooltip.style.display = 'none'; }, 1200);
    } catch (error) {
      if (!stillCurrent()) return;
      copyStatus.textContent = `Copy failed: ${error.message}. Check browser clipboard permissions.`;
    }
  });

  async function selectFile(source, intent) {
    if (intent !== selectionIntent || disposed) return false;
    return controller.select(source, { retain: el('retainViewport').checked });
  }
  listen(el('openFile'), 'click', async () => {
    const picker = ++pickerIntent, intent = selectionIntent;
    if (typeof win.showOpenFilePicker !== 'function') { fileInput.click(); return; }
    try {
      const [handle] = await win.showOpenFilePicker({ multiple: false,
        types: [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }] });
      if (handle && picker === pickerIntent && intent === selectionIntent && !disposed) {
        await selectFile(fileSource(null, handle), ++selectionIntent);
      }
    } catch (error) {
      if (error.name === 'AbortError' || picker !== pickerIntent || intent !== selectionIntent || disposed) return;
      if (error.name === 'NotSupportedError' || error.name === 'SecurityError') fileInput.click();
      else report(`Could not open PDF: ${error.message}`);
    }
  });
  listen(fileInput, 'change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = ''; // Choosing the same pathname again must trigger change.
    if (file) await selectFile(fileSource(file), ++selectionIntent);
  });
  const hasFiles = transfer => transfer && (transfer.files?.length ||
    Array.from(transfer.types || []).includes('Files') || Array.from(transfer.items || []).some(item => item.kind === 'file'));
  listen(wrapper, 'dragover', event => { if (hasFiles(event.dataTransfer)) event.preventDefault(); });
  listen(wrapper, 'drop', async event => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    const intent = ++selectionIntent;
    const file = event.dataTransfer.files?.[0];
    const item = Array.from(event.dataTransfer.items || []).find(item => item.kind === 'file');
    // Request the handle during the event, before awaiting anything.
    let handle;
    try { handle = await item?.getAsFileSystemHandle?.(); } catch { /* Ordinary drop remains available. */ }
    if (handle?.kind === 'file' || file) await selectFile(fileSource(file, handle?.kind === 'file' ? handle : null), intent);
  });

  function updateHistorySource() {
    if (!controller.active) return;
    if (historySource !== controller.source) {
      backViews.length = forwardViews.length = 0;
      historySource = controller.source;
      syncPageNumber();
    } else {
      // A regenerated file can have fewer pages than the previous snapshot.
      const last = controller.active.doc.numPages;
      for (const stack of [backViews, forwardViews]) {
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].page > last) stack.splice(i, 1);
        }
      }
    }
  }

  const sameView = (a, b) => Object.keys(a).every(key => a[key] === b[key]);
  function saveView(stack, view) {
    if (stack.length === 100) stack.shift();
    stack.push(view);
  }

  function queueHistoryNavigation(change, options) {
    pendingHistory++;
    return controller.navigate(change, options).finally(() => { pendingHistory--; });
  }

  function navigateWithHistory(change, options) {
    return queueHistoryNavigation(change, { ...options, onCommit(before, after) {
      if (sameView(before, after)) return;
      saveView(backViews, before);
      forwardViews.length = 0;
    } });
  }

  function restoreHistory(from, to) {
    let index;
    const before = getView(), source = controller.source;
    const hasTarget = from.some(view => !sameView(before, view));
    const intent = ++pageIntentSerial;
    if (hasTarget) pageIntent = intent;
    return queueHistoryNavigation(current => {
      index = from.findLastIndex(view => !sameView(current, view));
      // A history entry created by queued work cannot take priority over a
      // newer explicit page choice. An empty stack never claims the intent.
      if (index < 0 || (!hasTarget && pageIntent > intent)) return {};
      if (!hasTarget) pageIntent = intent;
      return from[index];
    }, { guard: () => !disposed && controller.source === source, onCommit(before) {
      from.splice(index);
      saveView(to, before);
    } });
  }

  function clearPageJumpError() {
    pageNumber.removeAttribute('aria-invalid');
    pageJumpStatus.textContent = '';
  }
  function syncPageNumber() {
    pageDraft = false;
    pageNumber.value = String(page);
    clearPageJumpError();
  }
  listen(pageNumber, 'input', () => {
    pageDraft = true;
    pageFieldRevision++;
    clearPageJumpError();
  });
  listen(el('pageJump'), 'submit', async event => {
    event.preventDefault();
    if (!controller.active) return;
    const value = pageNumber.value.trim(), requested = Number(value);
    const last = controller.active.doc.numPages;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(requested) || requested < 1 || requested > last) {
      pageNumber.setAttribute('aria-invalid', 'true');
      pageJumpStatus.textContent = `Enter a page number from 1 to ${last}.`;
      return;
    }
    clearPageJumpError();
    pageDraft = false;
    const source = controller.source, revision = ++pageFieldRevision;
    // Finish number editing so the page shortcuts work immediately after Enter.
    if (doc.activeElement === pageNumber) goPage.focus({ preventScroll: true });
    await choosePage(() => ({ page: requested, x: 0, y: 0, containerX: 0, containerY: 0 }), {
      guard: () => !disposed && controller.source === source && requested <= controller.active.doc.numPages,
    });
    if (!disposed && !pageDraft && pageFieldRevision === revision) syncPageNumber();
  });

  const navigate = change => controller.navigate(change);
  function choosePage(change, options) {
    // Supersede pending panel work while keeping ordinary queued turns relative.
    beginPageChoice();
    return navigateWithHistory(change, options);
  }
  const turnPage = delta => choosePage(view => ({ page: view.page + delta }));
  function turnScreen(direction) {
    return choosePage(view => {
      const { top, end, height } = readingBounds();
      const remaining = direction > 0 ? end - view.y : view.y - top;
      if (remaining > 1) {
        const step = Math.min(remaining, 0.9 * height);
        win.scrollTo(view.x, view.y + direction * step);
        // The current bitmap is still valid. No render or history entry.
        return {};
      }
      const next = view.page + direction;
      if (next < 1 || next > controller.active.doc.numPages) return {};
      return { page: next, containerY: 0, readingEdge: direction > 0 ? 'start' : 'end' };
    });
  }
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
  function openHelp() {
    if (help.open) return;
    helpInvoker = doc.activeElement;
    help.showModal();
    closeHelpButton.focus({ preventScroll: true });
  }
  function closeHelp() {
    if (!help.open) return;
    help.close();
    const target = helpInvoker?.isConnected && helpInvoker !== doc.body ? helpInvoker : helpButton;
    target.focus({ preventScroll: true });
    helpInvoker = null;
  }
  listen(helpButton, 'click', openHelp);
  listen(closeHelpButton, 'click', closeHelp);
  listen(help, 'click', event => { if (event.target === help) closeHelp(); });
  listen(help, 'cancel', event => { event.preventDefault(); closeHelp(); });
  let shortcutActions = new Map();
  const toolbarShortcuts = new Set(['prevPage', 'nextPage', 'prevScreen', 'nextScreen', 'firstPage', 'lastPage', 'back', 'forward', 'mode']);
  const pageShortcuts = {
    prevPage: () => turnPage(-1),
    nextPage: () => turnPage(1),
    prevScreen: () => turnScreen(-1),
    nextScreen: () => turnScreen(1),
    firstPage: () => choosePage({ page: 1 }),
    lastPage: () => choosePage(() => ({ page: controller.active.doc.numPages })),
    zoomIn: () => zoom(1),
    zoomOut: () => zoom(-1),
    scrollUp: () => win.scrollBy(0, -40),
    scrollDown: () => win.scrollBy(0, 40),
  };
  function installShortcuts(overrides) {
    const { actions, bindings } = resolveKeybindings(overrides);
    const rows = [];
    for (const [action, chords] of bindings) {
      const [label] = SHORTCUTS[action];
      const keys = chords.map(displayChord).join(', ');
      const row = doc.createElement('li');
      row.textContent = label + ' — ' + (keys || 'No shortcut');
      rows.push(row);
      const button = action === 'help' ? helpButton : ['prevPage', 'nextPage'].includes(action) ? el(action) : null;
      if (button) button.title = keys ? label + ' (' + keys + ')' : label;
    }
    el('keyboardShortcuts').replaceChildren(...rows);
    shortcutActions = actions;
  }

  listen(doc, 'keydown', event => {
    if (pendingExternalLink) {
      if (event.key === 'Escape') { event.preventDefault(); closeExternalLink(); }
      return;
    }
    if (help.open) {
      if (event.key === 'Escape') { event.preventDefault(); closeHelp(); }
      return;
    }
    if (event.defaultPrevented || event.isComposing || isTextEditing(event.target)) return;
    const action = shortcutActions.get(eventChord(event));
    if (!action) return;
    if (isEditable(event.target) && (event.key.startsWith('Arrow') || !toolbarShortcuts.has(action))) return;
    if (action === 'mode') {
      event.preventDefault();
      if (!event.repeat) {
        const modes = Array.from(modeSelect.options, option => option.value);
        setMode(modes[(modes.indexOf(mode) + 1) % modes.length]);
      }
      return;
    }
    if (action === 'reload') { event.preventDefault(); return controller.reload(); }
    if (action === 'help') { event.preventDefault(); openHelp(); return; }
    if (!controller.active) return;
    if (action === 'back' || action === 'forward') {
      const [from, to] = action === 'back' ? [backViews, forwardViews] : [forwardViews, backViews];
      if (!from.length && !pendingHistory) return;
      event.preventDefault();
      return restoreHistory(from, to);
    }
    if (Object.hasOwn(CROSSHAIR_STEPS, action)) {
      if (mode !== 'coordinates') return;
      const [dx, dy] = CROSSHAIR_STEPS[action];
      event.preventDefault();
      updateOverlays(lastX + dx, lastY + dy);
      return;
    }
    event.preventDefault();
    return pageShortcuts[action]();
  });

  let touchGesture, suppressTouchClick = false;
  const distance = touches => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  const scaledZoom = (scale, ratio) => Math.max(.1, Math.min(12, scale * ratio));
  const touchIsCurrent = gesture => !disposed && gesture?.mode === mode && gesture.generation === viewGeneration;
  const linkTouch = (event, contact) => ({
    button: 0, pointerId: contact.identifier, timeStamp: event.timeStamp,
    altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
  });
  const readTouch = event => event.pointerType === 'touch' && touchGesture?.mode === 'read';
  listen(wrapper, 'pointerdown', event => {
    if (event.pointerType === 'touch' && event.isPrimary === false) return;
    suppressTouchClick = false;
    pointerView = { mode, generation: viewGeneration };
    if (mode === 'read' && !readTouch(event)) surface.beginLinkGesture(event, eventPoint(event));
  });
  listen(wrapper, 'pointermove', event => {
    if (mode !== 'read') return;
    hoverPoint = event.pointerType !== 'touch' && !event.buttons ?
      { clientX: event.clientX, clientY: event.clientY } : null;
    updateLinkHover();
    if (!readTouch(event)) surface.moveLinkGesture(event, eventPoint(event));
  });
  listen(wrapper, 'pointerup', event => {
    if (mode === 'read' && !readTouch(event)) return surface.endLinkGesture(event, eventPoint(event));
  });
  listen(wrapper, 'pointercancel', event => {
    if (event.pointerType === 'touch' && mode === 'read') log('Touch pointer canceled');
    surface.cancelLinkGesture();
    clearLinkHover();
  });
  listen(wrapper, 'pointerleave', event => {
    if (!readTouch(event)) surface.leaveLinkGesture();
    clearLinkHover();
  });
  listen(wrapper, 'contextmenu', surface.cancelLinkGesture);
  listen(wrapper, 'dragstart', surface.cancelLinkGesture);
  // Document listeners see contacts that started outside the page too.
  listen(doc, 'touchstart', event => {
    const touches = Array.from(event.touches);
    const pageTouches = touches.filter(contact => wrapper.contains(contact.target));
    const allOnPage = pageTouches.length === touches.length;
    if (event.changedTouches.length === touches.length) {
      // Every contact in this event is new, even if an old target was removed
      // before its final touchend could reach the document.
      touchGesture = coordinatePinch = null;
      if (controller.active && allOnPage) {
        suppressTouchClick = false;
        touchGesture = { mode, generation: viewGeneration, first: touches[0] };
        if (mode === 'read' && touches.length === 1) {
          const first = touches[0];
          traceTouch('Touch start', first);
          surface.beginLinkGesture(linkTouch(event, first), eventPoint(first));
        }
      }
    }
    if (touches.length < 2) return;
    if (touchGesture || pageTouches.length) {
      suppressTouchClick = true;
      surface.cancelLinkGesture();
    }
    const gesture = touchGesture;
    if (!touchIsCurrent(gesture) || !allOnPage || touches.length !== 2 ||
        gesture.secondId !== undefined ||
        !touches.some(contact => contact.identifier === gesture.first.identifier)) {
      touchGesture = coordinatePinch = null;
      return;
    }
    gesture.secondId = touches.find(contact => contact.identifier !== gesture.first.identifier).identifier;
    gesture.distance = distance(touches);
    gesture.scale = scale;
    if (mode === 'coordinates') coordinatePinch = gesture;
    event.preventDefault();
  }, { passive: false, capture: true });
  listen(wrapper, 'touchmove', event => {
    const gesture = touchGesture;
    if (!touchIsCurrent(gesture)) return;
    if (mode === 'read' && gesture.secondId === undefined && event.touches.length === 1) {
      const first = event.touches[0];
      surface.moveLinkGesture(linkTouch(event, first), eventPoint(first));
      return;
    }
    if (gesture.secondId === undefined || event.touches.length !== 2) return;
    const touches = Array.from(event.touches);
    if (!touches.some(contact => contact.identifier === gesture.first.identifier) ||
        !touches.some(contact => contact.identifier === gesture.secondId)) return;
    event.preventDefault();
    const next = distance(touches);
    if (!next || !gesture.distance) { gesture.distance = next; return; }
    const ratio = next / gesture.distance;
    if (ratio <= 1.1 && ratio >= .9) return;
    gesture.distance = next;
    if (mode === 'coordinates') {
      // A queued zoom can advance its own gesture only after a successful commit.
      return controller.navigate(view => ({ scale: scaledZoom(view.scale, ratio), coordinatePinch: gesture }),
        { guard: () => coordinatePinch === gesture && touchIsCurrent(gesture) });
    }
    // A touch keeps its initial text span as its event target. Commit after both
    // fingers lift so replacing that span cannot interrupt the pinch.
    gesture.scale = scaledZoom(gesture.scale, ratio);
  }, { passive: false });
  listen(doc, 'touchend', event => {
    const gesture = touchGesture;
    if (!event.touches.length) touchGesture = null;
    if (gesture?.secondId !== undefined) event.preventDefault();
    if (event.touches.length || !touchIsCurrent(gesture)) return;
    if (gesture.secondId !== undefined) {
      if (mode === 'read' && gesture.scale !== scale) {
        return controller.navigate({ scale: gesture.scale }, { guard: () => touchIsCurrent(gesture) });
      }
    } else {
      const released = Array.from(event.changedTouches).find(contact => contact.identifier === gesture.first.identifier);
      if (!released) return;
      if (mode === 'read') {
        traceTouch('Touch end', released);
        return surface.endLinkGesture(linkTouch(event, released), eventPoint(released), () => {
          log('Touch accepted as a PDF link');
          event.preventDefault();
          suppressTouchClick = true;
        });
      }
      const delta = released.clientX - gesture.first.clientX;
      if (Math.abs(delta) > 50) return turnPage(delta > 0 ? -1 : 1);
    }
  }, { passive: false, capture: true });
  listen(doc, 'touchcancel', () => {
    if (touchGesture?.mode === 'read') log('Touch sequence canceled');
    surface.cancelLinkGesture();
    touchGesture = coordinatePinch = null;
  }, { capture: true });

  setMode(modeSelect.value);

  // The initial source response also carries the administrator's shortcut settings.
  const initialIntent = selectionIntent;
  const ready = (async () => {
    startup('Checking for a PDF on the server…');
    let status;
    try {
      status = await metadata(true);
      if (!disposed) installShortcuts(status.keybindings);
    } catch (error) {
      if (!disposed) {
        const row = doc.createElement('li');
        row.textContent = 'Keyboard shortcuts unavailable. Reload the tab to retry.';
        el('keyboardShortcuts').replaceChildren(row);
      }
      if (selectionIntent === initialIntent && !disposed) startup(`Could not check the server PDF: ${error.message}`);
      return;
    }
    if (selectionIntent !== initialIntent || disposed) return;
    if (!status.available) {
      startup('Choose or drop a PDF to get started.');
      return;
    }
    startup('Reading the PDF from the server…');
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
      disposed = true; selectionIntent++; viewGeneration++;
      cancelInitialRetry?.();
      syncAutoRefresh(); win.clearInterval(interval); win.clearTimeout(copyTimeout);
      for (const remove of listeners) remove();
      controller.epoch++; controller._abort?.abort();
      surface.dispose();
      closeExternalLink();
      closeHelp();
      panels.dispose();
      if (controller.active) void controller.dispose(controller.active);
    } };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  import('./pdfjs/pdf.mjs').then(pdfjsLib => createViewer({ pdfjsLib })).catch(error => {
    document.getElementById('startupStatus').textContent = `PDF.js could not start: ${error.message}`;
  });
}
