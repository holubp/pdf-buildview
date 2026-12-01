/** Source-independent coordinates and transactional PDF replacement. */
export function formatCoordinates(x, y, scale, unit = 'cm', parentheses = true) {
  const factor = { cm: 2.54 / 72, mm: 25.4 / 72, in: 1 / 72 }[unit];
  if (!factor || !Number.isFinite(scale) || scale <= 0) throw Error('Invalid units or zoom');
  const text = `${(x / scale * factor).toFixed(2)}${unit},${(y / scale * factor).toFixed(2)}${unit}`;
  return parentheses ? `(${text})` : text;
}

export function isEditable(target) {
  return target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName);
}

export function isReloadKey(event) {
  return event.key?.toLowerCase() === 'r' && !isEditable(event.target) &&
    !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
}

export const SNAPSHOT_WARNING = "Reload failed: this file cannot be re-read directly in this browser. Choose or drop the updated PDF again, or restart the server with: sh run.sh '/path/to/document.pdf'.";

export function validateEnvelope(bytes) {
  // PDF.js can recover some truncated files. Do not publish unfinished output
  // merely because its first page can be recovered.
  const decoder = new TextDecoder('latin1');
  if (!decoder.decode(bytes.subarray(0, 1024)).includes('%PDF-') ||
      !/%%EOF[\x00\t\n\f\r ]*$/.test(decoder.decode(bytes.subarray(-1024)))) {
    throw Error('PDF is unfinished or corrupt (missing PDF header or end marker)');
  }
}

const MAX_PDF_MIB = 256;
const MAX_PDF_BYTES = MAX_PDF_MIB * 1024 * 1024;

function checkPDFSize(length) {
  if (length > MAX_PDF_BYTES) throw Error(`PDF exceeds the viewer file size limit (${MAX_PDF_MIB} MiB)`);
}

