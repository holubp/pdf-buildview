/** Real vendored PDF.js parsing in Node; no browser canvas rendering is claimed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// This suite uses no matrix operations or canvas rendering. The browser library
// constructs an unused identity matrix during import; Node has no DOMMatrix.
globalThis.DOMMatrix ||= class DOMMatrix {};
const pdfjs = await import('../pdfjs/pdf.mjs');
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../pdfjs/pdf.worker.mjs', import.meta.url).href;

function makePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R /Names << /Dests 10 0 R >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents 6 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Length 0 >>\nstream\n\nendstream',
    '<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 2 >>',
    '<< /Title (<First>) /Parent 7 0 R /First 9 0 R /Last 9 0 R /Count 1 /Dest [3 0 R /Fit] >>',
    '<< /Title (Second) /Parent 8 0 R /Dest (secondPage) >>',
    '<< /Names [(secondPage) [1 /Fit]] >>',
  ];
  let data = '%PDF-1.7\n';
  const offsets = [0];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(data)); data += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(data);
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) data += `${String(offset).padStart(10, '0')} 00000 n \n`;
  data += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(data));
}

test('real PDF.js retains the whole PDF after disk deletion and rejects a corrupt replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pdfjs-real-'));
  let task, candidate;
  try {
    const path = join(directory, 'snapshot.pdf');
    await writeFile(path, makePdf());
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
