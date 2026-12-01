# pdfjs-coordinates

A general-purpose, browser-based PDF viewer powered by PDF.js. Read and select
text, navigate with thumbnails and bookmarks, and follow links within a PDF
or open web links after reviewing their addresses.

The viewer was developed with (La)TeX and TikZ workflows in mind. Reload a
PDF after recompiling, keep your page, zoom, and scroll position, and use
Coordinates mode to copy measurements in cm, mm, or inches for placing TikZ
elements. The local server can refresh the PDF automatically as it changes.

## Start the viewer

Python 3 and a modern browser are required for the supplied launcher. No package
installation or build step is needed; PDF.js and its matching worker are bundled
in `pdfjs/`.

```sh
sh run.sh
sh run.sh /path/to/document.pdf
sh run.sh --port 8080 'my document.pdf'
```

Open the URL printed by the launcher (default `http://127.0.0.1:8000/`). The server
binds to localhost and serves only viewer assets and the one configured PDF,
including when that PDF lives outside the repository. Without a filename, use
**Choose File** or drag a PDF onto the page. Relative filenames resolve from the
directory where you run the command, not the repository directory. `--` ends
options if a filename starts with `-`.

Under Cygwin, both Cygwin and quoted Windows paths work:

```sh
sh run.sh '/cygdrive/c/Users/me/My document.pdf'
sh run.sh 'C:\Users\me\My document.pdf'
sh run.sh 'C:/Users/me/My document.pdf'
```

The launcher discovers `python3`, falling back to `python` if it is Python 3.
Select an existing interpreter using `PYTHON`; its value must be one executable
name/path, without command-line arguments:

```sh
PYTHON='/cygdrive/c/Python313/python.exe' sh run.sh 'C:\work\document.pdf'
```

The launcher converts both the script path and PDF path for the selected runtime
using Cygwin's `cygpath`. Native Windows Python can use Windows writer exclusion;
Cygwin-built Python uses the portable stability checks described below.

Run `sh run.sh` without a filename to serve only the viewer assets. For static
hosting, publish just the viewer assets. The generic server command
`python3 -m http.server --bind 127.0.0.1 8000` serves the entire current
directory. Use it from a directory containing only files intended for serving.
ES modules require HTTP or HTTPS.

## Opening PDFs from other sources

The viewer opens PDFs without document scripting, XFA, or dynamic code
evaluation. Read mode shows the full address of an external HTTP(S) link
and asks for confirmation before opening it.

Files up to and including 256 MiB can be opened. If an embedded image exceeds
the rendering limit, the viewer reports the error and keeps the last readable view. Very large
link layers and bookmark trees are limited and display a notice. These
limits reduce memory use. PDF parsing can still take time or fail.

## Controls

| Action | Control |
| --- | --- |
| Open PDF | Choose File, drag/drop, or supply a filename to `run.sh` |
| Re-read current PDF | **R**, without Ctrl/Alt/Shift/Command |
| Automatic refresh | **Auto-refresh** checkbox, on by default for a server PDF |
| Previous/next page | Buttons, **P/N**, **Page Up/Page Down**, **Ctrl+Left/Right**, or a one-finger horizontal swipe in Coordinates |
| First/last page | **Home/End** |
| Jump to a page | Edit the page number at the top right and press **Enter** or **Go** |
| Back/forward through views | **B** / **F** restore the page, zoom, and scroll position |
| Browse page previews or bookmarks | **Thumbnails** or **Bookmarks**, then choose a page with a click, **Enter**, or **Space** |
| Resize navigation column | Drag the divider, or focus it and use **Left/Right** |
| Page interaction | **Mode** dropdown or **M** to cycle modes. **Coordinates** (default) measures positions. **Read** enables text selection. |
| Copy PDF text | In **Read**, drag across text or long-press and adjust selection handles, then use the browser’s Copy command |
| Follow a PDF reference | In **Read**, click or tap an internal link, or focus it with **Tab** and press **Enter** |
| Open a web link | In **Read**, activate the link, review the full HTTP(S) address, and choose **Open in new tab** or **Cancel** |
| Zoom | Dropdown, **+ / -**, or two-finger pinch. The display scales up even when its bitmap reaches the memory limit. |
| Coordinate units | **Units** dropdown: **cm** (default), **mm**, **in** |
| Move crosshair | Mouse, or **Alt+Arrow** in one CSS-pixel increments |
| Copy coordinates | Click with **Auto-copy** checked |
| Copy without parentheses | **Shift+click**, including with Auto-copy unchecked |
| Scroll | Browser scrolling, arrow keys, or **Ctrl+Up/Down** for vertical scrolling |
| Help | Help button or **H**; **Esc** closes it |

