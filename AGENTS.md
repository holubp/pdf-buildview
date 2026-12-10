# Repository guidance

## Project and layout

PDF BuildView is a general-purpose browser PDF viewer developed with (La)TeX and TikZ
workflows in mind. It supports reading, navigation, and copying page coordinates
in cm, mm, or inches for positioning elements on a page. There is no package
manager or build step.
An optional Python standard-library server enables fresh reads of a fixed PDF;
Python and Node test suites cover server, source handling, and browser UI logic.

- `index.html`: controls, canvas elements, help text, and inline styles.
- `viewer.mjs`: staged PDF loading/rendering, crosshair overlay, clipboard access,
  navigation, zoom, and mouse/keyboard/touch handlers.
- `viewer-core.mjs`: coordinate conversion, source readers, serialized reloads,
  retained full-document snapshots, and automatic-refresh control.
- `viewer-keybindings.mjs`, `viewer.json`: keyboard defaults, override resolution,
  and the administrator's commented configuration template.
- `viewer-panels.mjs`: bounded thumbnails, internal bookmark destinations, and the
  independently toggled/resizable left navigation column.
- `run.sh`, `server.py`, `file_snapshot.py`: launcher, local HTTP endpoints, and
  passive readiness/snapshot capture.
- `tests/`: Python unittest/pytest tests, optional Hypothesis coverage, and Node
  tests (DOM/PDF.js fakes plus real PDF.js parsing).
- `pdfjs/`: vendored PDF.js modules and source maps. Treat these as third-party
  assets; do not edit or upgrade them unless the task calls for it. Keep the
  library and worker versions compatible.
- `README.md`: setup and user-facing usage instructions.
- `DEVELOPMENT.md`: architecture, invariants, validation, and platform checks.

## Run locally

Run `sh run.sh [--port PORT] [--config FILE] [PDF]` and open the printed loopback URL. The optional
PDF path resolves from the caller's working directory; Cygwin converts Cygwin or
Windows paths for the selected Python runtime. For static hosting, serve only
viewer assets. A generic local HTTP server should bind explicitly to `127.0.0.1` and run
from a directory containing only intended public assets.
ES modules need HTTP serving rather than `file://`.
Clipboard behavior also depends on browser permissions and a secure context
(localhost is suitable).

## Change conventions

Keep changes scoped and preserve the dependency-free ES module structure.
Keep DOM IDs and their references in `viewer.mjs` synchronized. Update the help
overlay and README when controls or behavior change; check the implementation
because existing documentation may lag behind it.

Preserve the coordinate contract: origin at the displayed page's top left,
X increasing rightward, Y increasing downward, and copied text formatted as
`(X.XXcm,Y.YYcm)` by default; selected mm/in units retain two decimal places and
unit suffixes. Shift+click omits parentheses and explicitly copies even with
Auto-copy unchecked. Distinguish PDF points, CSS pixels, zoom scale, and
device-pixel-ratio canvas buffers. Keep PDF and overlay canvas sizing aligned.

## Verification

Run the relevant targeted checks first, then full suites for reload/server changes:

```sh
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --test tests/*.test.mjs
sh -n run.sh
node --check viewer.mjs
node --check viewer-core.mjs
node --check viewer-panels.mjs
python3 -m py_compile server.py file_snapshot.py
```

Use `python3 -m pytest -q` when pytest is available. Optional Hypothesis tests skip
if Hypothesis is absent; do not install dependencies without authorization.
Run `git -c core.whitespace=cr-at-eol diff --check` to respect existing HTML CRLF
(and the analogous `--cached` check before commit). Syntax and fake DOM checks do
not establish actual browser behavior.

For viewer behavior changes, serve the app and check affected interactions in
a browser with a known-size, multipage PDF. Relevant coverage includes loading
and dropping files, page boundaries, zoom, coordinate values at known positions,
crosshair alignment at different pixel ratios, clipboard toggling, viewport
retention/reload, keyboard controls, help, and touch gestures. Check empty and
invalid-input states when affected. Report browser/device checks separately
from syntax checks and disclose any that were not run.

## Reload and review guardrails

- Render replacement PDFs offscreen and commit only after successful rendering.
  When updating PDF.js, verify errors from the worker drawing stream still
  reject the render promise, including on repeated attempts on the same page.
  Keep the entire old byte snapshot and live PDF.js document on failure, so even
  unvisited pages remain navigable. Copy the snapshot before handing it to a
  worker, which may detach the input buffer.
