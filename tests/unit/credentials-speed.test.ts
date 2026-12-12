import { describe, expect, it } from 'vitest';
import { maskCredentialText } from '../../src/lib/read/credentials';

/** Milliseconds one call takes. */
const timed = (text: string): number => {
  const t = performance.now();
  maskCredentialText(text);
  return performance.now() - t;
};

// A page can put any text in a WebSocket frame, a script or an attribute, and it is masked on the
// side panel's main thread: masking has to stay linear in the length of the text.
describe('maskCredentialText stays fast on hostile text (B1)', () => {
  const N = 200_000;
  const cases: Record<string, string> = {
    'one long word': 'a'.repeat(N),
    'dotted words': 'a.'.repeat(N / 2),
    'dashed words': 'a-'.repeat(N / 2),
    'quotes without a value': '"a"'.repeat(N / 3),
    'names without a value': 'a ='.repeat(N / 3),
    'an unclosed quote': `token="${'b'.repeat(N)}`,
    'unclosed quotes, many': 'k="'.repeat(N / 3),
    'dollar words': '$'.repeat(N),
  };
  for (const [name, text] of Object.entries(cases)) {
    it(`${name}: ${text.length} chars in well under a second`, () => {
      expect(timed(text)).toBeLessThan(400);
    });
  }

  it('still masks what it masked before', () => {
    expect(maskCredentialText('token=abc123&q=1')).toBe('token=••••&q=1'.replace('••••', maskCredentialText('token=x').slice(6)));
    const mask = maskCredentialText('token=x').slice(6);
    expect(maskCredentialText('{"apiKey":"s3cr3t","n":1}')).toBe(`{"apiKey":"${mask}","n":1}`);
    expect(maskCredentialText("window.csrfToken = 'abc'")).toBe(`window.csrfToken = '${mask}'`);
    expect(maskCredentialText('--api-key=xyz --name=bob')).toBe(`--api-key=${mask} --name=bob`);
    expect(maskCredentialText('x.session_id: 99; lang=ko')).toBe(`x.session_id: ${mask}; lang=ko`);
    expect(maskCredentialText('name=bob')).toBe('name=bob');
  });
});

import { FrameStore } from '../../src/lib/recon/frames';

describe('recording a huge WebSocket frame does not hold the side panel (B1)', () => {
  for (const [name, payload] of Object.entries({ 'one long word': 'a'.repeat(60_000), 'a megabyte of dots': 'a.'.repeat(500_000), 'json-looking': `{"k":"${'x'.repeat(300_000)}` })) {
    it(`${name}: ${payload.length} chars`, () => {
      const store = new FrameStore();
      store.open(1, 'r1', 'wss://a.test/ws', 'websocket' as never);
      const t = performance.now();
      for (let i = 0; i < 5; i++) store.frame('r1', 'received' as never, 1, payload);
      expect(performance.now() - t).toBeLessThan(500);
    });
  }
});
