/** Real vendored PDF.js parsing in Node; no browser canvas rendering is claimed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePdf } from './fixtures/interaction-pdf.mjs';

// This suite uses no matrix operations or canvas rendering. The browser library
// constructs an unused identity matrix during import; Node has no DOMMatrix.
globalThis.DOMMatrix ||= class DOMMatrix {};
const pdfjs = await import('../pdfjs/pdf.mjs');
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../pdfjs/pdf.worker.mjs', import.meta.url).href;

test('real PDF.js returns the known page text in order and an empty textless page', async () => {
  const task = pdfjs.getDocument({ data: makePdf(), stopAtErrors: true, useSystemFonts: true });
  try {
    const doc = await task.promise;
    const first = await doc.getPage(1);
    const lines = (await first.getTextContent()).items.filter(item => item.str);
    assert.deepEqual(lines.map(item => item.str), ['First line of text.', 'Second line of text.']);
    assert.equal(lines[0].hasEOL, true);
    assert.deepEqual((await (await doc.getPage(2)).getTextContent()).items, []);
  } finally {
    await task.destroy();
  }
});

test('real PDF.js retains the whole PDF after disk deletion and rejects a corrupt replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdfjs-real-'));
  let task, candidate;
  try {
    const path = join(directory, 'snapshot.pdf');
    await writeFile(path, makePdf({ withText: false }));
    const snapshot = new Uint8Array(await readFile(path));
    task = pdfjs.getDocument({ data: snapshot.slice(), stopAtErrors: true });
    const doc = await task.promise;
    assert.equal(doc.numPages, 2);
    await doc.getPage(1);
    await unlink(path);
    candidate = pdfjs.getDocument({ data: new TextEncoder().encode('%PDF-1.7\ncorrupt\n%%EOF\n'), stopAtErrors: true });
    await assert.rejects(candidate.promise);
    // Page 2 was never accessed until after the file ceased to exist.
    const second = await doc.getPage(2);
    assert.equal(second.getViewport({ scale: 2 }).width, 600);
    assert.deepEqual((await second.getTextContent()).items, []);
    assert.deepEqual(new Uint8Array(await doc.getData()), snapshot);
  } finally {
    if (candidate) await candidate.destroy();
    if (task) await task.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test('real PDF.js outline destinations resolve through the production page-only resolver', async () => {
  const task = pdfjs.getDocument({ data: makePdf(), stopAtErrors: true });
  try {
    const doc = await task.promise;
    const [first] = await doc.getOutline();
    assert.equal(first.title, '<First>');
    assert.equal(first.items[0].dest, 'secondPage');
    const { resolveBookmarkPage } = await import('../viewer-panels.mjs');
    assert.equal(await resolveBookmarkPage(doc, first.dest, pdfjs.isValidExplicitDest), 1);
    assert.equal(await resolveBookmarkPage(doc, first.items[0].dest, pdfjs.isValidExplicitDest), 2);
    assert.equal(await resolveBookmarkPage(doc, 'absent', pdfjs.isValidExplicitDest), null);
  } finally {
    await task.destroy();
  }
});