- Manual and automatic reload preserve page, zoom, and both scroll positions
  regardless of Retain viewport. Failure warnings below the page persist until
  a successful load; failed versions must remain retryable.
- Serialize rendering. Guard queued reloads by epoch AND source identity: R
  pressed during selection must never restore an older source.
- Match actual HTML option values when synchronizing zoom ("2.0" differs from
  "2" in a select). UI fakes must mirror the actual HTML option spellings.
- Keep the configured absolute published pathname, including symlinks; resolving
  its initial target breaks later symlink publication.
- A quiet period and PDF parsing are not proof of generator completion. Native
  Windows captures through one write-excluding handle, closing it before HTTP
  transmission; Cygwin Python/POSIX use the documented heuristic. Never substitute
  a probe/close/reopen sequence or require generator cooperation.
- Keep HTTP scope to the fixed PDF and explicit assets, with no-store PDF/API
  responses. Do not expose a filename query parameter or the PDF's directory.

## Navigation and panel guardrails

- Record B/F history only for committed page and destination changes. Store zoom
  and both scroll offsets. Keep the two history stacks bounded, preserve them
  through same-source reload, and clear them on a successful source change.
- Measure screen paging against the PDF when the queued keypress runs. The
  final scroll step must expose the page edge before a later press turns the
  page. Align the destination using its own rendered height.
- Use the page number form for Enter and Go. Keep editing and modified shortcuts
  native. Derive link hover from the clipped actionable regions and clear hover
  when a committed view is retired.
- Handle short Read-mode touches without requiring a compatibility click. A
  touch that opens an external-link prompt cannot also confirm it. Preserve
  native long-press selection, scrolling, and the pinch ownership guards.

- Resolve global shortcuts from startup metadata before enabling dispatch. Use
  the same effective bindings in Help and toolbar titles. Keep browser defaults
  and the commented `viewer.json` examples in sync through the catalog test.
  Keep the raw config outside the server asset allowlist. On a genuine settings
  discovery failure, keep shortcuts inactive and explain how to retry in Help.
- Route page shortcuts through non-text controls while preserving native arrows
  in form inputs, dropdowns, and the navigation divider. Cancel handled defaults
  synchronously. Protect actual text entry, contenteditable, composition, and
  native Tab, Space, Enter and Escape behavior. Tests must use actual control
  tags/types and observable default cancellation.
- Enable server polling by default, keep session preference separate from checkbox
  capability state, and give startup one read/retry owner. Opt-out must also cancel startup
  retry waits and automatic retries; initial opening is not permission to poll
  indefinitely while unchecked. Explicit R may promote
  a joined automatic read, but never bypass source/epoch guards. Preserve the
  server's initial recovery target without trapping later failed local handles.
- Bind panel data to the committed PDFDocumentProxy, not its changing active
  wrapper. Publish only after successful commit; invalidate old work before
  retiring that PDF. Guard panel navigation inside the queue and after staging.
- New page choices must invalidate older asynchronous bookmarks across panel,
  toolbar and keyboard paths without dropping queued relative keypresses. Check
  intent between destination awaits and after staging.
- Preserve connected, visible panel focus before virtualizing/resetting focused
  rows; use a stable in-panel target or visible toggle with preventScroll. Fake
  DOM removals/hidden ancestry must model native focus loss.
- Keep thumbnails lazy, sequential and bounded to the visible range; cancel stale
  renders and release preview buffers. A panel error cannot fail a committed PDF
  or hide its reload warning. Keep page-only outline actions internal and labels
  literal; do not execute external URLs or PDF actions.
- Both panels start closed and occupy a resizable left column, initially 20vw.
  Enforce hidden states despite author display rules. Keep previews fitted and
  nested bookmark rows readable through internal horizontal scrolling without
  expanding the column. Distinguish CSS-contract tests from native layout proof.
- Every new first-party runtime module must be tracked, explicitly allowed by
  the local server, and exercised through the HTTP asset/MIME test.

## Scope and Git

Honor the user's session instructions, preserve unrelated work, and stage only
task-related paths when committing is requested. Do not commit, push, install
dependencies, or change global configuration merely to initialize the project.
If Git reports dubious ownership in this shared-storage checkout, use a
per-command `-c safe.directory=/storage/emulated/0/GitHub/pdfjs-coordinates`
override instead of changing global Git configuration.
