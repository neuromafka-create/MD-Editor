/**
 * Pair inline markers left to right inside one paragraph.
 * A closer of the previous span must not be treated as the opener of the next one:
 * otherwise formatting the next fragment deletes the previous span and the caret jumps.
 */

function paragraphBounds(value, selStart, selEnd) {
  let from = 0;
  const blankBefore = value.lastIndexOf('\n\n', selStart);
  if (blankBefore !== -1) from = blankBefore + 2;

  let to = value.length;
  const blankAfter = value.indexOf('\n\n', selEnd);
  if (blankAfter !== -1) to = blankAfter;

  return { from, to };
}

function collectMarkerPositions(value, marker, from, to) {
  const m = marker.length;
  const ch = marker[0];
  const positions = [];
  let i = from;

  while (i <= to - m) {
    if (value[i] !== ch) {
      i += 1;
      continue;
    }

    let runEnd = i + 1;
    while (runEnd < value.length && value[runEnd] === ch) runEnd += 1;
    const runLen = runEnd - i;

    // A single "*" must not match inside "**". An even run of "**" / "==" / "~~"
    // (for example "****" between two adjacent spans) is several markers in a row.
    if (m === 1) {
      if (runLen === 1) positions.push(i);
    } else if (runLen % m === 0) {
      for (let p = i; p + m <= runEnd && p < to; p += m) {
        if (p >= from) positions.push(p);
      }
    }

    i = runEnd;
  }

  return positions;
}

function findEnclosingPair(value, start, end, marker, { singleLine = false } = {}) {
  if (!marker || !value) return null;

  const selStart = Math.min(start, end);
  const selEnd = Math.max(start, end);
  const { from, to } = paragraphBounds(value, selStart, selEnd);
  const positions = collectMarkerPositions(value, marker, from, to);
  const m = marker.length;

  for (let p = 0; p + 1 < positions.length; p += 2) {
    const openIdx = positions[p];
    const closeIdx = positions[p + 1];
    const contentStart = openIdx + m;
    const contentEnd = closeIdx;
    if (selStart < contentStart || selEnd > contentEnd) continue;
    if (singleLine && value.slice(contentStart, contentEnd).includes('\n')) continue;
    return { openIdx, closeIdx };
  }

  return null;
}

export function isWrappedByMarker(value, start, end, marker, options) {
  return findEnclosingPair(value || '', start, end, marker, options) !== null;
}

/**
 * Toggle an inline marker around the selection.
 * Inside a matched pair the markers are removed and the selection stays on the same text.
 * Otherwise the selection is wrapped.
 */
export function toggleInlineMarker(value, start, end, marker, placeholder = 'текст', options) {
  const text = value || '';
  const selStart = Math.min(start ?? 0, end ?? 0);
  const selEnd = Math.max(start ?? 0, end ?? 0);
  const m = marker.length;
  const pair = findEnclosingPair(text, selStart, selEnd, marker, options);

  if (pair) {
    const next = text.slice(0, pair.openIdx)
      + text.slice(pair.openIdx + m, pair.closeIdx)
      + text.slice(pair.closeIdx + m);
    const shift = pair.openIdx < selStart ? m : 0;
    return {
      value: next,
      selectionStart: Math.max(0, selStart - shift),
      selectionEnd: Math.max(0, selEnd - shift),
      toggledOff: true
    };
  }

  const selected = text.slice(selStart, selEnd);
  const inserted = selected || placeholder;
  const next = text.slice(0, selStart) + marker + inserted + marker + text.slice(selEnd);
  return {
    value: next,
    selectionStart: selStart + m,
    selectionEnd: selStart + m + inserted.length,
    toggledOff: false
  };
}
