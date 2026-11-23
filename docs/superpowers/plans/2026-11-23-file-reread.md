# Hybrid PDF Re-reading Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Re-read updated PDFs manually or automatically in Chrome and Firefox while preserving the view, and add selectable coordinate units and Shift+click formatting.

**Architecture:** A Python standard-library server exposes static viewer assets, source metadata, and an optional fixed PDF endpoint. The browser keeps one active source: a persistent file handle, the server PDF, or a non-reloadable file snapshot. A serialized loading/rendering flow commits successful replacements and retains the old document on failure.

**Tech Stack:** POSIX shell, Python 3 standard library, browser ES modules, vendored PDF.js; dependency-free tests with Python unittest and Node's test runner.

**Spec:** `docs/superpowers/specs/2026-11-23-file-reread-design.md`

## Global Constraints

- Firefox and Chrome; Windows and Cygwin paths must work under Cygwin.
- `sh run.sh [--port PORT] [--] [PDF]`; localhost only; default port 8000.
- Reload preserves page, zoom, window scroll, and container scroll regardless of Retain viewport.
- Failed reload keeps the last successful document and reports a textual warning below the page.
- Optional automatic refresh of the server PDF: 1-second polling, at least 2 seconds stable, candidate validation, indefinite retry, no generator cooperation. Native Windows write-excluding read where supported; explicit portable heuristic elsewhere.
- Units dropdown: cm default, mm, in; two decimals; Shift+click copies without parentheses even with Auto-copy unchecked.
- No dependency installation, global configuration changes, publishing, or unrelated fixes.
- Preserve existing untracked `AGENTS.md`; no commits unless requested.

## Review Focus

- A compiler atomically replacing the PDF: a fresh request must return replacement bytes.
- Paths with spaces, Unicode, shell characters, and Windows separators: no evaluation or accidental splitting.
- An older asynchronous read finishing after a new selection: the new source must win.
- Invalid replacement or repeated R: retain the last document and avoid concurrent canvas renders.
- Changed page dimensions/count: retain zoom and position, clamping only as necessary.

## Task 1: Local server and launcher

**Files:** Create `run.sh`, `server.py`, `tests/test_server.py`, `tests/test_launcher.py`.

**Interfaces:** `server.py [--port PORT] [PDF]` serves `GET /api/source` as JSON `{ "available": boolean }`, and `GET /api/pdf` as uncached PDF bytes or a clear HTTP error. `/` serves index.html; `/viewer.mjs`, any new first-party browser module, and required `/pdfjs/` assets are explicitly allowed. No arbitrary directory exposure. The launcher forwards arguments without shell evaluation and resolves the repository independently of the working directory.

- [x] Write tests using temporary files and a localhost ephemeral port: source metadata with/without a PDF; original and atomically replaced PDF bytes; no-store headers; missing-file response after startup; rejected arbitrary paths; correct JavaScript MIME type.
- [x] Write subprocess launcher tests: no PDF, relative/absolute filenames from another working directory, spaces/Unicode, invalid arguments/port/file, and `--` for leading-dash filenames. Stub `cygpath`/interpreter platform detection to verify Windows and Cygwin path forwarding for Cygwin Python and native Windows Python, without claiming actual Cygwin execution.
- [x] Run `python3 -m unittest discover -s tests -p 'test_*.py' -v`; confirm failures demonstrate missing implementation.
- [x] Implement server argument validation, static allowlist, metadata, and fixed PDF streaming endpoint in `server.py`. Validate the configured file at startup; reopen on each request; disable HTTP caching.
- [x] Implement `run.sh` with Python 3 discovery, help, safe quoting and platform-aware path conversion through `cygpath` on Cygwin. Keep PDF-relative resolution at caller cwd and use exec for clean shutdown.
- [x] Run Python tests and `sh -n run.sh`; inspect failures and fix within scope.

## Task 1b: Passive server readiness

**Files:** Create `file_snapshot.py`, `tests/test_file_snapshot.py`; extend `server.py` and server tests.

