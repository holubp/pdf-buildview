import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const modulePath = new URL('../viewer-core.mjs', import.meta.url);
const exists = fs.existsSync(modulePath);
let api;
if (exists) api = await import(modulePath);
const pdf = (body = 'good') => new TextEncoder().encode(`%PDF-1.7\n${body}\n%%EOF\n`);
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };

function harness() {
  assert.ok(exists, 'reload controller is missing');
  let view = { page: 3, scale: 2, x: 41, y: 590, containerX: 12, containerY: 34 };
  let displayed, warning = '', reads = 0, inRender = 0, peak = 0;
  const destroyed = [];
  const controller = new api.ReloadController({
    getView: () => ({ ...view }),
    prepare: async (bytes, state) => {
      inRender++; peak = Math.max(peak, inRender);
      try {
        const text = new TextDecoder().decode(bytes);
        if (text.includes('bad-load')) throw Error('Cannot parse PDF');
        await Promise.resolve();
        if (text.includes('bad-render')) throw Error('Cannot render PDF');
        return { bytes, page: Math.min(text.includes('short') ? 1 : 4, state.page), scale: state.scale,
          destroy: async () => destroyed.push(text) };
      } finally { inRender--; }
    },
    commit: (candidate, state) => { displayed = candidate; view = { ...state, page: candidate.page, scale: candidate.scale }; },
    report: text => { warning = text; },
  });
  const source = { kind: 'server', reloadable: true, read: async () => { reads++; return { bytes: pdf(), version: 'v1' }; } };
  return { controller, source, get displayed() { return displayed; }, get view() { return view; },
    get warning() { return warning; }, get reads() { return reads; }, get peak() { return peak; }, destroyed };
}

// The tests run even before the module exists, failing as assertions rather than import errors.
test('default cm and exact physical conversions are independent of zoom and DPR', () => {
  assert.ok(exists, 'coordinate formatter is missing');
  for (const scale of [.5, 1, 1.5, 12]) {
    assert.equal(api.formatCoordinates(72 * scale, 144 * scale, scale), '(2.54cm,5.08cm)');
    assert.equal(api.formatCoordinates(72 * scale, 144 * scale, scale, 'mm'), '(25.40mm,50.80mm)');
    assert.equal(api.formatCoordinates(72 * scale, 144 * scale, scale, 'in', false), '1.00in,2.00in');
  }
});

test('reload gets fresh bytes and preserves complete viewport despite new-file preference', async () => {
  const h = harness();
  await h.controller.select(h.source, { retain: false });
  // Navigate after selecting: reload must capture the current, not initial, state.
  await h.controller.navigate({ page: 3, scale: 6 });
  const before = { ...h.view };
  h.source.read = async () => ({ bytes: pdf('replacement'), version: 'v2' });
  assert.equal(await h.controller.reload(), true);
  assert.deepEqual(h.view, before);
  assert.equal(h.controller.version, 'v2');
  assert.match(new TextDecoder().decode(h.displayed.bytes), /replacement/);
  assert.equal(h.warning, '');
});

test('shorter PDF clamps page but retains zoom and scroll state', async () => {
  const h = harness();
  await h.controller.select(h.source);
  h.source.read = async () => ({ bytes: pdf('short'), version: 'v2' });
  await h.controller.reload();
  assert.deepEqual(h.view, { page: 1, scale: 2, x: 41, y: 590, containerX: 12, containerY: 34 });
});

for (const failure of ['bad-load', 'bad-render', 'truncated', 'missing', 'locked']) {
  test(`${failure} replacement preserves entire last-good PDF and retries same version`, async () => {
    const h = harness();
    await h.controller.select(h.source);
    const before = { ...h.view }, old = h.displayed;
    h.source.read = async () => {
      if (['missing', 'locked'].includes(failure)) throw Error(failure);
      return { bytes: failure === 'truncated' ? new TextEncoder().encode('%PDF-1.7\nunfinished') : pdf(failure), version: 'v2' };
    };
    for (let n = 0; n < 3; n++) {
      assert.equal(await h.controller.reload(), false);
      assert.equal(h.displayed, old);
      assert.deepEqual(h.view, before);
      assert.equal(h.controller.version, 'v1');
      assert.match(h.warning, /failed/i);
    }
    // An unvisited page can still be rendered from the complete retained document.
    await h.controller.navigate({ page: 4, scale: 3 });
    assert.equal(h.view.page, 4);
    assert.match(h.warning, /failed/i);
    h.source.read = async () => ({ bytes: pdf('recovered'), version: 'v2' });
    assert.equal(await h.controller.reload(), true);
    assert.equal(h.warning, '');
    assert.equal(h.controller.version, 'v2');
  });
}

test('invalid initial source remains retryable and another file can be chosen', async () => {
  const h = harness();
  h.source.read = async () => ({ bytes: pdf('bad-load'), version: 'v1' });
  assert.equal(await h.controller.select(h.source), false);
  assert.equal(h.controller.source, h.source);
  assert.equal(h.displayed, undefined);
  assert.match(h.warning, /failed/i);
  h.source.read = async () => ({ bytes: pdf(), version: 'v2' });
  assert.equal(await h.controller.reload(), true);
});

