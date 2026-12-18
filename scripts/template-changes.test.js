import { describe, expect, it } from 'bun:test';
import { buildText, changeList, sameText } from '../web/js/tickets/template-changes.js';

const link = 'https://spacecasino.com/games/big-bass-splash';
const segments = [
  { text: 'Hi ' }, { original: 'Can', placeholder: '{name}', detail: 'name' },
  { text: ',\n' }, { original: 'Can', placeholder: '{name}', detail: 'name' },
  { text: ' you confirm the game? Play at ' }, { original: link, placeholder: '{link}', detail: 'link' },
  { text: ' today.\n' },
];

describe('template changes', () => {
  it('lists every swap in reading order, with the words around it', () => {
    const list = changeList(segments);
    expect(list.map(c => [c.index, c.original, c.placeholder])).toEqual([[1, 'Can', '{name}'], [3, 'Can', '{name}'], [5, link, '{link}']]);
    expect([list[0].before, list[0].after]).toEqual(['Hi ', ', Can you confirm the ga']);
    expect([list[1].before, list[1].after]).toEqual(['Hi Can, ', ' you confirm the game? P']);
    expect([list[2].before, list[2].after]).toEqual(['nfirm the game? Play at ', ' today.']);
    expect(changeList([{ text: 'nothing' }])).toEqual([]);
    expect(changeList(undefined)).toEqual([]);
  });
  it('builds the text with every detail replaced', () => {
    expect(buildText(segments)).toBe('Hi {name},\n{name} you confirm the game? Play at {link} today.\n');
  });
  it('keeps the original of one rejected swap and leaves the others', () => {
    expect(buildText(segments, new Set([3]))).toBe('Hi {name},\nCan you confirm the game? Play at {link} today.\n');
    expect(buildText(segments, new Set([3, 5]))).toBe(`Hi {name},\nCan you confirm the game? Play at ${link} today.\n`);
  });
  it('ignores line-ending and trailing-space differences when checking for edits', () => {
    expect(sameText('a\r\nb\n\n', 'a\nb')).toBe(true);
    expect(sameText('a\nb', 'a\nB')).toBe(false);
  });
});