**P/N**, **Page Up/Page Down**, and **Home/End** navigate the PDF while
dropdowns, buttons, or checkboxes retain focus. Arrow keys still change a focused
dropdown option. Text editing and Ctrl+Shift+Arrow keep their usual shortcuts.

In Read, the cursor changes to a hand over active links.
Page turns and links add their starting view to the history, including links
within a page. A new jump clears the forward history. Reloading the same
source keeps the history. Opening a different file starts a new history.

Internal links keep your zoom and scroll to their destination. Sidebar bookmarks go
to the destination page. If a link has an invalid destination, the viewer reports
it and keeps your current view. Read supports selecting embedded text on the displayed page. Image-only pages need OCR before their text can be selected.

For a web link, the viewer checks the address locally and displays it as text.
Confirming opens it in a separate tab with no opener or referrer.

Thumbnails and Bookmarks open independently on the left, with separate scroll
areas when both panels are open. The shared column starts at 20% of the window
width and can be resized from 10% to 50%. The arrow keys resize the column in
five-percentage-point steps when the divider has focus. Deeply nested bookmarks
can be scrolled horizontally in a narrow panel. The PDF remains scrollable
beside the panels.

Thumbnails scroll to the current page when opened or when the displayed page
changes. Scroll the panel to browse other pages. Choosing a thumbnail or an
internal bookmark goes to that page at the current zoom. Bookmarks preserve
scroll offsets within the bounds of the destination page. External links and
PDF actions appear as labels. Open panels stay open when a PDF is reloaded or
replaced. A newer page choice takes precedence over a bookmark that is still
resolving. If a focused row is removed, focus moves to the panel. Closing the
focused panel returns focus to its toolbar button.

Mode changes preserve the current page, zoom, scroll position, units, and
Auto-copy setting. The chosen mode also survives reloads and opening another
file. In Read, pan with one finger and use two fingers to pinch. The viewer
applies the Read pinch zoom when both fingers lift.

Read selects embedded text from the displayed page in PDF text order. Layouts
such as multiple columns may extract in a different order from how they look.
Image-only pages still display and can be measured in Coordinates. Read
selection applies to one page at a time and uses the PDF's existing text.

All coordinate values have two decimal places and a unit suffix. A normal click
copies `(2.54cm,5.08cm)`; Shift+click copies `2.54cm,5.08cm`. In inches, those
positions become `(1.00in,2.00in)`. Changing units updates the crosshair readout
immediately without changing the page or zoom. The selected unit survives reload
and opening another file. Clipboard access requires browser permission and a
secure context; the localhost URL is suitable. Copy failures are shown below the
page instead of reporting success.

## Re-reading and generated PDFs

**R** reads fresh contents from the active source:

- A PDF configured on the server is re-read from its pathname in Firefox and
  Chrome. It opens automatically when the viewer starts.
- Where supported, Choose File retains a browser file handle and R reads it
  again. Dropped files also retain a handle when the browser supplies one.
- Ordinary file selections/drops without a persistent handle cannot be reliably
  re-read. R shows a warning **below the page**, suggesting that you choose/drop
  the updated file again or start `sh run.sh '/path/to/document.pdf'`.

Selecting a different file changes the active source. The viewer never silently
reloads the previously configured server PDF in place of a local selection.
Cancelled or failed selections keep the previous loaded document available.

Manual and automatic re-reading preserve **page number, zoom, and scroll
position**, regardless of the **Retain viewport** checkbox. That checkbox applies
to opening a different file. If the replacement has fewer pages or smaller page
dimensions, page/scroll positions are clamped only as necessary.

**Auto-refresh** polls the server PDF once per second by default. Uncheck it to
stop automatic retries and polling. The first open can still finish and **R**
can still re-read the server PDF. File handles and ordinary file selections
suspend polling and show a disabled checkbox. The server waits
for at least two seconds without changes to file identity, size, or modification
time, and checks that the file is unchanged while capturing its bytes. On native
Windows Python, capture additionally uses a read handle that excludes conflicting
write access. The handle is held only while copying bytes into memory, then
released before HTTP transmission and browser parsing. This briefly prevents new
writers from opening the same file; it is not held while rendering or waiting.