test('snapshot cannot masquerade as fresh bytes or fall back to prior server source', async () => {
  const h = harness();
  await h.controller.select(h.source);
  await h.controller.select({ kind: 'snapshot', reloadable: false, read: async () => ({ bytes: pdf('snapshot') }) });
  const reads = h.reads;
  assert.equal(await h.controller.reload(), false);
  assert.equal(h.reads, reads);
  assert.match(h.warning, /Reload failed/);
  assert.match(h.warning, /Choose or drop/);
  assert.match(h.warning, /sh run.sh/);
});

test('failed new selection leaves previous source intact', async () => {
  const h = harness();
  await h.controller.select(h.source);
  const bad = { kind: 'handle', reloadable: true, read: async () => { throw Error('permission'); } };
  await h.controller.select(bad);
  assert.equal(h.controller.source, h.source);
  assert.equal(await h.controller.reload(), true);
});

test('new selection invalidates delayed reload; renders are serialized', async () => {
  const h = harness();
  await h.controller.select(h.source);
  const gate = deferred();
  h.source.read = async () => { await gate.promise; return { bytes: pdf('stale'), version: 'old' }; };
  const pending = h.controller.reload();
  await Promise.resolve();
  const next = h.controller.select({ kind: 'handle', reloadable: true, read: async () => ({ bytes: pdf('new-selection'), version: 'new' }) });
  gate.resolve();
  await Promise.all([pending, next]);
  assert.match(new TextDecoder().decode(h.displayed.bytes), /new-selection/);
  assert.equal(h.controller.version, 'new');
  assert.equal(h.peak, 1);
});

test('repeated R coalesces one pending read and all render operations serialize', async () => {
  const h = harness();
  await h.controller.select(h.source);
  let reads = 0;
  h.source.read = async () => { reads++; await Promise.resolve(); return { bytes: pdf(), version: 'v2' }; };
  await Promise.all([h.controller.reload(), h.controller.reload(), h.controller.reload()]);
  assert.equal(reads, 1);
  assert.equal(h.peak, 1);
});

test('disabling automatic refresh invalidates an in-flight result', async () => {
  const h = harness();
  await h.controller.select(h.source);
  const old = h.displayed;
  const gate = deferred();
  let enabled = true;
  h.source.read = async () => { await gate.promise; return { bytes: pdf('disabled'), version: 'v2' }; };
  const attempt = h.controller.reload({ guard: () => enabled });
  await Promise.resolve(); enabled = false; gate.resolve();
  assert.equal(await attempt, false);
  assert.equal(h.displayed, old);
});

test('selecting a new source invalidates a pending automatic read joined by R', async () => {
  const h = harness();
  await h.controller.select(h.source);
  const gate = deferred();
  h.source.read = async () => { await gate.promise; return { bytes: pdf('stale'), version: 'v2' }; };
  const automatic = h.controller.reload({ guard: () => true });
  await Promise.resolve();
  const manual = h.controller.reload();
  const next = { kind: 'handle', reloadable: true, read: async () => ({ bytes: pdf('new-selection'), version: 'new' }) };
  const selecting = h.controller.select(next);
  gate.resolve();
  assert.deepEqual(await Promise.all([automatic, manual, selecting]), [false, false, true]);
  assert.equal(h.controller.source, next);
  assert.equal(h.controller.version, 'new');
  assert.match(new TextDecoder().decode(h.displayed.bytes), /new-selection/);
});

test('automatic poll skips unchanged version, retries invalid candidate, and never overlaps', async () => {
  const h = harness();
  await h.controller.select(h.source);
  let meta = { ready: true, version: 'v1' }, requests = 0;
  let now = 0;
  const poll = new api.AutoRefresh(h.controller, async () => { requests++; return meta; }, h.controller.report, () => now);
  assert.equal(poll.enabled, false);
  await poll.tick(); assert.equal(requests, 0);
  poll.setEnabled(true);
  await poll.tick(); assert.equal(h.reads, 1);
  meta = { ready: false, version: 'v2' };
  await poll.tick(); assert.match(h.warning, /written|unavailable/i);
  meta = { ready: true, version: 'v2' };
  let reads = 0;
  h.source.read = async () => { reads++; return { bytes: pdf('bad-render'), version: 'v2' }; };
  await Promise.all([poll.tick(), poll.tick()]);
  assert.equal(reads, 1);
  await poll.tick(); assert.equal(reads, 1);
  now += 4000;
  await poll.tick(); assert.equal(reads, 2);
  assert.equal(h.controller.version, 'v1');
  h.source.read = async () => ({ bytes: pdf('fixed'), version: 'v2' });
  now += 8000;
  await poll.tick(); assert.equal(h.controller.version, 'v2');
  assert.equal(h.warning, '');
  poll.setEnabled(false);
});

