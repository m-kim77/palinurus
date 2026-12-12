import { describe, expect, it } from 'vitest';
import { FRAME_LIMITS, FrameStore, framesText, readFrameArgs, socketsText } from '../../src/lib/recon/frames';

const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

function store() {
  let now = 1_000;
  const s = new FrameStore(() => now);
  return { s, tick: (ms = 10) => (now += ms) };
}

describe('frame store', () => {
  it('records a connection with its handshake status, frames in both directions, and its close', () => {
    const { s, tick } = store();
    s.open(7, 'req-1', 'wss://chat.test/socket', 'websocket');
    s.handshake('req-1', 101);
    tick();
    s.frame('req-1', 'sent', 1, '{"type":"hello"}');
    tick();
    s.frame('req-1', 'received', 1, '{"type":"welcome"}');
    tick();
    s.close('req-1');
    const [c] = s.list(7);
    expect(c).toMatchObject({ id: 'ws1', url: 'wss://chat.test/socket', status: 101, sent: 1, received: 1, dropped: 0, kind: 'websocket' });
    expect(c.closedAt).toBe(1_030);
    expect(c.frames.map((f) => [f.direction, f.text])).toEqual([
      ['sent', '{"type":"hello"}'],
      ['received', '{"type":"welcome"}'],
    ]);
  });

  it('keeps text up to 4 KB and only the length and a prefix of larger and binary frames', () => {
    const { s } = store();
    s.open(1, 'r', 'ws://x.test/', 'websocket');
    s.frame('r', 'received', 1, 'a'.repeat(FRAME_LIMITS.textKeep));
    s.frame('r', 'received', 1, 'b'.repeat(FRAME_LIMITS.textKeep + 1));
    s.frame('r', 'received', 2, b64([0xde, 0xad, 0xbe, 0xef, 1, 2, 3]));
    const [kept, big, bin] = s.list(1)[0].frames;
    expect(kept.text).toHaveLength(FRAME_LIMITS.textKeep);
    expect(big.text).toBeUndefined();
    expect(big.length).toBe(FRAME_LIMITS.textKeep + 1);
    expect(big.prefix).toMatch(/^b+$/);
    expect(bin).toMatchObject({ binary: true, length: 7, prefix: 'deadbeef010203' });
  });

  it('keeps at most 2,000 frames per connection, dropping the oldest and counting them', () => {
    const { s } = store();
    s.open(1, 'r', 'ws://x.test/', 'websocket');
    for (let i = 0; i < FRAME_LIMITS.perConnection + 5; i++) s.frame('r', 'received', 1, `m${i}`);
    const [c] = s.list(1);
    expect(c.frames).toHaveLength(FRAME_LIMITS.perConnection);
    expect(c.dropped).toBe(5);
    expect(c.frames[0].text).toBe('m5');
    expect(c.received).toBe(FRAME_LIMITS.perConnection + 5);
  });

  it('keeps at most 20 connections per tab, dropping the oldest and counting them', () => {
    const { s } = store();
    for (let i = 0; i < FRAME_LIMITS.connectionsPerTab + 2; i++) s.open(1, `r${i}`, `ws://x.test/${i}`, 'websocket');
    s.open(2, 'other', 'ws://y.test/', 'websocket');
    expect(s.list(1)).toHaveLength(FRAME_LIMITS.connectionsPerTab);
    expect(s.list(1)[0].url).toBe('ws://x.test/2');
    expect(s.droppedConnections(1)).toBe(2);
    expect(s.list(2)).toHaveLength(1);
  });

  it('ignores frames of a connection it does not know, and records server-sent events by name', () => {
    const { s } = store();
    s.frame('nobody', 'received', 1, 'x');
    s.open(3, 'sse', 'https://x.test/events', 'sse');
    s.frame('sse', 'received', 1, '{"price":3}', 'tick');
    expect(s.list(3)[0].frames[0]).toMatchObject({ text: '{"price":3}', event: 'tick' });
  });

  it('records an error and returns copies a caller cannot change', () => {
    const { s } = store();
    s.open(1, 'r', 'ws://x.test/', 'websocket');
    s.error('r', 'boom');
    const first = s.list(1)[0];
    expect(first.error).toBe('boom');
    (first.frames as unknown[]).push('junk');
    expect(s.list(1)[0].frames).toHaveLength(0);
  });
});

describe('frame arguments', () => {
  it('default and clamp', () => {
    expect(readFrameArgs({ id: ' ws2 ' })).toEqual({ id: 'ws2', direction: 'all', filter: '', offset: 0, limit: 50, maxChars: 500 });
    expect(readFrameArgs({ direction: 'SENT', limit: 9999, max_chars: 1e9 })).toMatchObject({ direction: 'sent', limit: 200, maxChars: 4000 });
    expect(readFrameArgs({ direction: 'up' })).toMatchObject({ direction: 'all' });
  });
});

