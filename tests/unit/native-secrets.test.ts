import { describe, expect, it } from 'vitest';
import { parseHelperMessage } from '../../src/lib/native/protocol';

const SECRET = 'ab'.repeat(32);

describe('proof secrets in helper messages', () => {
  it('keeps a well-formed secret on started and drops a malformed one', () => {
    const base = { type: 'started', session_id: 's1', workspace_id: 'w', agent: 'claude' };
    expect(parseHelperMessage({ ...base, session_secret: SECRET })).toMatchObject({ session_secret: SECRET });
    expect(parseHelperMessage({ ...base, session_secret: 'short' })).not.toHaveProperty('session_secret');
    expect(parseHelperMessage(base)).not.toHaveProperty('session_secret');
  });

  it('lifts each listed session’s secret out of its info into session_secrets', () => {
    const entry = (id: string, secret?: string) => ({ session_id: id, workspace_id: 'w', agent: 'claude', ...(secret ? { session_secret: secret } : {}) });
    const msg = parseHelperMessage({ type: 'hello', version: '1', os: 'darwin', agents: [], session: entry('s2', SECRET), sessions: [entry('s1', 'cd'.repeat(32)), entry('s2', SECRET), entry('s3', 'bad')] });
    expect(msg).toMatchObject({ type: 'hello', session_secrets: { s1: 'cd'.repeat(32), s2: SECRET } });
    const json = JSON.stringify((msg as { sessions: unknown }).sessions);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain('session_secret');
  });

  it('has no session_secrets for a hello that lists none', () => {
    expect(parseHelperMessage({ type: 'hello', version: '1', os: 'darwin', agents: [], sessions: [] })).not.toHaveProperty('session_secrets');
  });
});
