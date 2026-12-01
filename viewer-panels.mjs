/** Navigation for the PDF currently committed in the main viewer. */
import { resolveDestination } from './viewer-links.mjs';

const THUMBNAIL_ROW_HEIGHT = 128;
const THUMBNAIL_WIDTH = 128;
const THUMBNAIL_HEIGHT = 96;
const MIN_COLUMN_PERCENT = 10;
const MAX_COLUMN_PERCENT = 50;
const MAX_BOOKMARKS = 2048;
const MAX_BOOKMARK_DEPTH = 32;

export async function resolveBookmarkPage(pdf, destination, isValidExplicitDest, current = () => true) {
  return (await resolveDestination(pdf, destination, isValidExplicitDest, current))?.page ?? null;
}

export function createNavigationPanels({ doc, win, goToPage, isValidExplicitDest, beginPageChoice }) {
  const el = id => doc.getElementById(id);
  const column = el('navigationColumn'), separator = el('navigationResize');
  const thumbnailsToggle = el('thumbnailsToggle'), thumbnailsPanel = el('thumbnailsPanel');
  const thumbnailViewport = el('thumbnailsViewport'), thumbnailRows = el('thumbnailsRows');
  const thumbnailStatus = el('thumbnailsStatus');
  const bookmarksToggle = el('bookmarksToggle'), bookmarksPanel = el('bookmarksPanel');
  const bookmarksList = el('bookmarksList'), bookmarksStatus = el('bookmarksStatus');
  const empty = 'Open a PDF to use this panel.';
  const rows = new Map();
  const listeners = [];
  let pdf = null, page = 0, disposed = false, columnPercent = 20, drag = null;
  let thumbnailSession = null, thumbnailJob = null, thumbnailUpdateQueued = false, revealPage = false;
  let bookmarkSession = null, outline;
  thumbnailRows.style.setProperty('--thumbnail-row-height', `${THUMBNAIL_ROW_HEIGHT}px`);

  function listen(target, event, callback) {
    target.addEventListener(event, callback);
    listeners.push(() => target.removeEventListener(event, callback));
  }

  function resize(percent) {
    columnPercent = Math.max(MIN_COLUMN_PERCENT, Math.min(MAX_COLUMN_PERCENT, Math.round(percent)));
    column.style.width = `${columnPercent}vw`;
    separator.setAttribute('aria-valuenow', columnPercent);
    separator.setAttribute('aria-valuetext', `${columnPercent}% of window width`);
  }

  function endDrag(event) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const id = drag.id;
    drag = null;
    if (separator.hasPointerCapture(id)) separator.releasePointerCapture(id);
  }

  function syncVisibility(toggle, panel) {
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    const hidden = thumbnailsPanel.hidden && bookmarksPanel.hidden;
    column.hidden = separator.hidden = hidden;
    if (hidden) endDrag();
  }

  resize(columnPercent);
  listen(separator, 'pointerdown', event => {
    if (separator.hidden || event.button !== 0 || drag) return;
    separator.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, percent: columnPercent };
    separator.focus({ preventScroll: true });
    event.preventDefault();
  });
  listen(separator, 'pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.percent + 100 * (event.clientX - drag.x) / win.innerWidth);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(separator, event, endDrag);
  listen(separator, 'keydown', event => {
    if (separator.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    resize(columnPercent + (event.key === 'ArrowRight' ? 5 : -5));
  });

  function releaseCanvas(canvas) {
    if (canvas) canvas.width = canvas.height = 0;
  }

  function moveFocusWithin(from, to) {
    if (from.contains(doc.activeElement)) to.focus({ preventScroll: true });
  }

  function removeRow(number, row) {
    rows.delete(number);
    row.element.remove();
    row.button.removeEventListener('click', row.activate);
    if (thumbnailJob?.row === row) {
      try { thumbnailJob.render?.cancel(); } catch { /* The worker still consumes the result. */ }
    }
    releaseCanvas(row.canvas);
  }

  function resetThumbnails() {
    thumbnailSession = !thumbnailsPanel.hidden && pdf ? { pdf } : null;
    if (thumbnailSession) moveFocusWithin(thumbnailRows, thumbnailViewport);
    else if (!thumbnailsPanel.hidden) moveFocusWithin(thumbnailViewport, thumbnailsPanel);
    for (const [number, row] of rows) removeRow(number, row);
    thumbnailViewport.hidden = !thumbnailSession;
    thumbnailStatus.textContent = !pdf && !thumbnailsPanel.hidden ? empty : '';
    thumbnailRows.style.height = `${thumbnailSession ? pdf.numPages * THUMBNAIL_ROW_HEIGHT : 0}px`;
    thumbnailViewport.scrollTop = 0;
    if (thumbnailSession) queueThumbnails(true);
  }

  function queueThumbnails(reveal = false) {
    if (!thumbnailSession) return;
    revealPage ||= reveal;
    if (thumbnailUpdateQueued) return;
    thumbnailUpdateQueued = true;
    queueMicrotask(() => {
      thumbnailUpdateQueued = false;
      const reveal = revealPage;
      revealPage = false;
      if (!thumbnailSession) return;
      try {
        showThumbnails(reveal);
      } catch (error) {
        thumbnailStatus.textContent = `Could not show thumbnails: ${error.message}`;
      }
    });
  }

  function showThumbnails(reveal) {
    const viewportHeight = thumbnailViewport.clientHeight;
    if (!viewportHeight) return;
    if (reveal) {
      const top = (page - 1) * THUMBNAIL_ROW_HEIGHT;
      const bottom = top + THUMBNAIL_ROW_HEIGHT;
      if (top < thumbnailViewport.scrollTop) thumbnailViewport.scrollTop = top;
      else if (bottom > thumbnailViewport.scrollTop + viewportHeight) thumbnailViewport.scrollTop = bottom - viewportHeight;
    }
    const top = thumbnailViewport.scrollTop;
    const start = Math.max(1, Math.floor(top / THUMBNAIL_ROW_HEIGHT));
    const end = Math.min(pdf.numPages, Math.ceil((top + viewportHeight) / THUMBNAIL_ROW_HEIGHT) + 1);
    for (const [number, row] of rows) {
      if (number < start || number > end) {
        moveFocusWithin(row.element, thumbnailViewport);
        removeRow(number, row);
      }
    }
    // Insert only missing rows. Keeping an overlapping button in place preserves focus.
    let next = null;
    for (let number = end; number >= start; number--) {
      const row = rows.get(number) ?? addRow(number, next);
      if (number === page) row.button.setAttribute('aria-current', 'page');
      else row.button.removeAttribute('aria-current');
      next = row.element;
    }
    void renderThumbnails();
  }

  function addRow(number, next) {
    const session = thumbnailSession;
    const element = doc.createElement('li'), button = doc.createElement('button');
    const row = { element, button, state: 'queued', canvas: null };
    element.className = 'thumbnailRow';
    element.style.top = `${(number - 1) * THUMBNAIL_ROW_HEIGHT}px`;
    button.type = 'button';
    button.setAttribute('aria-label', `Page ${number}`);
    button.textContent = String(number);
    row.activate = async () => {
      if (thumbnailSession !== session || rows.get(number) !== row) return;
      const latestChoice = beginPageChoice();
      const current = () => thumbnailSession === session && latestChoice();
      thumbnailStatus.textContent = '';
      const report = message => { if (current()) thumbnailStatus.textContent = message; };
      try {
        await goToPage(session.pdf, number, current, report);
      } catch (error) {
        report(`Could not display this page: ${error.message}`);
      }
    };
    button.addEventListener('click', row.activate);
    element.appendChild(button);
    thumbnailRows.insertBefore(element, next);
    rows.set(number, row);
    return row;
  }

  async function renderThumbnails() {
    if (thumbnailJob) return;
    // Map insertion order can differ from visual order after scrolling.
    const queued = [...rows].filter(([, row]) => row.state === 'queued');
    queued.sort(([a], [b]) => Math.abs(a - page) - Math.abs(b - page) || a - b);
    if (!queued.length) return;
    const [number, row] = queued[0], session = thumbnailSession;
    const job = { row, render: null };
    thumbnailJob = job;
    row.state = 'working';
    const current = () => thumbnailSession === session && rows.get(number) === row;
    let pdfPage, canvas;
    try {
      pdfPage = await session.pdf.getPage(number);
      if (!current()) return;
      const original = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(THUMBNAIL_WIDTH / original.width, THUMBNAIL_HEIGHT / original.height);
      const viewport = pdfPage.getViewport({ scale });
      canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, Math.min(THUMBNAIL_WIDTH, Math.ceil(viewport.width)));
      canvas.height = Math.max(1, Math.min(THUMBNAIL_HEIGHT, Math.ceil(viewport.height)));
      canvas.setAttribute('aria-hidden', 'true');
      job.render = pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport });
      await job.render.promise;
      if (!current()) return;
      row.button.insertBefore(canvas, row.button.firstChild);
      row.canvas = canvas;
      canvas = null;
    } catch (error) {
      if (current()) row.button.title = `Page ${number} preview unavailable: ${error.message}`;
    } finally {
      row.state = 'done';
      releaseCanvas(canvas);
      // PDF.js delays public cleanup while the main viewer is rendering this page.
      if (pdfPage && pdf === session.pdf) {
        try { pdfPage.cleanup?.(); } catch { /* Cleanup must not strand later previews. */ }
      }
      thumbnailJob = null;
      void renderThumbnails();
    }
  }

  function validAction(item) {
    return (typeof item.dest === 'string' || Array.isArray(item.dest)) &&
      !item.url && !item.unsafeUrl && !item.action && !item.attachment && !item.setOCGState;
  }

  async function activateBookmark(session, destination, button) {
    if (bookmarkSession !== session || button.getAttribute('aria-disabled') === 'true') return;
    const latestChoice = beginPageChoice();
    const current = () => bookmarkSession === session && latestChoice();
    const report = message => { if (current()) bookmarksStatus.textContent = message; };
    report('');
    try {
      const target = await resolveBookmarkPage(session.pdf, destination, isValidExplicitDest, current);
      if (!current()) return;
      if (target === null) {
        button.setAttribute('aria-disabled', 'true');
        report('Bookmark page unavailable.');
        return;
      }
      await goToPage(session.pdf, target, current, report);
    } catch (error) {
      report(`Bookmark page unavailable: ${error.message}`);
    }
  }

  function fillOutline(list, entries, session, budget, depth = 0) {
    for (const item of entries) {
      if (!budget.remaining || depth >= MAX_BOOKMARK_DEPTH) {
        budget.limited = true;
        return;
      }
      budget.remaining--;
      const row = doc.createElement('li');
      const navigable = validAction(item);
      const label = doc.createElement(navigable ? 'button' : 'span');
      label.textContent = item.title || 'Untitled bookmark';
      if (navigable) {
        label.type = 'button';
        label.addEventListener('click', () => activateBookmark(session, item.dest, label));
      }
      row.appendChild(label);
      if (item.items?.length) {
        const children = doc.createElement('ul');
        fillOutline(children, item.items, session, budget, depth + 1);
        row.appendChild(children);
      }
      list.appendChild(row);
    }
  }

  async function showBookmarks(session) {
    try {
      const entries = outline ?? await session.pdf.getOutline() ?? [];
      if (bookmarkSession !== session) return;
      const budget = { remaining: MAX_BOOKMARKS, limited: false };
      fillOutline(bookmarksList, entries, session, budget);
      outline = entries;
      bookmarksStatus.textContent = budget.limited ? 'Some PDF bookmarks were omitted because the outline exceeded the display limit.' :
        entries.length ? '' : 'No bookmarks';
      bookmarksList.hidden = !entries.length;
    } catch (error) {
      if (bookmarkSession !== session) return;
      bookmarksList.replaceChildren();
      bookmarksStatus.textContent = `Could not read bookmarks: ${error.message}`;
    }
  }

  function resetBookmarks() {
    bookmarkSession = !bookmarksPanel.hidden && pdf ? { pdf } : null;
    if (!bookmarksPanel.hidden) moveFocusWithin(bookmarksList, bookmarksPanel);
    bookmarksList.replaceChildren();
    bookmarksList.hidden = true;
    bookmarksList.scrollTop = 0;
    bookmarksStatus.textContent = bookmarksPanel.hidden ? '' : pdf ? 'Loading bookmarks…' : empty;
    const session = bookmarkSession;
    if (session) queueMicrotask(() => {
      if (bookmarkSession === session) void showBookmarks(session);
    });
  }

  listen(thumbnailsToggle, 'click', () => {
    if (!thumbnailsPanel.hidden) moveFocusWithin(thumbnailsPanel, thumbnailsToggle);
    thumbnailsPanel.hidden = !thumbnailsPanel.hidden;
    syncVisibility(thumbnailsToggle, thumbnailsPanel);
    resetThumbnails();
  });
  listen(bookmarksToggle, 'click', () => {
    if (!bookmarksPanel.hidden) moveFocusWithin(bookmarksPanel, bookmarksToggle);
    bookmarksPanel.hidden = !bookmarksPanel.hidden;
    syncVisibility(bookmarksToggle, bookmarksPanel);
    resetBookmarks();
  });
  listen(thumbnailViewport, 'scroll', () => queueThumbnails());
  listen(win, 'resize', () => queueThumbnails());

  return {
    setDocument(next, currentPage) {
      if (disposed || next === pdf) return;
      pdf = next;
      page = currentPage;
      outline = undefined;
      resetThumbnails();
      resetBookmarks();
    },
    setPage(currentPage) {
      if (disposed || currentPage === page) return;
      page = currentPage;
      queueThumbnails(true);
    },
    dispose() {
      disposed = true;
      pdf = null;
      outline = undefined;
      thumbnailsPanel.hidden = bookmarksPanel.hidden = true;
      syncVisibility(thumbnailsToggle, thumbnailsPanel);
      syncVisibility(bookmarksToggle, bookmarksPanel);
      resetThumbnails();
      resetBookmarks();
      for (const remove of listeners) remove();
    },
  };
}
