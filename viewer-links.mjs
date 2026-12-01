/** Validate the normalized URL from a visible PDF.js link annotation. */
export function externalWebUrl({ url, dest, action, resetForm, setOCGState, attachment }) {
  if (dest != null || action != null || resetForm != null || setOCGState != null || attachment != null ||
      typeof url !== 'string' || !/^https?:\/\/[^/\\]/i.test(url)) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/** Resolve a named or explicit destination using the caller's validation. */
export async function resolveDestination(pdf, destination, isValidExplicitDest, current = () => true) {
  if (!current()) return null;
  const explicit = typeof destination === 'string' ? await pdf.getDestination(destination) : destination;
  if (!current() || !isValidExplicitDest(explicit)) return null;
  const [target] = explicit;
  const index = Number.isInteger(target) ? target : await pdf.getPageIndex(target);
  return current() && Number.isInteger(index) && index >= 0 && index < pdf.numPages ?
    { page: index + 1, explicit } : null;
}

/** Resolve the page and position without using the PDF's requested zoom. */
export function resolvePdfDestination(pdf, destination, isValidExplicitDest, current) {
  return resolveDestination(pdf, destination, explicit => {
    if (!isValidExplicitDest(explicit)) return false;
    const [, type, ...operands] = explicit;
    if (operands.some(value => value !== null && !Number.isFinite(value))) return false;
    return type.name !== 'FitR' || (operands[0] < operands[2] && operands[1] < operands[3]);
  }, current);
}

function viewportRectangle(viewport, x1, y1, x2, y2) {
  const [a, b] = viewport.convertToViewportPoint(x1, y1);
  const [c, d] = viewport.convertToViewportPoint(x2, y2);
  return { left: Math.min(a, c), top: Math.min(b, d), right: Math.max(a, c), bottom: Math.max(b, d) };
}

/** Return a CSS-pixel point or rectangle in the target page's rendered viewport. */
export function destinationViewportTarget([, type, ...operands], viewport, origin) {
  const [first, second, third, fourth] = operands;
  if (type.name === 'Fit' || type.name === 'FitB') return { left: 0, top: 0 };
  if (type.name === 'FitR') return viewportRectangle(viewport, first, second, third, fourth);
  let [x, y] = viewport.convertToPdfPoint(...origin);
  if (type.name === 'XYZ' || type.name === 'FitV' || type.name === 'FitBV') x = first ?? x;
  if (type.name === 'XYZ') y = second ?? y;
  if (type.name === 'FitH' || type.name === 'FitBH') y = first ?? y;
  const [left, top] = viewport.convertToViewportPoint(x, y);
  return { left, top };
}

/** Return one clipped CSS rectangle for each line of an annotation. */
export function annotationRegions({ quadPoints, rect }, viewport) {
  function clip(x1, y1, x2, y2) {
    const region = viewportRectangle(viewport, x1, y1, x2, y2);
    return {
      left: Math.max(0, region.left), top: Math.max(0, region.top),
      right: Math.min(viewport.width, region.right), bottom: Math.min(viewport.height, region.bottom),
    };
  }
  const hasArea = ({ left, top, right, bottom }) => left < right && top < bottom;
  const regions = [];
  let hasQuads = false;
  for (let i = 0; i + 8 <= quadPoints?.length; i += 8) {
    const points = Array.from(quadPoints.slice(i, i + 8));
    if (!points.every(Number.isFinite)) continue;
    const [x1, y1, x2, y2, x3, y3, x4, y4] = points;
    const left = Math.min(x1, x2, x3, x4), right = Math.max(x1, x2, x3, x4);
    const bottom = Math.min(y1, y2, y3, y4), top = Math.max(y1, y2, y3, y4);
    if (!(left < right && bottom < top)) continue;
    hasQuads = true;
    const region = clip(left, bottom, right, top);
    if (hasArea(region)) regions.push(region);
  }
  if (!hasQuads && rect?.length === 4 && Array.from(rect).every(Number.isFinite)) {
    const region = clip(...rect);
    if (hasArea(region)) regions.push(region);
  }
  return regions;
}
