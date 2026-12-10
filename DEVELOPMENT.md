# Development

PDF BuildView is a general-purpose browser PDF viewer developed with (La)TeX and TikZ
workflows in mind, including in-place PDF reload and page-coordinate
measurement. It uses browser ES modules and vendored PDF.js without a build
step or package installation. `run.sh` selects Python 3 and starts a localhost-only
standard-library server. Ordinary static hosting remains supported without the
optional server PDF source.

## Runtime diagnostics

`sh run.sh -v` logs local HTTP requests. `-d` also advertises debug mode
through source metadata and enables a same-origin `POST /api/debug` endpoint
that accepts bounded JSON trace messages and escapes them for terminal output.
The browser traces rendering, the committed canvas's CSS box, and Read-mode
link hits. The raster probe reads a 16 × 16 downscaled sample.

## PDF.js compatibility

The viewer and worker entry point supply `URL.parse` from the URL constructor
when the runtime lacks it. PDF.js uses it both to start its worker and to parse
URI annotations. The same worker entry also supports PDF.js's fallback import.

## Untrusted PDFs

The viewer is a read-only PDF.js integration. It never creates the scripting
manager and opens each PDF with dynamic evaluation, XFA, and WASM disabled.
The packaged 5.1.91 viewer does not include external WASM decoder assets.
For hosted deployments, serve the same-origin script/worker policy from
`index.html` as an HTTP header, including on worker modules, and add
`frame-ancestors 'none'` to prevent embedding. The Python launcher supplies
these headers, rejects cross-origin API requests identified by Fetch Metadata,
and marks responses as same-origin resources.

The 256 MiB snapshot limit applies before local file reads, while reading HTTP
response streams, and at the server's opened handle. The server serves one
PDF response at a time. Its uncompressed Content-Length lets the browser
write chunks directly into the final snapshot buffer. PDF.js checks painted
image dimensions against a 16,777,216-pixel limit and uses a 32 MiB
destination-area target for image resizing. Image masks can allocate separately. The viewer
bounds the visible raster and thumbnail buffers separately and calls
`PDFPageProxy.cleanup()` when retiring a page within the same document. Read
mode builds up to 512 link regions and inspects at most 4,096 annotations
and 2,048 link quads on a page. The
bookmark panel displays up to 2,048 entries across 32 levels. These display
limits apply after PDF.js returns the annotation list or outline.

The vendored PDF.js 5.1.91 display module has a local fix in
`PDFPageProxy._pumpOperatorList`. A worker stream error rejects active renders
and discards the incomplete operator list so the next attempt starts fresh.
Upstream 5.1.91 can report a partial drawing as a successful render when an
image exceeds the limit. Keep the real-PDF image-limit regression passing
when replacing the vendor files.

These limits apply to specific allocations. Total parser memory and CPU time
still vary with document content. The fallback worker runs on the browser
main thread, and the viewer has no hard deadline for a non-responsive parser.

## Responsibilities

- `index.html` defines controls, canvases, help, and separate reload/copy status
  elements below the page.
- `viewer.mjs` connects browser events and PDF.js. It renders into a detached
  canvas before installing it inside the stable page input surface.
- `viewer-core.mjs` owns source reading, the replacement queue, source/epoch guards,
  automatic-refresh ticks, and physical-unit formatting. UI callbacks are injected
  so tests can exercise state transitions without browser dependencies.
- `viewer-panels.mjs` owns the left navigation column, lazily mounted thumbnails,
  and bookmark page resolution for the committed PDF.js document.
- `viewer-page-surface.mjs` owns the native text layer and link controls for the
  committed page and viewport. `viewer-links.mjs` resolves destinations, projects
  annotation regions to CSS pixels, and validates external URLs.
- `file_snapshot.py` observes the fixed published pathname and captures complete
  bytes. Identity includes device, inode, length, and modification/change times;
  its opaque hash is the version reported with the captured bytes.
- `server.py` serves only explicit assets, source metadata, and the configured PDF.
  `/api/source` reports availability/readiness/version/mode; `/api/pdf` returns
  complete uncached bytes and `X-PDF-Version`, or a retryable 503. The source may
  live outside the repository, but its containing directory is never exposed.
- `run.sh` preserves argument boundaries and caller-relative paths. Under Cygwin,
  `cygpath -au` targets Cygwin Python and `-aw` targets native Windows Python.

## Hosted browser verification

