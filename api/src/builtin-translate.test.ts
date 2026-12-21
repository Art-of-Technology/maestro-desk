import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { env } from './lib/env.js';
import { builtinTranslate } from './lib/builtin-translate.js';

// A stand-in for the translation service: English, Spanish and Finnish loaded.
describe('built-in translation client', () => {
  let server: ReturnType<typeof Bun.serve>;
  let calls: { path: string; body: any; auth: string | null }[] = [];
  let translate: (body: any) => Response | Promise<Response>;
  let languagesStatus = 200;
  const original = { url: env.TRANSLATE_URL, key: env.TRANSLATE_API_KEY };
  const echo = (body: any) => Response.json({ translatedText: body.q.map((t: string) => `[${body.source}>${body.target}] ${t}`), flagged: body.q.map(() => false) });

  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === 'POST' ? await request.json() : null;
      calls.push({ path, body, auth: request.headers.get('authorization') });
      if (path === '/languages') return languagesStatus !== 200 ? new Response('down', { status: languagesStatus }) : Response.json([
        { code: 'en', targets: ['es', 'fi'] }, { code: 'es', targets: ['en', 'fi'] }, { code: 'fi', targets: ['en', 'es'] }]);
      return translate(body);
    } });
  });
  beforeEach(() => {
    calls = []; translate = echo; languagesStatus = 200;
    env.TRANSLATE_URL = `http://127.0.0.1:${server.port}`; env.TRANSLATE_API_KEY = '';
    builtinTranslate.reset();
  });
  afterAll(() => { server.stop(true); env.TRANSLATE_URL = original.url; env.TRANSLATE_API_KEY = original.key; builtinTranslate.reset(); });

  const spanish = 'Hola, hice un retiro hace cinco días y todavía no me llega el dinero a mi cuenta.';
  const english = 'Your withdrawal was approved today and should reach your bank account soon.';

  it('translates a batch in order with the stated source, and lists its languages', async () => {
    const result = await builtinTranslate.translate([english, 'Kind regards'], 'Finnish', 'English');
    expect(result).toEqual({ texts: [`[en>fi] ${english}`, '[en>fi] Kind regards'], flagged: false });
    expect(calls.filter(c => c.path === '/translate')).toHaveLength(1);
    expect(await builtinTranslate.languages()).toEqual(['English', 'Spanish', 'Finnish']);
    // The language list is cached.
    await builtinTranslate.translate([english], 'Spanish', 'English');
    expect(calls.filter(c => c.path === '/languages')).toHaveLength(1);
  });

  it('reads the source language from the text when it is not stated', async () => {
    expect((await builtinTranslate.translate([spanish], 'English'))!.texts[0]).toStartWith('[es>en] ');
    // Too short to judge on its own: takes the language of the whole batch.
    expect((await builtinTranslate.translate([spanish, 'Gracias'], 'English'))!.texts[1]).toBe('[es>en] Gracias');
    // Nothing judgeable at all: not for the built-in service.
    expect(await builtinTranslate.translate(['TK-12345'], 'English')).toBeNull();
  });

  it('handles a batch that mixes languages, and leaves text already in the target alone', async () => {
    const finnish = 'Olemme käsitelleet pyyntösi ja rahat ovat tililläsi muutaman päivän kuluessa.';
    const result = await builtinTranslate.translate([finnish, english, spanish], 'Spanish');
    expect(result!.texts).toEqual([`[fi>es] ${finnish}`, `[en>es] ${english}`, spanish]);
    const same = await builtinTranslate.translate([spanish], 'Spanish', 'Spanish');
    expect(same).toEqual({ texts: [spanish], flagged: false });
    expect(calls.filter(c => c.path === '/translate')).toHaveLength(2);
  });

  it('uses surrounding passages for a misleading greeting in a formatted reply', async () => {
    const greeting = 'Hello Marco Romano,';
    const result = await builtinTranslate.translate([greeting, english], 'Spanish', undefined, [], true);
    expect(result!.texts).toEqual([`[en>es] ${greeting}`, `[en>es] ${english}`]);
    // Independent email subjects and footers still detect their own language.
    expect(await builtinTranslate.translate([greeting, english], 'Spanish')).toBeNull();
    for (const length of [39, 40, 41]) {
      const boundary = await builtinTranslate.translate([greeting.padEnd(length, '!'), english], 'Spanish', undefined, [], true);
      expect(boundary !== null).toBe(length < 40);
    }
    // A caller's explicit source still wins over inferred fragment context.
    expect(await builtinTranslate.translate([greeting, english], 'Spanish', 'Italian', [], true)).toBeNull();
  });

  it('keeps substantive foreign passages and does not guess ambiguous fragment context', async () => {
    const finnish = 'Olemme käsitelleet pyyntösi ja rahat ovat tililläsi muutaman päivän kuluessa.';
    const result = await builtinTranslate.translate([english, finnish, spanish], 'Spanish', undefined, [], true);
    expect(result!.texts).toEqual([`[en>es] ${english}`, `[fi>es] ${finnish}`, spanish]);
    expect(await builtinTranslate.translate([english, finnish, 'OK'], 'Spanish', undefined, [], true)).toBeNull();
    expect(await builtinTranslate.translate(['Hello Marco Romano,'], 'Spanish', undefined, [], true)).toBeNull();
    expect(await builtinTranslate.translate([english, '?'.repeat(45), 'Hello Marco Romano,'], 'Spanish', undefined, [], true)).toBeNull();
  });

  it('does not guess the language of a short text in a mixed batch, and passes on phrases to keep', async () => {
    // Short texts take the language of the rest only when the rest agree.
    const agreed = await builtinTranslate.translate([english, 'OK'], 'Spanish', undefined, [' Space Casino ', 'x', 'Space Casino']);
    expect(agreed!.texts).toEqual([`[en>es] ${english}`, '[en>es] OK']);
    expect(calls.find(c => c.path === '/translate')!.body.keep).toEqual(['Space Casino']);
    const finnish = 'Olemme käsitelleet pyyntösi ja rahat ovat tililläsi muutaman päivän kuluessa.';
    expect(await builtinTranslate.translate([english, finnish, 'OK'], 'Spanish')).toBeNull();
  });

  it('shares one language lookup between simultaneous callers and gives up on it quickly', async () => {
    const all = await Promise.all([builtinTranslate.languages(), builtinTranslate.languages(), builtinTranslate.translate([english], 'Spanish')]);
    expect(all[0]).toEqual(['English', 'Spanish', 'Finnish']);
    expect(calls.filter(c => c.path === '/languages')).toHaveLength(1);
    // A service that accepts the connection but never answers is treated as down.
    builtinTranslate.reset();
    const stalled = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
    try {
      env.TRANSLATE_URL = `http://127.0.0.1:${stalled.port}`;
      const begun = Date.now();
      expect(await builtinTranslate.translate([english], 'Spanish')).toBeNull();
      expect(Date.now() - begun).toBeLessThan(4000);
    } finally { stalled.stop(true); }
  });

  it('passes on a safety flag from the service', async () => {
    translate = body => Response.json({ translatedText: body.q.map(() => 'x'), flagged: [true] });
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toEqual({ texts: ['x'], flagged: true });
  });

  it('does not use an answer whose safety flags are missing or malformed', async () => {
    for (const flagged of [undefined, [], [null], [false, false], 'no']) {
      translate = () => Response.json({ translatedText: ['Hola'], flagged });
      expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    }
  });

  it('returns null, never an error, for anything it cannot do', async () => {
    // A language the service has not loaded, and one it never can (Cantonese).
    expect(await builtinTranslate.translate([english], 'German', 'English')).toBeNull();
    expect(await builtinTranslate.translate([english], 'Cantonese', 'English')).toBeNull();
    expect(await builtinTranslate.translate([english], 'Klingon', 'English')).toBeNull();
    expect(calls.filter(c => c.path === '/translate')).toHaveLength(0);
    // Too much text, or nothing.
    expect(await builtinTranslate.translate([], 'Spanish', 'English')).toBeNull();
    expect(await builtinTranslate.translate(['a'.repeat(40001)], 'Spanish', 'English')).toBeNull();
    // An answer with the wrong number of texts, an empty text, or an error.
    translate = () => Response.json({ translatedText: ['only one'] });
    expect(await builtinTranslate.translate([english, english], 'Spanish', 'English')).toBeNull();
    translate = () => Response.json({ translatedText: ['  '] });
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    translate = () => new Response('boom', { status: 500 });
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    translate = () => new Response('not json');
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
  });

  it('is off without a configured service, and survives the service being down', async () => {
    env.TRANSLATE_URL = ''; builtinTranslate.reset();
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    expect(await builtinTranslate.languages()).toEqual([]);
    expect(calls).toHaveLength(0);
    env.TRANSLATE_URL = `http://127.0.0.1:${server.port}`; languagesStatus = 503; builtinTranslate.reset();
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    // The failure is remembered briefly rather than retried on every request.
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
    expect(calls.filter(c => c.path === '/languages')).toHaveLength(1);
    env.TRANSLATE_URL = 'http://127.0.0.1:9'; builtinTranslate.reset();
    expect(await builtinTranslate.translate([english], 'Spanish', 'English')).toBeNull();
  });

  it('sends the shared key when one is set', async () => {
    env.TRANSLATE_API_KEY = 'secret-key';
    await builtinTranslate.translate([english], 'Spanish', 'English');
    expect(calls.every(c => c.auth === 'Bearer secret-key')).toBe(true);
  });
});
