import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';

test('the API configuration and provider client load without an Anthropic key', () => {
  for (const key of [undefined, '']) {
    const childEnv = { ...process.env };
    if (key === undefined) delete childEnv.ANTHROPIC_API_KEY;
    else childEnv.ANTHROPIC_API_KEY = key;
    const result = execFileSync('node', ['--import', 'tsx', '--input-type=module', '-e',
      "const { env } = await import('./src/lib/env.ts'); await import('./src/lib/anthropic.ts'); console.log(JSON.stringify({ configured: !!env.ANTHROPIC_API_KEY }));"],
    { env: childEnv, encoding: 'utf8', timeout: 15000 });
    expect(JSON.parse(result.trim())).toEqual({ configured: false });
  }
}, 35000);
