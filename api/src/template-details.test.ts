import { describe, expect, it } from 'bun:test';
import { detectDetails, replacedText, type Segment, type TemplateRuleSettings } from './lib/template-details.js';

const context = { ticket: 'TK-123', customer: { first_name: 'Ann', last_name: 'Lee', email: 'ann@example.com', mobile: '+358 40 123 4567', username: 'annie77' },
  brand: 'Space Casino', agents: ['Jodi Smith', 'Max Power'] };
const settings = (s: Partial<TemplateRuleSettings> = {}): TemplateRuleSettings => ({ disabled: [], keep: [], replace: [], ...s });
const run = (text: string, s: Partial<TemplateRuleSettings> = {}, c = context) => replacedText(detectDetails(text, c, settings(s)));
const changes = (segments: Segment[]) => segments.flatMap(s => 'text' in s ? [] : [[s.original, s.placeholder]]);

describe('details known from the ticket', () => {
  it('replaces the customer, ticket, brand and agent', () => {
    expect(run('Hi Ann Lee, about TK-123 at Space Casino.\n\nKind regards,\nJodi')).toBe('Hi {name}, about {ticket} at {brand}.\n\nKind regards,\n{agent}');
    expect(run('Dear Ann, your user annie77 is active. Max Power will call +358 40 123 4567.')).toBe('Dear {name}, your user {username} is active. {agent} will call {phone}.');
  });
  it('matches whole words only, in any case', () => {
    expect(run('Annex for ANN and the Leeds office')).toBe('Annex for {name} and the Leeds office');
  });
  it('an agent first name is replaced only as a sign-off line', () => {
    expect(run('Max bet is 5 spins.\nMax,')).toBe('Max bet is 5 spins.\n{agent},');
  });
  it('the whole email wins over the name inside it', () => {
    expect(run('Write to ann@example.com today')).toBe('Write to {email} today');
  });
  it('works with nothing known', () => {
    expect(replacedText(detectDetails('Hello there'))).toBe('Hello there');
  });
});

describe('details recognised by shape', () => {
  it('emails and links, without the sentence punctuation', () => {
    expect(run('Mail help@site.test or see https://site.test/a?b=1. Also www.site.test/x, ok?')).toBe('Mail {email} or see {link}. Also {link}, ok?');
  });
  it('money amounts', () => {
    for (const amount of ['€50', '50 €', '50 EUR', '$1,200.00', 'MXN 500', '1.200,50 €', '20 euros', '500 pesos', '£5'])
      expect(run(`We paid ${amount} today`)).toBe('We paid {amount} today');
    expect(run('Try 3 times, 50 free spins, 2 days')).toBe('Try 3 times, 50 free spins, 2 days');
  });
  it('dates in English, Spanish and Finnish', () => {
    for (const date of ['12/03/2026', '2026-12-18', '18.12.2026', '5 March 2026', 'March 5th, 2026', '5 de marzo de 2026', '5. tammikuuta 2026', 'Dec 18'])
      expect(run(`Done on ${date} as agreed`)).toBe('Done on {date} as agreed');
    expect(run('You may 2 times retry')).toBe('You may 2 times retry');
  });
  it('phone numbers and references', () => {
    expect(run('Call +52 55 1234 5678 about PAY-88213X or 1234567890')).toBe('Call {phone} about {reference} or {reference}');
    expect(run('BONUS and WELCOME2 stay, as does 12345')).toBe('BONUS and WELCOME2 stay, as does 12345');
  });
  it('leaves placeholders already in the text alone', () => {
    expect(run('Hi {name}, ref {transaction_reference} for Ann')).toBe('Hi {name}, ref {transaction_reference} for {name}');
  });
});

describe('brand settings', () => {
  it('a switched-off detail is not replaced', () => {
    expect(run('Ann paid €50 at https://site.test', { disabled: ['link', 'name'] })).toBe('Ann paid {amount} at https://site.test');
  });
  it('keeps a phrase, and anything that contains it', () => {
    const text = 'Ann, play Big Bass Splash at https://spacecasino.com/games/big-bass-splash or see https://other.test/ann';
    expect(run(text, { keep: ['spacecasino.com/games'], replace: [{ phrase: 'Big Bass Splash', placeholder: 'game' }] }))
      .toBe('{name}, play {game} at https://spacecasino.com/games/big-bass-splash or see {link}');
    expect(run(text, { keep: ['Big Bass Splash', 'spacecasino.com/games'], replace: [{ phrase: 'Big Bass', placeholder: 'game' }] }))
      .toBe('{name}, play Big Bass Splash at https://spacecasino.com/games/big-bass-splash or see {link}');
  });
  it('nothing inside a kept link is replaced', () => {
    expect(run('See https://spacecasino.com/games/ann/50', { keep: ['spacecasino.com'] })).toBe('See https://spacecasino.com/games/ann/50');
  });
  it('the brand\'s own phrases, whole words in any case', () => {
    expect(run('Try big  bass splash, not Big Bass Splashy', { replace: [{ phrase: 'Big Bass Splash', placeholder: 'game' }] })).toBe('Try {game}, not Big Bass Splashy');
  });
  it('treats what an admin typed as plain text, never as a pattern', () => {
    expect(run('a.c and abc (x)', { replace: [{ phrase: 'a.c', placeholder: 'code' }, { phrase: '(x)', placeholder: 'mark' }], keep: ['.*+'] })).toBe('{code} and abc {mark}');
  });
});

describe('segments', () => {
  it('lists each replacement with its original, in order', () => {
    const segments = detectDetails('Hi Ann, €50 for Ann', context, settings());
    expect(changes(segments)).toEqual([['Ann', '{name}'], ['€50', '{amount}'], ['Ann', '{name}']]);
    expect(segments.map(s => 'text' in s ? s.text : s.original).join('')).toBe('Hi Ann, €50 for Ann');
  });
  it('stays fast on long hostile text', () => {
    const started = Date.now();
    detectDetails(('a'.repeat(500) + ' ' + '1'.repeat(40) + ' http://' + 'x'.repeat(300) + ' ').repeat(20) + 'A-'.repeat(5000), context, settings({ keep: ['aaa'] }));
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
