/** Own the optional selectable text for the exact committed page and viewport. */
export function createPageSurface({ doc, pdfjsLib, host }) {
  let page = null, mode = 'coordinates', current = null;

  function constrainSelection() {
    const container = current?.container;
    const selection = doc.getSelection?.();
    if (!container?.isConnected || !container.childNodes.length || !selection?.rangeCount ||
        selection.isCollapsed) return;
    const last = container.childNodes.length;
    if (selection.rangeCount > 1) {
      // Firefox can hold several disjoint ranges. Leave chrome-only selections alone.
      const ranges = Array.from({ length: selection.rangeCount }, (_, index) => {
        const range = selection.getRangeAt(index);
        return { range, includesText: range.intersectsNode(container) };
      });
      if (!ranges.some(({ includesText }) => includesText)) return;
      for (const { range, includesText } of ranges) {
        if (!includesText) {
          selection.removeRange(range);
          continue;
        }
        if (!container.contains(range.startContainer)) range.setStart(container, 0);
        if (!container.contains(range.endContainer)) range.setEnd(container, last);
      }
      return;
    }
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    const anchorInside = container.contains(anchorNode), focusInside = container.contains(focusNode);
    if (anchorInside && focusInside) return;
    const range = selection.getRangeAt(0);
    if (!anchorInside && !focusInside && !range.intersectsNode(container)) return;
    const forwards = range.startContainer === anchorNode && range.startOffset === anchorOffset;
    const start = forwards ? 0 : last, end = forwards ? last : 0;
    if (anchorInside) selection.extend(container, end);
    else selection.setBaseAndExtent(container, start, focusInside ? focusNode : container,
      focusInside ? focusOffset : end);
  }

  doc.addEventListener('selectionchange', constrainSelection);
  // Constrain again in case Copy arrives before a scheduled selectionchange.
  doc.addEventListener('copy', constrainSelection);

  function retire() {
    const previous = current;
    current = null;
    if (!previous) return;
    const selection = doc.getSelection?.();
    if (previous.container?.isConnected && selection && !selection.isCollapsed) {
      for (let i = selection.rangeCount - 1; i >= 0; i--) {
        const range = selection.getRangeAt(i);
        if (range.intersectsNode(previous.container)) selection.removeRange(range);
      }
    }
    previous.container?.remove();
    previous.textLayer?.cancel();
  }

  async function renderText(view) {
    const { pdfPage, viewport } = view.page;
    const container = doc.createElement('div');
    container.className = 'textLayer';
    container.style.setProperty('--total-scale-factor', viewport.scale * viewport.userUnit);
    view.container = container;
    try {
      const textContentSource = pdfPage.streamTextContent();
      view.textLayer = new pdfjsLib.TextLayer({ textContentSource, container, viewport });
      await view.textLayer.render();
      if (current === view) host.append(container);
    } catch {
      // Text extraction is independent of the visible canvas and reload status.
    } finally {
      view.textLayer = null;
    }
  }

  function publish() {
    retire();
    if (mode !== 'read' || !page) return;
    const view = { page, container: null, textLayer: null };
    current = view;
    // Start extraction after the committed canvas/view state has been published.
    queueMicrotask(() => { if (current === view) void renderText(view); });
  }

  return {
    setPage(committed) { page = committed; publish(); },
    setMode(nextMode) {
      if (mode === nextMode) return;
      mode = nextMode;
      publish();
    },
    dispose() {
      doc.removeEventListener('selectionchange', constrainSelection);
      doc.removeEventListener('copy', constrainSelection);
      page = null;
      retire();
    },
  };
}
