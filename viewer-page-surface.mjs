/** Own the optional selectable text for the exact committed page and viewport. */
export function createPageSurface({ doc, pdfjsLib, host }) {
  let page = null, mode = 'coordinates', current = null;

  function retire() {
    const previous = current;
    current = null;
    if (!previous) return;
    const selection = doc.getSelection?.();
    if (previous.container?.isConnected && selection && !selection.isCollapsed) {
      for (let i = 0; i < selection.rangeCount; i++) {
        if (selection.getRangeAt(i).intersectsNode(previous.container)) {
          selection.removeAllRanges();
          break;
        }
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
    dispose() { page = null; retire(); },
  };
}
