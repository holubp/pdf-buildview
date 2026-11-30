# Following PDF references and copying page text

This design covers embedded links and selectable text on the one PDF page the viewer displays. It builds on the coordinate and reload behavior in commit `6b38dc3`. Firefox and Chrome are the target browsers. The accompanying [implementation plan](../plans/2026-11-30-pdf-links-and-text.md) contains the worker handoff and verification steps.

## Page interaction

Use a labelled **Mode** control in the top toolbar with **Coordinates** and **Read**. Start a new viewer session in Coordinates. Keep the chosen mode through file changes, reloads, zoom, and navigation. Switching modes acts immediately on the displayed page and preserves zoom, position, units, and the Auto-copy preference.

| Interaction | Coordinates | Read |
| --- | --- | --- |
| Click or tap on a PDF link | Same coordinate operation as anywhere on the page | Follow the internal link or show the external URL prompt |
| Click or tap elsewhere | Existing Auto-copy behavior | Normal reading and selection |
| Shift+click | Copy coordinates without parentheses even with Auto-copy off | Allow the browser’s text selection behavior |
| Drag across text, including linked text | Existing coordinate behavior | Select text, including across runs or lines on the current page |
| Touch | Existing swipe and pinch controls | Tap a link, long-press for native selection and adjust its handles. Pan with one finger. A two-finger pinch uses the existing viewer zoom. Neither selection nor pinch activates a link |
| Keyboard | Existing viewer and toolbar commands | Tab to links and press Enter to activate. Use native Copy for selected text, including Ctrl+C or Cmd+C |

The mode control gives mouse, touch and keyboard users the same explicit choice. An Alt+click shortcut would still need a discoverable touch equivalent and would compete with desktop shortcuts. An unconditional click on a link would displace coordinate copying on precisely that part of a page. Two modes avoid both conflicts. Read mode reserves one-finger gestures for reading. The page buttons and navigation keys remain available. The Coordinates mode keeps the crosshair and coordinate tooltip. Hide these in Read so they cannot cover a passage.

## Internal and external links

Use link annotations embedded in the PDF, including named destinations such as LaTeX cross-references. Follow a same-page or cross-page reference at the user's current zoom. Bring its specified point, line or rectangle into view. Page-only links go to the displayed top of the page. The sidebar bookmark list keeps its existing page-only navigation. Malformed or missing targets give a local message and leave the reader's view intact.

For external links, “check” means (1) validate the URL locally and (2) show the complete canonical address as literal text so the reader can decide. Accept absolute HTTP and HTTPS URLs from PDF.js. Provide **Cancel** and **Open in new tab**. Only explicit confirmation may open the displayed address. The new tab has no opener and receives no referrer. The viewer makes no preliminary request to the destination. Unsupported schemes, attachments, forms and document actions have no activation path. An already extracted web address is treated as data even when PDF.js normalized it from another action. The viewer never evaluates the underlying action.

## Page text and reload behavior

Render the visible page with the current canvas pipeline. Use PDF.js's text layer for native selection and copying of embedded text. Copy the selected passage in PDF text order. Image-only pages remain readable and measurable. OCR, reconstructing a document's reading order, and selection spanning several pages are outside this feature.

Link regions and selectable text belong to the exact displayed PDF, page and viewport. A failed reload keeps the previous page's working text and links and the existing warning. A successful page, zoom or document replacement can clear the old selection. Retire stale controls, prompts and asynchronous work. Failures extracting optional text or links affect only that capability on the current page.
