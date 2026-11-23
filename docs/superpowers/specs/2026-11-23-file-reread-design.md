# Hybrid PDF re-reading

Status: consolidated design approved by the user, including passive automatic
refresh, unreadable-file warnings, full in-memory document retention, units,
Shift+click, and preservation of page, position, and zoom.

## Intent and scope

Pressing R reads the current PDF from its source again, so a regenerated PDF
can be inspected without restarting the viewer. Support Firefox and Chrome.
Add `run.sh` to start the viewer server with an optional PDF filename, accepting
both Cygwin and Windows paths under Cygwin. The user additionally requested
optional automatic refresh for a server-supplied PDF, allowing long generation
periods during which the file is invalid. The passive readiness policy below was included in the approved consolidated
plan.

## Approaches

- Browser handles alone allow direct re-reading where supported, but do not
  meet the Firefox requirement.
- Server-only loading works across browsers, but requires a server-side filename
  even where the browser could retain direct access.
- The user selected a hybrid: browser handles plus an optional server-supplied
  PDF. Keep ordinary file input and drag/drop available as fallbacks.

## Proposed behavior

- `sh run.sh [--port PORT] [--] [PDF]` starts a Python 3 standard-library server
  on localhost, default port 8000, and prints the viewer URL. No dependencies or
  automatic browser launch. It works when invoked from another directory.
- Relative PDF paths resolve against the caller's working directory. Spaces and
  non-ASCII names are supported. Windows paths must be shell-quoted, for example
  `sh run.sh 'C:\Users\me\My document.pdf'`. Use `cygpath` under Cygwin to
  normalize paths for the selected Python interpreter. Missing/unreadable paths
  and invalid arguments produce a clear startup error.
- Serve the viewer's required static assets and a fixed PDF endpoint, rather
  than exposing the PDF's containing directory. The server accepts only the
  configured PDF, without a browser-controlled filesystem path. Reopen it on
  every request and disable caching, including when a compiler replaces it.
- A configured PDF opens automatically in either browser. R fetches its latest
  bytes. Without a configured PDF, the viewer starts empty as it does today.
- In supporting browsers, choosing a local PDF uses a read-only file handle;
  R obtains a fresh File from that handle. A user-selected file becomes the
  active source, replacing any server source.
- Ordinary file input and drag/drop remain available. Where no persistent
  handle is obtained and no server source is active, pressing R displays a
  textual warning below the rendered page: "Reload failed: this file cannot be
  re-read directly in this browser. Choose or drop the updated PDF again, or
  restart the server with: sh run.sh '/path/to/document.pdf'." Keep the rendered
  page visible and do not claim cached bytes are fresh. The same explanation
  applies if a user selects an ordinary file after opening a server-supplied PDF;
  never silently reload a different source. Clear the warning after a successful
  load or reload.
- Re-reading preserves the current page, zoom, and scroll position, clamping
  the page number if the new PDF has fewer pages and scroll offsets only where
  the new dimensions require it. Preserve both window and canvas-container
  scroll offsets. This applies regardless of the Retain viewport checkbox;
  explicitly loading a different file continues to honor that option.
- Cancelled selection leaves the current source intact. Failed reads or invalid
  replacement PDFs produce a visible error while retaining the last successful
  document. Serialize reloads/rendering so repeated R cannot overwrite a newer
  selection or cause concurrent canvas renders. Ignore R while typing in a form
  field or using browser modifier shortcuts.
- Update README and in-app help to explain both modes and their limitations.

## Verification

Test server startup, current bytes after replacement, errors, fixed endpoint
scope, no caching, and launcher argument/path handling. Test browser reload
source selection, cancellation/failure, state retention and overlapping reloads.
Verify the below-page warning, its workaround hints, preservation of the rendered
page, and clearing the warning after a successful load or reload.
Run shell/Python/JavaScript syntax checks and scoped regression checks. Verify
Firefox/Chrome and real Cygwin behavior where the environment permits; clearly
separate mocked path tests from actual Cygwin validation.

## Automatic refresh extension

Provide an Auto-refresh checkbox for the active server PDF, initially off.
Poll once per second, and wait until file identity, size, and modification time
have remained unchanged for at least two seconds. Recheck metadata before and
after reading the file; defer if it changed or a sharing/read error occurs.
Only commit a replacement after PDF.js loads and renders it successfully.
Keep the last successful page, zoom, and position while waiting or retrying;
retry incomplete/invalid output without a fixed generation timeout. Stop
watching when the user switches to a different source or disables the checkbox.

