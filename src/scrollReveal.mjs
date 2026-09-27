/**
 * Scroll offset that brings [focusTop, focusBottom) into the viewport.
 * Leaves the offset unchanged when the fragment is already inside the padded view.
 * A fragment taller than the viewport is pinned by its start.
 */
export function computeScrollToReveal({
  scrollTop = 0,
  viewSize = 0,
  focusTop = 0,
  focusBottom = focusTop,
  margin = 0,
  anchorTop = null
} = {}) {
  if (!(viewSize > 0)) return Math.max(0, scrollTop);

  const top = Math.min(focusTop, focusBottom);
  const bottom = Math.max(focusTop, focusBottom);
  const span = Math.max(0, bottom - top);
  const edgePad = Math.max(0, Math.min(margin, Math.max(0, (viewSize - 1) / 2)));
  const fitPad = span < viewSize ? Math.min(edgePad, (viewSize - span) / 2) : 0;
  const visibleTop = scrollTop + fitPad;
  const visibleBottom = scrollTop + viewSize - fitPad;

  if (top >= visibleTop && bottom <= visibleBottom) return scrollTop;

  if (span <= viewSize - fitPad * 2) {
    if (top < visibleTop) return Math.max(0, top - fitPad);
    return Math.max(0, bottom - viewSize + fitPad);
  }

  const anchor = anchorTop == null ? top : anchorTop;
  return Math.max(0, anchor - edgePad);
}

/** 1-based index of the match that starts at `index`, or 0 if `index` is not a match start. */
export function matchOrdinal(text, query, index) {
  if (!query || index < 0) return 0;
  const step = Math.max(query.length, 1);
  let count = 0;
  let from = 0;
  const source = text || '';
  while (from <= source.length) {
    const found = source.indexOf(query, from);
    if (found === -1 || found > index) break;
    count += 1;
    if (found === index) return count;
    from = found + step;
  }
  return 0;
}

/** Index of the 1-based occurrence, or -1. */
export function nthIndexOf(text, query, ordinal) {
  if (!query || ordinal < 1) return -1;
  const step = Math.max(query.length, 1);
  const source = text || '';
  let count = 0;
  let from = 0;
  while (from <= source.length) {
    const found = source.indexOf(query, from);
    if (found === -1) return -1;
    count += 1;
    if (count === ordinal) return found;
    from = found + step;
  }
  return -1;
}
