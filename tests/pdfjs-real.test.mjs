/** Real vendored PDF.js parsing in Node; no browser canvas rendering is claimed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePdf } from './fixtures/interaction-pdf.mjs';

// The display module constructs an identity matrix during import. The tests
// exercise parsing and render errors without allocating a browser canvas.
globalThis.DOMMatrix ||= class DOMMatrix {};
const pdfjs = await import('../pdfjs/pdf.mjs');
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../pdfjs-worker.mjs', import.meta.url).href;

// Exercise the compatibility shim on the worker's first import.
test('PDF.js retains the HTTPS annotation when the runtime lacks URL.parse', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(URL, 'parse');
  delete URL.parse;
  const task = pdfjs.getDocument({ data: makePdf(), stopAtErrors: true });
  try {
    const page = await (await task.promise).getPage(1);
    const links = await page.getAnnotations({ intent: 'display' });
    const web = links.find(annotation => annotation.contentsObj.str === 'Example HTTPS link');
    assert.equal(web?.url, 'https://example.invalid/references?q=paper&view=full#methods');
  } finally {
    await task.destroy();
    if (descriptor) Object.defineProperty(URL, 'parse', descriptor);
    else delete URL.parse;
  }
});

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
    const zeroArea = [1, { name: 'FitR' }, 20, 30, 20, 40];
    assert.equal(pdfjs.isValidExplicitDest(zeroArea), true);
    assert.equal(await resolveBookmarkPage(doc, zeroArea, pdfjs.isValidExplicitDest), 2);
    const { resolvePdfDestination } = await import('../viewer-links.mjs');
    assert.equal(await resolvePdfDestination(doc, zeroArea, pdfjs.isValidExplicitDest), null);
  } finally {
    await task.destroy();
  }
});

test('real link annotations resolve named, direct and indirect destinations in rendered CSS pixels', async () => {
  const task = pdfjs.getDocument({ data: makePdf(), stopAtErrors: true });
  try {
    const doc = await task.promise;
    const first = await doc.getPage(1);
    const links = await first.getAnnotations({ intent: 'display' });
    assert.equal(links.length, 7);
    const { resolvePdfDestination, destinationViewportTarget, annotationRegions } =
      await import('../viewer-links.mjs');
    const resolve = dest => resolvePdfDestination(doc, dest, pdfjs.isValidExplicitDest);
    const viewport = first.getViewport({ scale: 2 });
    const xyz = await resolve(links[0].dest);
    assert.equal(xyz.page, 1);
    assert.deepEqual(destinationViewportTarget(xyz.explicit, viewport, [0, 0]), { left: 60, top: 100 });
    assert.deepEqual(annotationRegions(links[0], viewport), [
      { left: 28, top: 64, right: 280, bottom: 94 },
      { left: 28, top: 108, right: 280, bottom: 146 },
    ]);
    const second = await doc.getPage(2);
    const rotated = second.getViewport({ scale: 2 });
    assert.equal(rotated.rotation, 90);
    assert.deepEqual(annotationRegions({ rect: [0, 45, 80, 150] }, rotated),
      [{ left: 0, top: 0, right: 200, bottom: 100 }]);
    const line = await resolve(links[1].dest);
    assert.equal(line.page, 2);
    assert.deepEqual(destinationViewportTarget(line.explicit, rotated, [0, 0]), { left: 420, top: 0 });
    assert.deepEqual(destinationViewportTarget(line.explicit, rotated, [150, 80]), { left: 420, top: 80 });
    for (const type of ['FitV', 'FitBV']) {
      const vertical = await resolve([1, { name: type }, 80]);
      assert.deepEqual(destinationViewportTarget(vertical.explicit, rotated, [150, 80]), { left: 150, top: 100 });
    }
    const partial = await resolve([1, { name: 'XYZ' }, null, 100, null]);
    assert.deepEqual(destinationViewportTarget(partial.explicit, rotated, [150, 80]), { left: 100, top: 80 });
    const unspecified = await resolve([1, { name: 'FitBH' }, null]);
    assert.deepEqual(destinationViewportTarget(unspecified.explicit, rotated, [150, 80]), { left: 150, top: 80 });
    const fit = await resolve(links[2].dest);
    assert.equal(fit.page, 2);
    assert.deepEqual(destinationViewportTarget(fit.explicit, rotated, [150, 80]), { left: 0, top: 0 });
    const rect = await resolve(links[3].dest);
    assert.deepEqual(destinationViewportTarget(rect.explicit, rotated, [0, 0]),
      { left: 30, top: 10, right: 160, bottom: 160 });
    assert.equal(await resolve(links[4].dest), null);
    assert.equal(await resolve([doc.numPages, { name: 'Fit' }]), null);
    assert.equal(await resolve([0, { name: 'XYZ' }, Infinity, 270, null]), null);
    assert.equal(await resolve([0, { name: 'FitR' }, 1, 2, 1, 3]), null);
    assert.equal(await resolve([0, { name: 'FitR' }, 4, 2, 1, 3]), null);
  } finally {
    await task.destroy();
  }
});

test('real link annotations expose both URL fields and only the HTTPS address is accepted', async () => {
  const task = pdfjs.getDocument({ data: makePdf(), stopAtErrors: true });
  try {
    const doc = await task.promise;
    const links = await (await doc.getPage(1)).getAnnotations({ intent: 'display' });
    const web = links.find(annotation => annotation.contentsObj.str === 'Example HTTPS link');
    const mail = links.find(annotation => annotation.contentsObj.str === 'Unsupported mail link');
    assert.equal(web.unsafeUrl, 'HTTPS://EXAMPLE.INVALID:443/references?q=paper&view=full#methods');
    assert.equal(mail.url, 'mailto:example@example.invalid');
    const policy = await import('../viewer-links.mjs');
    assert.equal(typeof policy.externalWebUrl, 'function', 'the viewer needs a separate URL policy');
    assert.equal(policy.externalWebUrl(web), 'https://example.invalid/references?q=paper&view=full#methods');
    assert.equal(policy.externalWebUrl(mail), null);
  } finally {
    await task.destroy();
  }
});

test('real PDF.js rejects a page that exceeds the image limit on every render attempt', async () => {
  const task = pdfjs.getDocument({ data: makePdf({ withImage: true }), stopAtErrors: true, maxImageSize: 1 });
  try {
    const page = await (await task.promise).getPage(2);
    const canvasContext = {
      canvas: { width: 40, height: 40 }, fillRect() {}, save() {}, restore() {}, transform() {}, setLineDash() {},
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const render = page.render({ canvasContext, viewport: page.getViewport({ scale: 1 }) });
      await assert.rejects(render.promise, /image exceeded maximum allowed size/i);
    }
    await assert.rejects(page.getOperatorList(), /image exceeded maximum allowed size/i);
  } finally {
    await task.destroy();
  }
});