**Interfaces:** `GET /api/source` additionally exposes an opaque version, readiness boolean, and readiness mode (`windows` or `stable`). `GET /api/pdf` returns a consistent snapshot and an opaque version response header, or a retryable 503 if changing/locked. No absolute PDF path is exposed. Snapshot bytes and version always describe the same open file. Metadata polling does not read the entire PDF on every tick.

- [x] Add failing tests with injected clock/stat/open operations for the two-second debounce, size/mtime/identity changes, missing file, changes during capture, atomic replacement, and delayed completion without a fixed timeout.
- [x] Add Windows-only real tests (skipped explicitly elsewhere) for paused/multiple writable handles, sharing-error recovery, and captured bytes read from the write-excluding handle. Mock backend tests verify close-on-error and rejection of a superseded pathname; mocks do not establish Windows behavior.
- [x] Implement metadata/version readiness and same-handle snapshots in `file_snapshot.py`, using fixed-width ctypes signatures and checked Win32 return values on native Windows. Do not load this backend on POSIX/Cygwin Python. Close the handle before returning bytes. Ensure versions are opaque and hash/identity inputs do not disclose paths.
- [x] Extend source/PDF endpoints with readiness, no-store responses, and retryable errors. Accept a startup file that exists but is currently invalid/busy; missing/non-file paths remain startup errors. Honor an explicit PYTHON executable in the launcher and test conversion of script/PDF paths for its runtime.
- [x] Run Python tests; record Windows runtime skips as unverified, not passing platform evidence.

## Task 2: Browser source selection and transactional reload

**Files:** Modify `viewer.mjs`, `index.html`; create focused source/reload module if useful and `tests/reload.test.mjs`.

**Interfaces:** One active source object supplies fresh bytes asynchronously; non-reloadable snapshots explicitly lack a fresh reader. `/api/source` discovery is optional so ordinary static hosting continues working. R invokes the same reload controller for file handles and server sources.

- [x] Write Node tests with browser/PDF.js fakes for fresh bytes from handle/server; no-handle warning and workaround text; failed reads/parse/render preserving old document; cancellation; successful load clearing warning; source changes during pending reload; serialized rendering/repeated R.
- [x] Add state tests verifying page/zoom and both scroll offsets survive successful reload even with Retain viewport unchecked; shrinking page count clamps only the page; invalid replacement leaves state unchanged. Test R exclusion for editable controls and modifier shortcuts.
- [x] Run `node --test tests/*.test.mjs`; confirm the tests fail for the missing behavior.
- [x] Implement persistent-handle picker with capability detection and ordinary input fallback. Keep drop input; obtain a persistent handle when supported by drop APIs. Preserve source on picker cancellation/read failure. A new user selection supersedes startup metadata loading and older reloads.
- [x] Implement optional server-source discovery/autoload with uncached reads. Show actionable reload errors in an accessible text element below the rendered page; retain rendered content on failure. A snapshot source cannot silently fall back to an unrelated server PDF.
- [x] Read server candidates completely into memory before PDF.js loading; retain the complete active byte snapshot and live document until replacement succeeds. Test a corrupt/deleted disk source followed by navigating to an unvisited page and zooming the old PDF; no further disk/HTTP reads may be needed for the retained document.
- [x] Integrate safe replacement loading/rendering. Capture reload state, validate/render replacement before committing it, and clean up superseded PDF resources. Route navigation and zoom through serialized rendering as necessary for reload safety. Preserve the existing coordinate format and canvas DPR alignment.
- [x] Run Node tests and `node --check viewer.mjs` plus syntax checks for added modules.

## Task 2b: Automatic refresh and coordinate controls

**Files:** Modify `viewer.mjs`, `index.html`; add focused browser modules as needed; create/extend `tests/*.test.mjs`.