A generator can fail or stop indefinitely, leaving stable but unreadable output
(for example, XeLaTeX stopped at an error). Stability must never count as a
successful reload. If reading, PDF loading, or rendering the replacement fails,
retain the last successful document and viewport, keep an explanatory textual
warning below it, and continue paced automatic retries while enabled. Do not
advance the successful-version marker, repeatedly report success, blank the
canvas, or show a stream of modal alerts. Retry the same version after failure:
an unchanged corrupt file must not be mistaken for an already loaded version.
Manual R must also allow retrying it. When no document has loaded successfully,
show the initial-load error below the canvas, keep file selection usable, and
allow later manual or automatic recovery. Only successful replacement rendering
clears the error. This is candidate load/render validation, not a claim that
every page of a PDF has been exhaustively validated.

Retain the complete last successful PDF byte snapshot and its live PDF.js
document, not just a bitmap of the currently visible page. Load server PDFs
fully into memory before passing bytes to PDF.js; do not leave the active
document dependent on later range requests to the mutable server endpoint.
While replacement fails, users must still be able to navigate and zoom all
pages of the retained document, including pages never previously rendered.
Prerendering every page is not required. Test failure after replacing/deleting
the disk file, then navigate to an unvisited page of the retained document.

Where the Python runtime supports the native Windows API, take the candidate
snapshot with CreateFileW requesting GENERIC_READ and sharing only
FILE_SHARE_READ | FILE_SHARE_DELETE. Omitting FILE_SHARE_WRITE rejects conflicting
write access. Read through that same handle into memory and close it immediately,
before serving bytes or browser validation. Do not probe then reopen the path.
Associate bytes with handle metadata and reject a candidate superseded by a
path replacement. Sharing failures mean wait and retry, not a blank page.
Keep debounce even with the Windows check to reduce contention with generators.

Native Windows Python launched from Cygwin can use this backend through ctypes.
Cygwin-built Python and other POSIX runtimes use the portable stability fallback;
do not claim native Windows backend support there without real platform evidence.
Allow an existing Python 3 interpreter to be selected with the PYTHON environment
variable (an executable path, not a shell command). The launcher converts both
script and PDF paths for the selected runtime. No runtime installation or silent
switching to another interpreter is authorized.

Neither backend proves the generator will not reopen the file for another pass.
The portable fallback does not prove all writers have closed it, either. Successful
PDF parsing/rendering validates the candidate, not generation completion. The
Windows check briefly excludes new write opens while capturing bytes; document
that limitation. The user ruled out cooperation with any generator, including
completion markers, wrappers, or changing how output is published. Refresh must
work passively with pdflatex, xelatex, lualatex, and other generators.

Readiness verification includes a paused writer, multiple writers, replacement
while reading, retry after sharing errors, and an unchanged valid intermediate
PDF. Windows-specific tests must distinguish real runtime execution from mocks.
Also test stable corrupt/truncated output left indefinitely by a failed
generator, including initial load, repeated automatic/manual attempts, and
recovery after valid output replaces it. Assert that failures cannot alter the
last successful page/zoom/scroll or successful-version marker.

## Coordinate units and clipboard

Add a labeled Units dropdown in the top controls with cm (default), mm, and in.
Use the selected unit in the coordinate display, tooltip, and clipboard output.
Convert PDF points using 72 points per inch and 25.4 mm per inch; preserve zoom
and DPR independence. Keep two decimal places for all units.
Changing units updates the existing crosshair's displayed coordinates immediately
without moving it, rerendering the PDF, or changing page/zoom/scroll. Preserve the
selected unit through reload and through opening a different file.

Ordinary clicks retain the existing Auto-copy behavior and parentheses, for
example `(1.00cm,2.00cm)`. Shift+click copies `1.00cm,2.00cm`, using the selected
unit, without parentheses. Treat Shift+click as an explicit copy action even
with Auto-copy unchecked. Compute coordinates from the click
position rather than relying on a prior hover or a transient Copied message.
Show success only after clipboard writing succeeds; show a visible error if it
fails. Update the help overlay and README for units and Shift+click.

Test known physical positions in each unit across zoom/DPR, immediate unit
changes, default/persistent units, ordinary vs Shift+click output, unchecked
Auto-copy, and clipboard rejection. Preserve the top-left coordinate origin.