async function readPDFResponse(response) {
  const rawLength = response.headers.get('Content-Length');
  const declared = rawLength === null ? NaN : Number(rawLength);
  if (declared > MAX_PDF_BYTES) {
    await response.body?.cancel().catch(() => {});
    checkPDFSize(declared);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    checkPDFSize(bytes.length);
    return bytes;
  }

  // The launcher sends an uncompressed snapshot with an exact length.
  // Write into its final buffer directly so chunks can be collected as we read.
  const encoding = response.headers.get('Content-Encoding');
  const fixed = (!encoding || encoding.toLowerCase() === 'identity') && Number.isSafeInteger(declared) && declared >= 0
    ? new Uint8Array(declared) : null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = length + value.byteLength;
      checkPDFSize(end);
      if (fixed) {
        if (end > fixed.length) throw Error('PDF exceeds its declared response length');
        fixed.set(value, length);
      } else {
        chunks.push(value);
      }
      length = end;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (fixed) {
    if (length !== fixed.length) throw Error('PDF is shorter than its declared response length');
    return fixed;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function fileSource(file, handle = null) {
  return {
    kind: handle ? 'handle' : 'snapshot', reloadable: Boolean(handle),
    async read() {
      const current = handle ? await handle.getFile() : file;
      checkPDFSize(current.size);
      return { bytes: new Uint8Array(await current.arrayBuffer()), version: null };
    },
  };
}

export function serverSource(fetcher) {
  return {
    kind: 'server', reloadable: true,
    async read(signal) {
      const response = await fetcher('/api/pdf', { cache: 'no-store', signal });
      if (!response.ok) {
        const error = Error(await response.text() || `PDF request failed (${response.status})`);
        error.busy = response.status === 503;
        throw error;
      }
      return { bytes: await readPDFResponse(response), version: response.headers.get('X-PDF-Version') };
    },
  };
}

export class ReloadController {
  constructor({ getView, prepare, commit, report, onSource = () => {} }) {
    Object.assign(this, { getView, prepare, commit, report, onSource });
    this.source = null;
    this.active = null;
    this.version = null;
    this.epoch = 0;
    this._queue = Promise.resolve();
    this._reloading = null;
    this.lastBusy = false;
  }

  enqueue(work) {
    const pending = this._queue.then(work);
    this._queue = pending.catch(() => {});
    return pending;
  }

  select(source, { retain = true } = {}) {
    const epoch = ++this.epoch;
    this._abort?.abort();
    this._reloading = null;
    // Until a PDF commits, keep the latest attempt retryable. A configured
    // server remains the retry source while a local replacement is attempted.
    if (!this.active && this.source?.kind !== 'server') {
      this.source = source;
      this.onSource(source);
    }
    return this.enqueue(() => this.replace(source, epoch, { retain }));
  }

  reload({ guard } = {}) {
    if (!this.source?.reloadable) {
      this.report(SNAPSHOT_WARNING);
      return Promise.resolve(false);
    }
    if (this._reloading) {
      // An explicit reread can share the fetch without inheriting poll opt-out.
      if (!guard) this._reloading.guard = undefined;
      return this._reloading.promise;
    }
    const epoch = this.epoch, source = this.source;
    const request = { guard };
    request.promise = this.enqueue(() => this.replace(source, epoch, {
      retain: true, guard: () => this.source === source && (!request.guard || request.guard()),
    }));
    this._reloading = request;
    request.promise.finally(() => { if (this._reloading === request) this._reloading = null; });
    return request.promise;
  }

  async replace(source, epoch, { retain, guard = () => true }) {
    const current = () => epoch === this.epoch && guard();
    if (!current()) return false;
    let candidate;
    this.lastBusy = false;
    const abort = new AbortController();
    this._abort = abort;
    try {
      const { bytes, version = null } = await source.read(abort.signal);
      if (!current()) return false;
      validateEnvelope(bytes);
      // Capture the view after the read, so scrolling while waiting is retained.
      const view = this.getView();
      if (!retain) Object.assign(view, { page: 1, x: 0, y: 0, containerX: 0, containerY: 0 });
      candidate = await this.prepare(bytes, view);
      if (!current()) { await this.dispose(candidate); return false; }
      // Account for scrolling while PDF.js parsed/rendered the staged candidate.
      if (retain) {
        const latest = this.getView();
        for (const key of ['x', 'y', 'containerX', 'containerY']) view[key] = latest[key];
      }
      this.commit(candidate, view);
      const old = this.active;
      this.active = { ...candidate, bytes };
      this.source = source;
      this.version = version;
      this.report('');
      this.onSource(source);
      if (old) await this.dispose(old);
      return true;
    } catch (error) {
      if (candidate) await this.dispose(candidate);
      if (current()) {
        this.lastBusy = Boolean(error.busy);
        this.report(`Reload failed: ${error.message}. Keeping the last readable PDF, if available. Retry with R or enable Auto-refresh for the server PDF.`);
      }
      return false;
    } finally {
      if (this._abort === abort) this._abort = null;
    }
  }

  async dispose(candidate) {
    candidate.release?.();
    try { await candidate.destroy?.(); } catch { /* A retired worker cannot invalidate the active document. */ }
  }

  navigate(change, { guard, reportError = this.report, onCommit } = {}) {
    const epoch = this.epoch;
    const current = () => epoch === this.epoch && (!guard || guard());
    return this.enqueue(async () => {
      if (!this.active || !current()) return false;
      let candidate, before;
      try {
        before = this.getView();
        const view = { ...before, ...(typeof change === 'function' ? change(before) : change) };
        view.page = Math.min(Math.max(1, view.page), this.active.doc?.numPages ?? Infinity);
        if (!view.linkDestination && Object.keys(before).every(key => before[key] === view[key])) return true;
        candidate = await this.prepare(this.active.bytes, view, this.active);
        if (!current()) { candidate.release?.(); return false; }
        this.commit(candidate, view);
        this.active = { ...candidate, bytes: this.active.bytes };
        // Navigating the retained document must not hide a failed-reload warning.
      } catch (error) {
        candidate?.release?.();
        if (!guard || current()) reportError(`Could not display this page: ${error.message}`);
        return false;
      }
      onCommit?.(before, this.getView());
      return true;
    });
  }
}

/** One tick at a time; the DOM layer owns the one-second timer. */
export class AutoRefresh {
  constructor(controller, metadata, report, now = () => performance.now()) {
    Object.assign(this, { controller, metadata, report, now });
    this.enabled = false;
    this.generation = 0;
    this.busy = false;
  }

  setEnabled(enabled) { this.enabled = enabled; this.generation++; }

  async tick() {
    const c = this.controller;
    if (!this.enabled || this.busy || c.source?.kind !== 'server') return;
    const generation = this.generation, epoch = c.epoch, source = c.source;
    const current = () => this.enabled && generation === this.generation && epoch === c.epoch && source === c.source;
    this.busy = true;
    try {
      const status = await this.metadata();
      if (!current()) return;
      if (!status.ready) {
        this.report('Reload pending: PDF is unavailable or still being written. Keeping the last readable PDF; waiting to retry.');
      } else if (status.version !== c.version) {
        const failure = this.failure;
        const repeated = failure?.source === source && failure.epoch === epoch &&
          failure.version === status.version;
        if (repeated && this.now() < failure.until) return;
        const loaded = await c.reload({ guard: current });
        if (!current()) return;
        const delay = repeated ? Math.min(failure.delay * 2, 30000) : 4000;
        this.failure = loaded || c.lastBusy ? null :
          { source, epoch, version: status.version, delay, until: this.now() + delay };
      } else {
        this.failure = null;
      }
    } catch (error) {
      if (current()) this.report(`Reload failed: ${error.message}. Keeping the last readable PDF; waiting to retry.`);
    } finally { this.busy = false; }
  }
}
