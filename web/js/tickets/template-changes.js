// "Save as template" swaps personal details for {placeholders}. These helpers
// list the swaps and rebuild the text when one is turned back. Pure; no DOM.

const key = segment => `${segment.placeholder}\u0000${segment.original}`;

/** One row per distinct detail, in the order they first appear. */
export function changeGroups(segments) {
  const groups = new Map();
  for (const segment of segments || []) {
    if (typeof segment.original !== 'string') continue;
    const group = groups.get(key(segment));
    if (group) group.count += 1;
    else groups.set(key(segment), { key: key(segment), original: segment.original, placeholder: segment.placeholder, detail: segment.detail, count: 1 });
  }
  return [...groups.values()];
}

/** The template text; a detail whose key is in `kept` stays as it was written. */
export function buildText(segments, kept = new Set()) {
  return (segments || []).map(segment => typeof segment.original !== 'string' ? segment.text
    : kept.has(key(segment)) ? segment.original : segment.placeholder).join('');
}

// The editor may change line endings and drop blank lines at the end; that is
// not an edit by the agent.
export function sameText(a, b) {
  const tidy = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  return tidy(a) === tidy(b);
}