These checks work without modifying pdflatex, xelatex, lualatex, or other
generators. They **do not prove that all generation passes have finished**: a
generator might close the file and reopen it later. On POSIX/Cygwin Python,
unchanged metadata is a heuristic and a paused writer can appear ready. Even a
valid intermediate PDF may be displayed between passes.

Unfinished, corrupt, missing, or locked output produces a persistent warning
below the page. The viewer checks the PDF header/end marker, then stages PDF.js
loading and rendering away from the visible canvas. A failed attempt keeps the
**complete previous PDF in memory**, so all its pages remain navigable and
zoomable, including pages not visited before the disk file became invalid.
Pages are rendered on demand; they are not all prerendered. No further reads of
the disk file are needed to navigate the retained document.

Automatic retries remain paced while enabled, without a fixed generation timeout
or modal alert loop. An invalid file left behind by a failed generator is not
marked successfully loaded. R can retry it; successful replacement clears the
warning. Initial unreadable files also show an error and allow later recovery or
another file selection. Loading and rendering a candidate does not exhaustively
validate every page of the PDF. Replacements temporarily require memory for both
the old and candidate documents and their rendered pages.

## Viewer diagnostics

Run `sh run.sh -d /path/to/presentation.pdf` to show the browser's diagnostics
in both the viewer and the server terminal. Use `-v` or `--verbose` for HTTP
request logs only. `-d` or `--debug` enables both. Routine source polls are omitted.

For browser diagnostics alone, append `#debug` to the viewer URL, for example
`http://127.0.0.1:8000/#debug`. For a blank page, report the canvas CSS box,
canvas sample and browser version. On Windows, mention whether you used Cygwin
or native Windows Python. For a missed tap, switch to Read mode and report the
touch and link-hit lines after tapping the link.

## Positioning TikZ elements on a page

In Coordinates mode, the origin is the displayed page's top left. X increases
to the right and Y increases downward. The TikZ overlay below uses the same
origin and directions so you can paste a copied coordinate into the node
position.

```latex
\begin{tikzpicture}[remember picture,overlay,
    yscale=-1, shift={(current page.north west)}]
    \node at (4cm,9.77cm) {test};
\end{tikzpicture}
```

## Development and verification

- `index.html` and `viewer-entry.mjs`: controls, styles, startup, and status messages.
- `viewer.mjs`: browser events, PDF.js staging, canvases, and viewport state.
- `viewer-core.mjs`: coordinate formatting, source readers, serialized replacement,
  and automatic-refresh control.
- `viewer-panels.mjs`: resizable thumbnail and bookmark panels for the displayed PDF.
- `viewer-page-surface.mjs`: selectable text and link controls for the displayed page.
- `viewer-links.mjs`: destination resolution, link geometry, and external URL validation.
- `run.sh`, `server.py`, `file_snapshot.py`: launcher, fixed-source HTTP server,
  and passive readiness/snapshot handling.
- `pdfjs/`: vendored PDF.js assets; keep the library and worker versions matched.

Run the dependency-free checks from the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py' -v
node --test tests/*.test.mjs
sh -n run.sh
node --check viewer.mjs
node --check viewer-core.mjs
node --check viewer-panels.mjs
node --check viewer-page-surface.mjs
node --check viewer-links.mjs
python3 -m py_compile server.py file_snapshot.py
```

Tests cover real local HTTP requests and shell subprocesses, plus browser UI
behavior using DOM/PDF.js fakes. Native Windows writer/mapping tests skip on other
runtimes. Cygwin conversion tests use stubs and are not actual Cygwin validation.
Real Firefox/Chrome rendering, clipboard permissions, touch behavior, and native
Windows/Cygwin behavior still require checks on those platforms.

For architecture and platform verification steps, see [DEVELOPMENT.md](DEVELOPMENT.md).
If pytest is already installed, `python3 -m pytest -q` runs the same Python tests.
The optional Hypothesis readiness test explores varied write/quiet-period
sequences when Hypothesis is available and skips when it is absent. Neither is
a runtime dependency; installing them is unnecessary to run the viewer or the
standard test suites.

## License

Apache License; see [LICENSE](LICENSE).
