import { describe, expect, it } from 'bun:test';
import { buildText, changeGroups, sameText } from '../web/js/tickets/template-changes.js';

const link = 'https://spacecasino.com/games/big-bass-splash';
const segments = [
  { text: 'Hi ' }, { original: 'Ana', placeholder: '{name}', detail: 'name' },
  { text: ', play at ' }, { original: link, placeholder: '{link}', detail: 'link' },
  { text: ' or ' }, { original: link, placeholder: '{link}', detail: 'link' },
  { text: '. Bye ' }, { original: 'Ana', placeholder: '{name}', detail: 'name' }, { text: '\n' },
];

describe('template changes', () => {
  it('lists each distinct detail once, with how often it appears', () => {
    expect(changeGroups(segments).map(g => [g.original, g.placeholder, g.count])).toEqual([['Ana', '{name}', 2], [link, '{link}', 2]]);
    expect(changeGroups([{ text: 'nothing' }])).toEqual([]);
    expect(changeGroups(undefined)).toEqual([]);
  });
  it('builds the text with every detail replaced', () => {
    expect(buildText(segments)).toBe('Hi {name}, play at {link} or {link}. Bye {name}\n');
  });
  it('keeps the original of a rejected change, everywhere it appears', () => {
    const [name, game] = changeGroups(segments);
    expect(buildText(segments, new Set([game.key]))).toBe(`Hi {name}, play at ${link} or ${link}. Bye {name}\n`);
    expect(buildText(segments, new Set([game.key, name.key]))).toBe(`Hi Ana, play at ${link} or ${link}. Bye Ana\n`);
  });
  it('the same words under two placeholders are separate changes', () => {
    const both = [{ original: 'Max', placeholder: '{name}', detail: 'name' }, { text: ' ' }, { original: 'Max', placeholder: '{agent}', detail: 'agent' }];
    const groups = changeGroups(both);
    expect(groups.length).toBe(2);
    expect(buildText(both, new Set([groups[1].key]))).toBe('{name} Max');
  });
  it('ignores line-ending and trailing-space differences when checking for edits', () => {
    expect(sameText('a\r\nb\n\n', 'a\nb')).toBe(true);
    expect(sameText('a\nb', 'a\nB')).toBe(false);
  });
});
