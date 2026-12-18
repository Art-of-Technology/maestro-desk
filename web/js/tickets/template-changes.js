// "Save as template" swaps personal details for {placeholders}. These helpers
// list the swaps and rebuild the text when one is turned back. Pure; no DOM.

const CONTEXT = 24;
const isChange = segment => typeof segment?.original === 'string';
const oneLine = value => value.replace(/\s+/g, ' ');

/**
 * One row per swap, in reading order, with a few words either side so two
 * swaps of the same word can be told apart ("Hi Can," and "Can you confirm").
 * `index` is the swap's place in `segments` and is what `kept` holds.
 */
export function changeList(segments) {
  const list = segments || [];
  const around = (from, step) => {
    let text = '';
    for (let i = from; i >= 0 && i < list.length && text.length < CONTEXT; i += step) {
      const piece = isChange(list[i]) ? list[i].original : list[i].text || '';
      text = step < 0 ? piece + text : text + piece;
    }
    text = oneLine(text);
    return step < 0 ? text.slice(-CONTEXT).trimStart() : text.slice(0, CONTEXT).trimEnd();
  };
  return list.flatMap((segment, index) => isChange(segment)
    ? [{ index, original: segment.original, placeholder: segment.placeholder, detail: segment.detail, before: around(index - 1, -1), after: around(index + 1, 1) }]
    : []);
}

/** The template text; a swap whose index is in `kept` stays as it was written. */
export function buildText(segments, kept = new Set()) {
  return (segments || []).map((segment, index) => !isChange(segment) ? segment.text
    : kept.has(index) ? segment.original : segment.placeholder).join('');
}

// The editor may change line endings and drop blank lines at the end; that is
// not an edit by the agent.
export function sameText(a, b) {
  const tidy = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  return tidy(a) === tidy(b);
}