- [x] Add failing tests for 1-second polling without overlapping reloads, initial off state, enable/disable, unchanged versions, retryable busy/missing/invalid candidates, no success-version advancement after failed rendering, source switching, and stopping late automatic results after disable. Assert page/zoom/both scroll offsets remain unchanged through failures and successful automatic refresh.
- [x] Explicitly test failed XeLaTeX-style output: a stable truncated/corrupt PDF across many polling ticks, parse success followed by render failure, initial invalid PDF without a last-good document, manual retry of the failed version, and recovery after valid replacement. Assert a persistent below-page warning, continued file selection, paced non-overlapping retries, unchanged last-good canvas/view, and no successful-version advancement or premature warning clearing.
- [x] Implement a labeled Auto-refresh checkbox enabled only for the active server source. Poll metadata, fetch only a ready changed version, and reuse the transactional reload flow. Keep pending status/warnings below the page and clear them after successful load. Prevent uncaught poll failures or repeated blocking dialogs.
- [x] Add failing known-position tests for 72 PDF points -> 2.54cm, 25.40mm, 1.00in across scale/DPR, default cm, immediate unit updates, and selected-unit persistence. Test ordinary click `(1.00cm,2.00cm)` and Shift+click `1.00cm,2.00cm`, including absent prior hover, transient tooltip, Auto-copy unchecked, and clipboard rejection.
- [x] Implement the Units dropdown and shared coordinate formatting from exact physical-unit factors. Update display/tooltip/copy paths without rerendering or changing viewport state. Shift+click explicitly copies without parentheses; ordinary clicks keep Auto-copy semantics. Await clipboard completion before reporting success.
- [x] Run Node tests and syntax checks; inspect UI/help consistency.

## Task 3: Documentation and full verification

**Files:** Modify `README.md`, help in `index.html`, and this plan's evidence ledger.

- [x] Document launcher examples including Cygwin and quoted Windows paths, port/interpreter selection, Python requirement, reload sources, unsupported snapshot warning, state retention, optional automatic refresh, passive readiness guarantees/limits, units, and Shift+click. Update help consistently. Do not require generator configuration changes.
- [x] Run all Python/Node tests, shell/JS/Python syntax checks, and whitespace checks over the whole delta, including new files.
- [x] Exercise the running HTTP server through the launcher with an external PDF and replacement. Use available browser tooling for actual Firefox/Chrome PDF loading, R, state retention, and warning display; if unavailable, disclose the exact unverified browser/Cygwin checks.
- [x] Obtain one independent evidence-first completion review using `gpt-6.1-sol` at medium effort, read-only, no recursive delegation. Review every design criterion and the complete delta against baseline `3e281f1`; distinguish preexisting `AGENTS.md`. Fix blocking findings and rerun affected checks.
- [x] Record results, limitations, and final working-tree state. Leave changes uncommitted.

## Compact evidence ledger

- Baseline: `3e281f1` on `main`; initial tree contained only untracked initialization documentation (`AGENTS.md` and design).
- Design: user approved hybrid access and below-page warning; emphasized preserving position and zoom.
- R1 server/launcher: implemented and verified by real shell/HTTP tests and stubbed Cygwin path-conversion tests.
- R2 browser reload and warning: implemented; verified by core/DOM integration tests and real PDF.js parsing. Real browser rendering remains unverified.
- R3 state retention and failure/concurrency invariants: implemented; locally verified including review regression fixes.
- R4 docs, local verification, independent audit: complete; platform limitations explicitly disclosed below.
- R5 optional automatic refresh and passive readiness: implemented and locally verified; native Windows behavior remains unverified (two tests skipped). Astra read-only review recommended short write-excluding snapshots on native Windows, portable heuristic elsewhere, and no claim of generator completion; user ruled out generator cooperation.
- R5 failure criterion: user explicitly required handling a generator stuck at an error leaving unreadable PDF output; stable-invalid and initial-invalid cases, persistent warnings, last-good preservation, and later recovery are required tests.
- R6 selectable units and Shift+click: implemented and verified with approved two-decimal and explicit-copy semantics.
- User approved consolidated plan and inline execution with one independent review.
- Ruling: execute in the existing checkout on feature/hybrid-reload rather than creating another worktree; this preserves the approved untracked documents and avoids unnecessary workspace setup. No commits or publication.
- Ruling: use this plan ledger as the single durable record; do not create duplicate ignored SDD bookkeeping for an uncommitted change.
- Pre-flight: Tasks 1/1b produce source readiness/version endpoints consumed by 2/2b; version must identify the actual captured bytes. Task 2 render state is shared by automatic refresh and coordinate UI; all page rendering uses staging canvases.
- Execution started with Task 1 failing tests; completed as recorded below.