describe('frame text', () => {
  const opts = { rawSites: [] as string[] };
  const rawOpts = { rawSites: ['chat.test'] };

  function chat() {
    const { s, tick } = store();
    s.open(1, 'r', 'wss://chat.test/socket?token=abc123secret', 'websocket');
    s.handshake('r', 101);
    s.frame('r', 'sent', 1, '{"type":"auth","token":"tok-very-secret","user":"alice"}');
    tick();
    s.frame('r', 'received', 1, '{"type":"msg","text":"hi alice"}');
    s.frame('r', 'received', 2, b64([1, 2, 3]));
    return s;
  }

  it('lists connections with frame counts and last activity, the address masked', () => {
    const text = socketsText(chat().list(1), 0, opts);
    expect(text).toMatch(/\[ws1\] WebSocket wss:\/\/chat\.test\/socket\?token=(?:%28redacted%29|••••) · 101 · open/);
    expect(text).toMatch(/1 sent, 2 received/);
    expect(text).not.toContain('abc123secret');
    expect(text).toMatch(/Sending frames is not possible/);
  });

  it('says so when there are no connections', () => {
    expect(socketsText([], 0, opts)).toMatch(/No WebSocket or server-sent event connections/);
  });

  it('shows frames with direction and opcode, masking credential fields of JSON payloads', () => {
    const c = chat().list(1)[0];
    const text = framesText(c, readFrameArgs({ id: 'ws1' }), opts);
    expect(text).toMatch(/#1 → sent .*text/);
    expect(text).toContain('"user":"alice"');
    expect(text).not.toContain('tok-very-secret');
    expect(text).toMatch(/#3 ← received .*binary, 3 bytes$/m);
    expect(framesText(c, readFrameArgs({ id: 'ws1' }), rawOpts)).toMatch(/binary, 3 bytes: 010203/);
  });

  it('filters by direction and by text, searching the masked text only', () => {
    const c = chat().list(1)[0];
    expect(framesText(c, readFrameArgs({ direction: 'received' }), opts)).not.toContain('"type":"auth"');
    expect(framesText(c, readFrameArgs({ filter: 'hi alice' }), opts)).toMatch(/1 of 1 matching/);
    expect(framesText(c, readFrameArgs({ filter: 'tok-very-secret' }), opts)).toMatch(/No frames match/);
  });

  it('cuts each frame at max_chars and pages', () => {
    const { s } = store();
    s.open(1, 'r', 'ws://x.test/', 'websocket');
    for (let i = 0; i < 3; i++) s.frame('r', 'received', 1, 'z'.repeat(300));
    const text = framesText(s.list(1)[0], readFrameArgs({ max_chars: 100, limit: 2 }), opts);
    expect(text).toMatch(/z{100}… \(300 chars\)/);
    expect(text).toMatch(/offset=2/);
  });

  it('hides a credential a JSON frame carried wherever it shows up again, such as an echo inside plain text', () => {
    const s = chat();
    s.frame('r', 'received', 1, 'echo:{"type":"auth","token":"tok-very-secret","user":"alice"}');
    s.frame('r', 'received', 1, 'session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ in text');
    const text = framesText(s.list(1)[0], readFrameArgs({}), opts);
    expect(text).toContain('echo:');
    expect(text).not.toContain('tok-very-secret');
    expect(text).not.toContain('c2lnbmF0dXJlLXNpZ25hdHVyZQ');
    expect(framesText(s.list(1)[0], readFrameArgs({ filter: 'tok-very' }), opts)).toMatch(/No frames match/);
  });

  it('masks a long frame from its whole payload before only its start is kept', () => {
    const { s } = store();
    s.open(1, 'r', 'wss://chat.test/socket', 'websocket');
    const token = 'tok-' + 'q'.repeat(200);
    s.frame('r', 'sent', 1, JSON.stringify({ token, pad: 'x'.repeat(5_000) }));
    s.frame('r', 'received', 1, `echo ${token}`);
    const text = framesText(s.list(1)[0], readFrameArgs({ max_chars: 4000 }), opts);
    expect(text).not.toMatch(/qqqqqqqqqq/);
    expect(text).toMatch(/only the start was kept/);
    expect(framesText(s.list(1)[0], readFrameArgs({ max_chars: 4000 }), rawOpts)).toMatch(/qqqqqqqqqq/);
  });

  it('shows everything for a site the user opened up', () => {
    const c = chat().list(1)[0];
    expect(framesText(c, readFrameArgs({}), rawOpts)).toContain('tok-very-secret');
  });

  const CANARY = 'cnryK8jH6gF4dS2a';

  it('hides a value from a frame that was already dropped when it shows up again', () => {
    const { s } = store();
    s.open(1, 'r', 'wss://chat.test/socket', 'websocket');
    s.frame('r', 'sent', 1, JSON.stringify({ token: CANARY }));
    for (let i = 0; i < FRAME_LIMITS.perConnection; i++) s.frame('r', 'received', 1, 'tick');
    s.frame('r', 'received', 1, `echo ${CANARY}`);
    const text = framesText(s.list(1)[0], readFrameArgs({ limit: 200, offset: FRAME_LIMITS.perConnection - 150 }), opts);
    expect(text).toContain('echo');
    expect(text).not.toContain(CANARY);
  });

  it('shows no readable prefix of a binary frame unless the site is opened up', () => {
    const { s } = store();
    s.open(1, 'r', 'wss://chat.test/socket', 'websocket');
    s.frame('r', 'received', 2, Buffer.from(`token=${CANARY}`).toString('base64'));
    const text = framesText(s.list(1)[0], readFrameArgs({}), opts);
    expect(text).not.toContain(Buffer.from(CANARY.slice(0, 4)).toString('hex'));
  });

  it('hides typed secrets before it filters or cuts, on a raw site too', () => {
    const { s } = store();
    s.open(1, 'r', 'wss://chat.test/socket', 'websocket');
    s.frame('r', 'received', 1, `${'x'.repeat(95)}${CANARY}`);
    const typed = { rawSites: ['chat.test'], mask: (t: string) => t.replaceAll(CANARY, '••••') };
    expect(framesText(s.list(1)[0], readFrameArgs({ max_chars: 100 }), typed)).not.toContain(CANARY.slice(0, 5));
    expect(framesText(s.list(1)[0], readFrameArgs({ filter: CANARY.slice(0, 8) }), typed)).toMatch(/No frames match/);
  });

  it('echoes a filter only masked', () => {
    const c = chat().list(1)[0];
    expect(framesText(c, readFrameArgs({ filter: `api_key=${CANARY}` }), opts)).not.toContain(CANARY.toLowerCase());
  });
});
