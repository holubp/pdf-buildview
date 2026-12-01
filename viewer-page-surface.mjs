/** Own the optional text and link layers for the exact committed page and viewport. */
import { annotationRegions, externalWebUrl } from './viewer-links.mjs';

const CLICK_SLOP = 8;
const LONG_PRESS_MS = 500;
const MAX_SCANNED_ANNOTATIONS = 4096;
const MAX_LINK_REGIONS = 512;
const MAX_SCANNED_QUADS = 2048;
// PDF annotation flags: Invisible, Hidden, NoView.
const NON_DISPLAY_FLAGS = 1 | 2 | 32;

export function createPageSurface({ doc, pdfjsLib, host, onInternalLink, onExternalLink, onFocusLost, onLinksChanged }) {
  let page = null, mode = 'coordinates', current = null, press = null, release = null;

  function pageHasSelection() {
    const container = current?.container;
    const selection = doc.getSelection?.();
    if (!container?.isConnected || !selection || selection.isCollapsed) return false;
    for (let i = 0; i < selection.rangeCount; i++) {
      if (selection.getRangeAt(i).intersectsNode(container)) return true;
    }
    return false;
  }

  function cancelLinkGesture() { press = release = null; }

  function hitLink([x, y]) {
    const links = current?.links;
    for (let i = (links?.length ?? 0) - 1; i >= 0; i--) {
      if (links[i].regions.some(({ left, top, right, bottom }) =>
        x >= left && x < right && y >= top && y < bottom)) return links[i];
    }
    return null;
  }

  function primaryClick(event) {
    return event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
  }

  function activateLink(link, fromTap = false) {
    if (current !== link.view) return;
    if (link.url) return onExternalLink(link.url, link.control, fromTap);
    return onInternalLink(link.destination);
  }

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

  function selectionChanged() {
    constrainSelection();
    if ((press || release) && pageHasSelection()) cancelLinkGesture();
  }
  doc.addEventListener('selectionchange', selectionChanged);
  // Constrain again in case Copy arrives before a scheduled selectionchange.
  doc.addEventListener('copy', constrainSelection);

  function retire() {
    const previous = current;
    current = null;
    onLinksChanged();
    cancelLinkGesture();
    if (!previous) return;
    const selection = doc.getSelection?.();
    if (previous.container?.isConnected && selection && !selection.isCollapsed) {
      for (let i = selection.rangeCount - 1; i >= 0; i--) {
        const range = selection.getRangeAt(i);
        if (range.intersectsNode(previous.container)) selection.removeRange(range);
      }
    }
    if (previous.linkLayer?.contains(doc.activeElement)) onFocusLost();
    previous.linkLayer?.remove();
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

  async function renderLinks(view) {
    const { pdfPage, viewport } = view.page;
    try {
      const annotations = await pdfPage.getAnnotations({ intent: 'display' });
      if (current !== view) return;
      const layer = doc.createElement('div');
      layer.className = 'pageLinks';
      const links = [];
      let remainingRegions = MAX_LINK_REGIONS, remainingQuads = MAX_SCANNED_QUADS;
      let limited = annotations.length > MAX_SCANNED_ANNOTATIONS;
      for (let index = 0; index < Math.min(annotations.length, MAX_SCANNED_ANNOTATIONS); index++) {
        const annotation = annotations[index];
        if (annotation.annotationType !== pdfjsLib.AnnotationType.LINK ||
            annotation.annotationFlags & NON_DISPLAY_FLAGS || annotation.hidden || annotation.noHTML) continue;
        const destination = annotation.dest;
        const url = externalWebUrl(annotation);
        if (!url && (annotation.url != null || annotation.unsafeUrl != null || annotation.action != null ||
            annotation.resetForm != null || annotation.setOCGState != null || annotation.attachment != null ||
            !(Array.isArray(destination) || typeof destination === 'string'))) continue;
        if (!remainingRegions) {
          limited = true;
          break;
        }
        // Clipped quads still consume inspection work.
        const quads = Math.ceil((annotation.quadPoints?.length ?? 0) / 8);
        if (quads > remainingQuads) {
          limited = true;
          break;
        }
        remainingQuads -= quads;
        if (quads > remainingRegions) {
          limited = true;
          continue;
        }
        const regions = annotationRegions(annotation, viewport);
        if (!regions.length) continue;
        remainingRegions -= regions.length;

        const control = doc.createElement('button');
        control.type = 'button';
        control.setAttribute('role', 'link');
        control.setAttribute('aria-label', annotation.contentsObj?.str?.trim() || `${url ? 'Web link' : 'PDF reference'} ${links.length + 1}`);
        control.className = 'pageLink';
        const [first] = regions;
        Object.assign(control.style, {
          left: `${first.left}px`, top: `${first.top}px`,
          width: `${first.right - first.left}px`, height: `${first.bottom - first.top}px`,
        });
        const border = annotation.borderStyle;
        const color = annotation.borderColor;
        const borderWidth = border?.width * viewport.scale * (viewport.userUnit ?? 1);
        const borderValue = !annotation.hasAppearance && Number.isFinite(borderWidth) && borderWidth > 0 && color?.length === 3 &&
          Array.from(color).every(value => Number.isInteger(value) && value >= 0 && value <= 255)
          ? `${borderWidth}px ${border.style === 2 ? 'dashed' : 'solid'} rgb(${Array.from(color).join(', ')})` : null;
        const underlineEdge = { 0: 'Bottom', 90: 'Left', 180: 'Top', 270: 'Right' }[viewport.rotation ?? 0];
        for (const { left, top, right, bottom } of regions) {
          const focusRegion = doc.createElement('span');
          focusRegion.setAttribute('aria-hidden', 'true');
          Object.assign(focusRegion.style, {
            left: `${left - first.left}px`, top: `${top - first.top}px`,
            width: `${right - left}px`, height: `${bottom - top}px`,
          });
          if (borderValue) {
            if (border.style === 5) focusRegion.style[`border${underlineEdge}`] = borderValue;
            else focusRegion.style.border = borderValue;
          }
          control.append(focusRegion);
        }
        const link = { view, control, destination, url, regions };
        links.push(link);
        control.addEventListener('click', event => {
          if (event.detail === 0 && !(event.button > 0) && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
            return activateLink(link);
          }
        });
        layer.append(control);
      }
      if (!links.length) {
        onLinksChanged(0, limited);
        return;
      }
      view.links = links;
      view.linkLayer = layer;
      host.append(layer);
      onLinksChanged(links.length, limited);
    } catch {
      // Failed annotation extraction must leave the canvas, text and reload status alone.
    }
  }

  function publish() {
    retire();
    if (mode !== 'read' || !page) return;
    const view = { page, container: null, textLayer: null };
    current = view;
    // Start extraction after the committed canvas/view state has been published.
    queueMicrotask(() => {
      if (current !== view) return;
      void renderText(view);
      void renderLinks(view);
    });
  }

  return {
    hasLinkAt(point) { return Boolean(hitLink(point)); },
    beginLinkGesture(event, point) {
      cancelLinkGesture();
      if (event.isPrimary === false || !primaryClick(event) || pageHasSelection()) return;
      const link = hitLink(point);
      if (link) press = { link, point, id: event.pointerId, timeStamp: event.timeStamp };
    },
    moveLinkGesture(event, point) {
      if (press && press.id === event.pointerId &&
          Math.hypot(point[0] - press.point[0], point[1] - press.point[1]) > CLICK_SLOP) cancelLinkGesture();
    },
    endLinkGesture(event, point, acceptTap) {
      const start = press;
      cancelLinkGesture();
      if (!start || start.id !== event.pointerId || !primaryClick(event) ||
          event.timeStamp - start.timeStamp >= LONG_PRESS_MS ||
          Math.hypot(point[0] - start.point[0], point[1] - start.point[1]) > CLICK_SLOP ||
          pageHasSelection() || hitLink(point) !== start.link) return;
      if (acceptTap) {
        acceptTap();
        return activateLink(start.link, true);
      }
      release = { link: start.link, id: start.id, timeStamp: event.timeStamp };
    },
    clickLink(event, point) {
      const completed = release;
      cancelLinkGesture();
      if (!completed || event.detail === 0 || !primaryClick(event) ||
          event.timeStamp - completed.timeStamp >= LONG_PRESS_MS ||
          (event.pointerId !== undefined && event.pointerId !== completed.id) ||
          pageHasSelection() || hitLink(point) !== completed.link) return;
      return activateLink(completed.link);
    },
    // Touch can emit pointerleave between pointerup and its compatibility click.
    leaveLinkGesture() { press = null; },
    cancelLinkGesture,
    setPage(committed) { page = committed; publish(); },
    setMode(nextMode) {
      if (mode === nextMode) return;
      mode = nextMode;
      publish();
    },
    dispose() {
      doc.removeEventListener('selectionchange', selectionChanged);
      doc.removeEventListener('copy', constrainSelection);
      page = null;
      retire();
    },
  };
}
