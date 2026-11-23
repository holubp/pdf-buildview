# Development

The viewer uses browser ES modules and vendored PDF.js without a build step or
package installation. `run.sh` selects Python 3 and starts a localhost-only
standard-library server. Ordinary static hosting remains supported without the
optional server PDF source.

## Responsibilities

- `index.html` defines controls, canvases, help, and separate reload/copy status
  elements below the page.
- `viewer.mjs` connects browser events and PDF.js. It renders into a detached
  canvas before copying a successful candidate to the visible canvas.
- `viewer-core.mjs` owns source reading, the replacement queue, source/epoch guards,
  automatic-refresh ticks, and physical-unit formatting. UI callbacks are injected
  so tests can exercise state transitions without browser dependencies.
- `file_snapshot.py` observes the fixed published pathname and captures complete
  bytes. Identity includes device, inode, length, and modification/change times;
  its opaque hash is the version reported with the captured bytes.
- `server.py` serves only explicit assets, source metadata, and the configured PDF.
  `/api/source` reports availability/readiness/version/mode; `/api/pdf` returns
  complete uncached bytes and `X-PDF-Version`, or a retryable 503. The source may
  live outside the repository, but its containing directory is never exposed.
- `run.sh` preserves argument boundaries and caller-relative paths. Under Cygwin,
  `cygpath -au` targets Cygwin Python and `-aw` targets native Windows Python.

## Invariants and failure handling

The active document owns a whole-file byte snapshot independently of disk and
HTTP. PDF.js receives a copy because it may transfer/detach that buffer. Keep the
active bytes and live document until replacement parsing and staged rendering
succeed; rejected candidates are cleaned up. Navigation renders the retained
PDF.js document, with no range requests to a changing source.

A queued reload checks both its captured source identity and selection epoch.
Selection invalidates earlier work; disabling automatic refresh invalidates its
pending result. Repeated R coalesces pending reads, and rendering remains
serialized. Failure cannot advance the successful version marker or clear the
below-page warning. Navigation through the old document also preserves that
warning. Automatic polling retries the failed version at a paced interval.

Reload captures page, zoom, and window/container scroll position independently
of the new-file Retain viewport option. Replacement page numbers are clamped to
available pages, and browsers clamp scroll offsets to available dimensions.
Zoom synchronization uses exact HTML option strings, including `1.0` and `2.0`.
Coordinates use PDF points (72 per inch), CSS pixels divided by zoom, and exact
physical-unit factors; DPR affects the drawing buffer, not physical coordinates.

Readiness requires two seconds of stable observed metadata plus unchanged
capture metadata. On native Windows, `CreateFileW` excludes write sharing while
bytes are copied through that same handle. Close the handle before serving or
parsing; never probe, close, and reopen the pathname. POSIX/Cygwin Python has only
the portable metadata heuristic. Preserve the supplied published pathname rather
than resolving a symlink's initial target. Neither backend proves the generator
will not reopen the file for another pass. Do not require generator changes.

## Automated checks

From the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --test tests/*.test.mjs
sh -n run.sh
node --check viewer.mjs
node --check viewer-core.mjs
python3 -m py_compile server.py file_snapshot.py tests/test_*.py
git -c core.whitespace=cr-at-eol diff --check
```

When already installed, pytest runs the Python unittest cases too:

```sh
python3 -m pytest -q tests/test_file_snapshot.py tests/test_server.py
python3 -m pytest -q
```

Hypothesis is optional: `tests/test_snapshot_properties.py` generates write/timing
sequences and checks that every observed write restarts the quiet period. It skips
without Hypothesis. No optional test tools are required to run the viewer or the
other suites. Keep Python public API docstrings consistent in Google style,
including arguments, returns/yields, and relevant exceptions.

HTTP and launcher tests use real loopback requests and shell subprocesses. Cygwin
conversion and Windows handle-boundary tests use stubs/mocks. Two tests for real
Windows writer/mapping behavior run only under native Windows Python. The real
PDF.js Node test checks parsing, retained data, and access to an unvisited page
after disk deletion; it uses an unused DOMMatrix import stub and does not render
a browser canvas. DOM/UI tests use fakes, with exact zoom options read from HTML.

## Platform verification still required

Before claiming those platforms verified, check in real Firefox and Chrome:

- Open a multipage PDF through the launcher, navigate/zoom/scroll, then press R or
  enable Auto-refresh after replacing it; preserve the current view.
- Leave truncated/invalid output, delete/lock the source, and later restore it.
  Confirm a persistent below-page warning, retained navigation to unvisited pages,
  and successful recovery without restarting the viewer.
- Exercise persistent-handle selection/drop where supported, ordinary selection
  and its workaround warning otherwise, picker cancellation, and rapid selection/R.
- Check all units, click/Shift+click with Auto-copy on/off, real clipboard denial,
  DPR alignment, keyboard controls, and touch pinch/swipe.

Under actual Cygwin, verify quoted Windows and Cygwin paths, spaces/Unicode,
caller-relative paths, and both Cygwin and existing native Windows Python.
Under native Windows Python, run the real writer/mapping tests and verify paused
writers, replacement during capture, and brief capture contention with generators.
These checks were unavailable on the Termux implementation/review host and must
not be inferred from mocked or parser-only test results.