The PDF interaction workflow runs the Node and Python checks once, then runs
Chrome and Firefox separately on GitHub Ubuntu runners under Xvfb. The Selenium
client is installed only on the runner. The browser check uses a synthetic PDF
and loopback servers for fixed-source and file-input loads, native mouse and
keyboard selection and copying, internal destinations, confirmation and tab
isolation, and corrupt-reload recovery. The jobs log browser versions and retain
fixture screenshots on failure. Chrome also exercises a WebDriver touch tap. Physical touch input, the OS file
chooser,
native Windows sharing and Cygwin remain device or platform checks.

## Invariants and failure handling

The main page bitmap is limited to 4096 pixels per side and 8,388,608 pixels
total. CSS dimensions and coordinate calculations use the requested zoom.
Very large zooms may look less sharp. The viewer publishes the rendered canvas
itself and releases retired bitmaps. The crosshair uses CSS.

Server auto-refresh polls metadata once a second. Failed reads of the same stable
version retry after 4, 8, 16, then at most 30 seconds. A new version or a busy HTTP
503 response is eligible on the next poll. Manual R bypasses the delay.

Read mode extracts text and annotations independently. A failed layer leaves the
canvas and the other layer usable. A failed reload retains both layers and any
open external-link prompt. A successful view commit, mode change or disposal
retires the old layer, focus targets and confirmation. Pointer and keyboard
activation share the same dispatcher. A short Read-mode touch uses touchend
without waiting for a synthesized click. Long presses, drags and pinches retain
their existing behavior. Only explicit confirmation opens the
canonical HTTP(S) URL. The modal exposes the address as text and opens the new
tab synchronously with opener and referrer isolation.

Native testing covers drag and long-press selection, clipboard paste, link
focus and activation, dialog cancellation and new-tab creation. In Firefox
and Chrome, confirm that cancel produces zero requests and that a confirmed
loopback destination has no referrer or opener. Browser launches on the tablet
require explicit user approval and enough memory. Run local command-line
checks sequentially and use a separate authorized environment if needed.

The active document owns a whole-file byte snapshot independently of disk and
HTTP. PDF.js receives a copy because it may transfer/detach that buffer. Keep the
active bytes and live document until replacement parsing and staged rendering
succeed; rejected candidates are cleaned up. Navigation renders the retained
PDF.js document, with no range requests to a changing source.

A queued reload checks both its captured source identity and selection epoch.
Selection invalidates earlier work. Disabling automatic refresh invalidates
pending automatic work unless an explicit R has joined the same read. Repeated
R coalesces pending reads, and rendering remains serialized. A loaded PDF or a
configured server keeps its source until a replacement commits. With neither,
the latest selection remains available for a manual retry where supported.
Failure leaves the successful version marker intact. Navigation through the old
document also preserves the below-page warning.

Automatic refresh starts on for the server source and polls once per second.
Startup owns the first read and the automatic retries for HTTP 503. Opting out
cancels a waiting retry and invalidates an in-flight automatic retry. The first
open can finish. An R joined to a retry makes the shared read manual. After
startup releases ownership, enabled polling retries unreadable versions at the
same interval. The session preference survives rereads and source changes. For
file handles and snapshots, the checkbox is disabled and polling is suspended.

Reload captures page, zoom, and window/container scroll position independently
of the new-file Retain viewport option. Replacement page numbers are clamped to
available pages, and browsers clamp scroll offsets to available dimensions.
Zoom synchronization uses exact HTML option strings, including `1.0` and `2.0`.
P/N, Page Up/Page Down, and Home/End (with or without Ctrl) navigate with toolbar
controls focused. Horizontal arrows also navigate, with the native arrow
behavior preserved in inputs and dropdowns. The navigation divider handles its
own horizontal arrows before the document-wide handler.
The handler cancels the browser default synchronously for any handled page key.
Relative turns and End use the current document when their queued command runs.
Screen paging measures the displayed PDF against the window when the command
runs. A step within a page scrolls the existing bitmap. Crossing a page edge
records a history entry and aligns the new page after its dimensions are known.

The launcher passes `--config` to Python after resolving Cygwin path syntax for
the selected interpreter. With no explicit path, Python looks for
`viewer.json` beside `server.py`. Python accepts `//` line comments and
validates the configuration before opening the socket. The `/api/source`
response includes the canonical shortcut overrides. The client takes them
from its initial discovery request, or
uses the built-in catalog for static hosting. Application keyboard shortcuts
activate when discovery succeeds or confirms static hosting. If discovery
fails, Help reports that shortcuts are unavailable and the viewer controls
remain usable. Reload the tab to retry. The same effective map controls
dispatch, Help, and toolbar titles. The
catalog test checks the examples in the bundled file against the browser
defaults and verifies that the shipped template applies no overrides.