### Implementation evidence (2026-11-23)

- R1/R5 server/launcher/snapshot implemented: initial RED 12 missing-implementation failures, then Python suite GREEN (15 tests, 2 native-Windows skips). Real HTTP checks cover fresh bytes, atomic replacement, busy/missing source, no-store and static scope. Launcher subprocesses cover relative spaces/Unicode/leading dash, errors, and stubbed Cygwin/native-Python conversion.
- R2/R3 reload and retained view implemented: core RED 16 missing-feature assertions -> GREEN. UI RED 11 missing-feature assertions -> GREEN. Expanded suite now 31 Node tests passing, including full-document retention through failure, navigation, units, copy, delayed metadata, and source changes.
- Found and repaired pre-load zoom handling: selecting 600% before opening a PDF reverted to 150%; new test RED -> GREEN after updating empty-view zoom state.
- Ruling: startup retries retryable readiness errors until its initial read completes; subsequent automatic refresh remains off until explicitly enabled. Otherwise a valid command-line PDF could fail to open merely because the browser reached the server within the initial quiet period.
- Ruling: reject missing PDF header/final EOF marker before PDF.js parsing, and set stopAtErrors=true; PDF.js recovery alone could accept unfinished output. Candidate load/render success does not validate every page.
- R4 documentation written; final verification/review results recorded below. No browser binaries or browser automation tools found; Windows and Cygwin runtimes are unavailable. Those runtime checks will be reported unverified.
- Next: complete remaining boundary tests and real PDF.js parsing check if feasible, then full verification and independent audit.

- Pre-audit verification: Python 16 total (14 pass, 2 native-Windows skips); Node 35/35 pass. Shell/JS/Python syntax checks pass. Diff whitespace check uses per-command core.whitespace=cr-at-eol to respect existing index.html CRLF; new-file whitespace scan passes. No Git config changed.
- Real PDF.js integration passes: load a complete two-page snapshot, delete disk file, reject corrupt replacement, then access unvisited page 2 and recover the original bytes from the retained document. This uses the actual vendored parser with an unused DOMMatrix import stub, not actual canvas rendering.
- Launcher integration now exercises serving the external PDF and atomic replacement through the actual sh run.sh subprocess (not only the Python handler).
- Implementation snapshot ready for read-only independent review. No more source writers during review. Browser/device and native Windows/Cygwin execution remain unverified due to unavailable runtimes; documented in README.

### Final audit and completion evidence