test('R ignores editable targets and browser modifier shortcuts', () => {
  assert.ok(exists, 'keyboard predicate is missing');
  const event = { key: 'r', target: { tagName: 'CANVAS' } };
  assert.equal(api.isReloadKey(event), true);
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) assert.equal(api.isReloadKey({ ...event, [modifier]: true }), false);
  for (const tagName of ['INPUT', 'SELECT', 'TEXTAREA']) assert.equal(api.isReloadKey({ ...event, target: { tagName } }), false);
  assert.equal(api.isReloadKey({ ...event, target: { isContentEditable: true } }), false);
});

test('R queued during a pending selection cannot restore the preceding source', async () => {
  const h = harness(); await h.controller.select(h.source);
  const gate = deferred();
  const next = { kind: 'handle', reloadable: true, read: async () => { await gate.promise; return { bytes: pdf('selected-new'), version: 'new' }; } };
  const selecting = h.controller.select(next);
  await Promise.resolve();
  const rereading = h.controller.reload();
  gate.resolve();
  await Promise.all([selecting, rereading]);
  assert.equal(h.controller.source, next);
  assert.match(new TextDecoder().decode(h.displayed.bytes), /selected-new/);
  assert.equal(h.controller.version, 'new');
});

test('guarded navigation from an old panel cannot jump a pending replacement document', async () => {
  const h = harness();
  await h.controller.select(h.source, { retain: false });
  const original = h.controller.active.bytes;
  const read = deferred();
  const replacing = h.controller.select({
    kind: 'handle', reloadable: true,
    read: async () => { await read.promise; return { bytes: pdf('new') }; },
  });
  const navigating = h.controller.navigate({ page: 4 }, {
    guard: () => h.controller.active.bytes === original,
  });
  read.resolve();
  assert.deepEqual(await Promise.all([replacing, navigating]), [true, false]);
  assert.equal(h.view.page, 1);
  await h.controller.navigate(view => ({ page: view.page + 1 }));
  assert.equal(h.view.page, 2);
});

test('guarded navigation rechecks after staging and reports only current failures locally', async () => {
  const h = harness();
  await h.controller.select(h.source);
  const old = h.displayed;
  const staged = deferred(), release = deferred();
  const prepare = h.controller.prepare;
  h.controller.prepare = async (...args) => {
    staged.resolve();
    await release.promise;
    return prepare(...args);
  };
  let current = true;
  const errors = [];
  const options = { guard: () => current, reportError: text => errors.push(text) };
  const pending = h.controller.navigate({ page: 2 }, options);
  await staged.promise; current = false; release.resolve();
  assert.equal(await pending, false);
  assert.equal(h.displayed, old);
  h.source.read = async () => { throw Error('reload warning'); };
  await h.controller.reload();
  const warning = h.warning;
  h.controller.prepare = async () => { throw Error('staging failed'); };
  current = true;
  assert.equal(await h.controller.navigate({ page: 2 }, options), false);
  assert.match(errors[0], /staging failed/);
  assert.equal(h.warning, warning);
});

test('browser sources reject oversized files before buffering and cancel oversized streams', async () => {
  const limit = 256 * 1024 * 1024;
  const payload = pdf();
  const onLimit = { size: limit, async arrayBuffer() { return payload.buffer; } };
  assert.deepEqual((await api.fileSource(onLimit).read()).bytes, payload);
  const unopened = { size: limit + 1, arrayBuffer() { assert.fail('oversized file was read'); } };
  await assert.rejects(api.fileSource(unopened).read(), /file size limit/);
  await assert.rejects(api.fileSource(null, { getFile: async () => unopened }).read(), /file size limit/);

  const accepted = { ok: true, headers: new Headers({ 'Content-Length': String(limit) }),
    async arrayBuffer() { return payload.buffer; } };
  assert.deepEqual((await api.serverSource(async () => accepted).read()).bytes, payload);

  const declared = { ok: true, headers: new Headers({ 'Content-Length': String(limit + 1) }),
    arrayBuffer() { assert.fail('oversized response was read'); } };
  await assert.rejects(api.serverSource(async () => declared).read(), /file size limit/);

  let cancelled = false;
  const streamed = { ok: true, headers: new Headers(), body: { getReader: () => ({
    read: async () => ({ value: { byteLength: limit + 1 } }),
    cancel: async () => { cancelled = true; }, releaseLock() {},
  }) } };
  await assert.rejects(api.serverSource(async () => streamed).read(), /file size limit/);
  assert.equal(cancelled, true);
});

test('HTTP snapshots assemble split chunks and reject an incomplete or overlong uncompressed response', async () => {
  const read = headers => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(10, 20));
        controller.enqueue(Uint8Array.of(30));
        controller.close();
      },
    });
    return api.serverSource(async () => new Response(body, { headers })).read();
  };
  const expected = Uint8Array.of(10, 20, 30);
  assert.deepEqual((await read({ 'Content-Length': '3' })).bytes, expected);
  assert.deepEqual((await read({})).bytes, expected);
  assert.deepEqual((await read({ 'Content-Length': '8', 'Content-Encoding': 'gzip' })).bytes, expected);
  await assert.rejects(read({ 'Content-Length': '4' }), /length/i);
  await assert.rejects(read({ 'Content-Length': '2' }), /length/i);
});