The page number form accepts an in-range integer. Enter and Go submit through
the same navigation path. A valid submission ends field editing so page shortcuts
work immediately. A focused draft survives same-source commits. A submitted jump
applies only to the source used to validate it, and the field returns to the
displayed page if rendering fails. B and F traverse up to 100 view snapshots per
direction.
Snapshots contain the page, zoom, and both window and container scroll offsets.
Record history after successful navigation, including same-page link scrolls.
A new jump clears forward history. A successful reread keeps history for the same
source and removes entries beyond its current page count. Opening another source
starts a new history.

Read-mode link hover uses the same clipped annotation regions as click activation.
It clears hover when a surface retires and checks the stationary pointer again
when annotations load or scrolling changes the link positions.
Coordinates use PDF points (72 per inch), CSS pixels divided by zoom, and exact
physical-unit factors; DPR affects the drawing buffer, not physical coordinates.

The viewer binds panels to the committed `PDFDocumentProxy` after installing it
and before retiring the previous document. Page and zoom changes retain panel
data. Both panels start closed. Thumbnail rendering starts on opening, uses
fixed 128 CSS-pixel rows and a 576 CSS-pixel maximum viewport, and keeps at most
eight rows and one asynchronous job. Preview buffers fit a 128 by 96 pixel box.
CSS scales them to fit the column, which starts at 20% of the window width and
has a 10% to 50% resize range. Reconciliation retains overlapping rows and
releases discarded buffers. Before a focused row is removed, focus moves without
scrolling to a stable control in its panel. Closing a focused panel moves focus
to its toggle. A discarded render is cancelled, and delayed reads and renders
check ownership before updating a row.

Bookmarks cache the first successful outline read for the active document and
resolve destinations on activation. The bundled `isValidExplicitDest()` accepts
the explicit destination array, including arrays from `getDestination()`.
Indirect page references are resolved by `getPageIndex()`. The panel uses the
resulting page number and preserves the existing zoom and scroll offsets. A
newer explicit page choice invalidates earlier panel navigation at dispatch.
Queued relative toolbar and keyboard turns still run in order. Closing a panel
or switching documents also invalidates its pending requests. Bookmark
resolution checks intent before starting an indirect reference lookup. Panel
navigation checks document identity, selection epoch and page intent at the
start of queued work and after staging. A panel error stays in its own status
element so it cannot overwrite a reload failure.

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
node --check viewer-panels.mjs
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
PDF.js Node tests check parsing, retained data, access to an unvisited page after
disk deletion, and outline resolution with the production resolver. They use an
unused DOMMatrix import stub. DOM/UI tests use fakes, with exact zoom options
and the initial visibility and accessibility attributes read from HTML.

## Platform verification still required

Before claiming those platforms verified, check in real Firefox and Chrome:

- Open a multipage PDF through the launcher, navigate/zoom/scroll, replace the
  file, and verify that default Auto-refresh preserves the current view. Opt out
  and confirm that the next replacement appears only after R.
- Leave truncated/invalid output, delete/lock the source, and later restore it.
  Confirm a persistent below-page warning, retained navigation to unvisited pages,
  and successful recovery without restarting the viewer.
- Exercise persistent-handle selection/drop where supported, ordinary selection
  and its workaround warning otherwise, picker cancellation, and rapid selection/R.
- Check all units, click/Shift+click with Auto-copy on/off, real clipboard denial,
  DPR alignment, keyboard controls, and touch pinch/swipe.
- Use a multipage PDF with portrait and landscape pages, nested bookmarks, and
  named destinations. Open panels independently and together, browse thumbnails,
  and select previews and bookmarks by mouse and keyboard. Confirm current-page
  marking, stable zoom and scroll, and continued use after a failed reload.
- At desktop and mobile viewport widths, confirm the panels stay left and their
  lists scroll independently. Drag, cancel and keyboard-resize the divider,
  checking preview fit, PDF scrolling and crosshair alignment. Confirm Enter and
  Space activate focused panel buttons and Home and End still navigate the PDF.

Under actual Cygwin, verify quoted Windows and Cygwin paths, spaces/Unicode,
caller-relative paths, and both Cygwin and existing native Windows Python.
Under native Windows Python, run the real writer/mapping tests and verify paused
writers, replacement during capture, and brief capture contention with generators.
These checks were unavailable on the Termux implementation/review host and must
not be inferred from mocked or parser-only test results.