- Independent read-only completion audit: gpt-6.1-sol, medium, fresh context. Reviewer independently reran the pre-fix suites and identified three Important findings and one lower-frequency default-port defect. No recursive workers or source edits by the reviewer.
- Fixed queued R/source reversal: `R queued during a pending selection cannot restore the preceding source` RED -> GREEN. A queued reload now requires its captured source to remain current.
- Fixed blank integer zoom dropdown: DOM fakes now parse actual HTML option values and model exact select matching; integer zoom regression and existing viewport tests RED -> GREEN. syncZoom assigns the actual matching option value.
- Fixed symlink publication: server-startup/symlink regression RED -> GREEN. Preserve the absolute supplied pathname rather than resolving the link once; later publications are followed.
- Final: Ruling: treat the default-port Host defect as functional rather than optional polish because --port explicitly accepts 80 and the printed viewer URL otherwise rejects ordinary browser requests. Covered by a RED -> GREEN HTTP Host spelling regression; accept bare loopback names only when the actual server port is 80. Cost: a narrowly broadened loopback Host allowlist for that valid configuration.
- Added Win32 boundary mocks for deny-write flags, same-handle ownership, and closing after descriptor-conversion failure; these do not replace the two real native-Windows tests skipped here.
- Final full Python command: `python3 -m unittest discover -s tests -p 'test_*.py' -v` -> 20 total, 18 passed, 2 skipped (native Windows writer/mapping behavior).
- Final full Node command: `node --test tests/*.test.mjs` -> 37 passed, 0 failed. Real parser intentionally emits its existing Node-build warning and corrupt-candidate recovery warning; no failures.
- Final syntax checks: `sh -n run.sh`; `node --check viewer.mjs`; `node --check viewer-core.mjs`; `python3 -m py_compile server.py file_snapshot.py tests/test_server.py tests/test_launcher.py tests/test_file_snapshot.py` -> PASS.
- Final whitespace checks: tracked delta with per-command `core.whitespace=cr-at-eol` plus explicit scan of all new task files -> PASS. Existing HTML CRLF preserved. No global configuration changes.
- Review considerations: real Firefox/Chrome rendering, touch/clipboard permissions, native Windows sharing, and real Cygwin runtime execution are unverified because those runtimes/tools are absent. Exhaustive every-page validation and proof of generator completion are outside the approved guarantee; candidate load/render plus retained bytes are the implemented contract. Preexisting CSS issues are unchanged and outside this feature's scope.
- Ruling costs: using the current checkout means no additional worktree isolation, but changes are confined to a feature branch and remain uncommitted; one ledger omits automatic SDD script metadata but preserves all evidence here; initial busy-open retries may continue with Auto-refresh off until the first read is possible; strict PDF envelope/stopAtErrors checks may reject nonstandard PDFs that permissive PDF.js could recover. These are deliberate recorded implementation choices, not claims of stronger readiness guarantees.
- Final tree: feature/hybrid-reload, HEAD remains baseline 3e281f1; modified README.md/index.html/viewer.mjs, new .gitignore/server.py/file_snapshot.py/run.sh/viewer-core.mjs/tests and approved docs. Existing untracked AGENTS.md preserved byte-for-byte. No commits, staging, merges, pushes, installations, or publication. No task-owned temporary worktree or SDD workspace was created to clean up.
- Remaining required work: none within available-platform verification scope. Follow-up platform checks: real Firefox/Chrome UI/render/clipboard/touch and native Windows/Cygwin startup/path/sharing cases.

### User-requested review and commit

- The user invoked review-and-commit after accepting implementation. This now authorizes a scoped commit, superseding the earlier instruction to leave implementation uncommitted; pushing remains unauthorized.
- Reused the qualifying independent gpt-6.1-sol completion audit and verified its regression fixes remain covered. Pre-commit self-review found stale repository guidance and incomplete Python API documentation; both were corrected without changing runtime behavior. No blocking correctness findings remain within the available-platform scope.
- Applied assertive-quality-gate: reviewed external path/port validation, same-handle ownership/cleanup, capture identity checks, fixed HTTP scope/no-store behavior, transactional source guards, warnings and preserved document/view state. Directory QC/manual and check-redundancy steps do not apply to this repository; no shared skills were changed.
- Updated AGENTS.md to reflect current units, test suites, server/source architecture, and guardrails learned from the source-selection, zoom-value, and symlink review findings. Added DEVELOPMENT.md with architecture, invariants, test commands, and exact remaining platform checks; README links it.
- Expanded public Python API docstrings in consistent Google style. Added optional Hypothesis coverage for 40 generated write/quiet-period sequences; it is already installed on this host and remains an optional test dependency. Confirmed the module skips cleanly under python3 -S without site packages. Extended Cygwin boundary samples to normal backslash Windows paths, mixed paths, and literal shell metacharacters.
- Targeted pytest suites passed before full verification. Final pre-commit `python3 -m pytest -q`: 19 passed, 2 native-Windows skips, 8 path-conversion subtests passed. Final `node --test tests/*.test.mjs`: 37 passed. Shell/JS/Python syntax checks passed; whitespace checks passed with existing HTML CRLF respected and all new files scanned.
- Real Firefox/Chrome rendering, clipboard/touch, and native Windows/Cygwin behavior remain explicitly unverified here. Readiness is not proof of generator completion; candidate validation is not exhaustive every-page validation. These limitations remain unchanged and documented.
- Commit scope: application/server/launcher, test suites, approved design/plan, README/DEVELOPMENT/AGENTS, and cache ignores only. Vendored pdfjs assets and LICENSE unchanged. Generated caches stay ignored; no private or ad hoc artifacts are included.
