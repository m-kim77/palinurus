import { beforeEach, describe, expect, it, vi } from 'vitest';

function area() {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
    set: async (items: Record<string, unknown>) => Object.assign(data, structuredClone(items)),
  };
}
const local = area();
const listeners: Array<(c: Record<string, unknown>, a: string) => void> = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
  storage: { local, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: (l: never) => listeners.push(l) } },
});

const { buildUserMaskMap, loadUserMaskRules, parseUserMaskRules, placeholderRefusal, replacementOf, userMasksReady, validateUserMaskRule, USER_MASK_KEY, MAX_USER_MASK_RULES } = await import('../../src/lib/mask/user-rules');
type UserMaskRule = import('../../src/lib/mask/user-rules').UserMaskRule;
const { lookupUserReplacement, userMaskKeys } = await import('../../src/lib/mask/user-registry');
const { maskSecrets } = await import('../../src/lib/agent/steps');
const { collectMaskSecrets } = await import('../../src/lib/vault/store');
const { executeTool } = await import('../../src/lib/agent/tools');
const { maskUserMessages } = await import('../../src/lib/mask/user-messages');

const rule = (over: Partial<UserMaskRule> = {}): UserMaskRule => ({ id: 'r1', kind: 'password', value: 'hunter2!', label: '비밀번호', ...over });

beforeEach(async () => {
  delete local.data[USER_MASK_KEY];
  await loadUserMaskRules();
});

describe('validateUserMaskRule', () => {
  it('accepts a normal rule and trims the label', () => {
    expect(validateUserMaskRule({ kind: 'password', value: 'abcd', label: ' 비밀번호 ' }, [])).toEqual({ ok: true, rule: { kind: 'password', value: 'abcd', label: '비밀번호' } });
  });
  it('rejects a value shorter than 3 characters after trimming', () => {
    expect(validateUserMaskRule({ kind: 'text', value: ' ab ', label: '' }, []).ok).toBe(false);
  });
  it('rejects a duplicate value but allows editing the same rule', () => {
    expect(validateUserMaskRule({ kind: 'text', value: 'hunter2!', label: '' }, [rule()]).ok).toBe(false);
    expect(validateUserMaskRule({ kind: 'text', value: 'hunter2!', label: '' }, [rule()], 'r1').ok).toBe(true);
  });
  it('rejects labels with brackets, newlines or over 20 characters', () => {
    for (const label of ['a[b', 'a]b', 'a\nb', 'x'.repeat(21)]) {
      expect(validateUserMaskRule({ kind: 'text', value: 'abcd', label }, []).ok).toBe(false);
    }
  });
  it('rejects the 51st rule', () => {
    const many = Array.from({ length: MAX_USER_MASK_RULES }, (_, i) => rule({ id: `i${i}`, value: `value-${i}` }));
    expect(validateUserMaskRule({ kind: 'text', value: 'one-more', label: '' }, many).ok).toBe(false);
  });
});

describe('parseUserMaskRules', () => {
  it('drops malformed entries and keeps valid ones', () => {
    const good = rule();
    const out = parseUserMaskRules([good, null, 'x', { id: 'a', kind: 'nope', value: 'abcd', label: '' }, { id: 'b', kind: 'text', value: 'ab', label: '' }, { id: 'c', kind: 'text', value: 'abcd', label: 'a[b' }, { kind: 'text', value: 'abcd', label: '' }]);
    expect(out).toEqual([good]);
  });
  it('returns an empty list for non-arrays', () => {
    expect(parseUserMaskRules(undefined)).toEqual([]);
    expect(parseUserMaskRules({})).toEqual([]);
  });
});

describe('replacements', () => {
  it('uses [label] or *** when the label is empty', () => {
    expect(replacementOf(rule())).toBe('[비밀번호]');
    expect(replacementOf(rule({ label: '' }))).toBe('***');
  });
  it('maps every phone format to the replacement', () => {
    const map = buildUserMaskMap([rule({ kind: 'phone', value: '010-1234-5678', label: '전화번호' })]);
    for (const v of ['010-1234-5678', '01012345678', '010 1234 5678', '+82 10-1234-5678', '821012345678']) {
      expect(map.get(v), v).toBe('[전화번호]');
    }
  });
});

describe('masking with the registry', () => {
  async function store(rules: UserMaskRule[]) {
    local.data[USER_MASK_KEY] = rules;
    await loadUserMaskRules();
  }
  it('replaces by label and by *** in maskSecrets', async () => {
    await store([rule(), rule({ id: 'r2', kind: 'address', value: '서울시 강남구 1번지', label: '' })]);
    const out = maskSecrets('pw hunter2! addr 서울시 강남구 1번지 end', userMaskKeys());
    expect(out).toBe('pw [비밀번호] addr *** end');
  });
  it('falls back to the plain mask for values it does not know', () => {
    expect(maskSecrets('token abc123', ['abc123'])).toBe('token ••••');
  });
  it('matches email case-insensitively with the label', async () => {
    await store([rule({ kind: 'email', value: 'Me@Example.com', label: '이메일' })]);
    expect(maskSecrets('mail ME@EXAMPLE.COM', userMaskKeys())).toBe('mail [이메일]');
    expect(lookupUserReplacement('me@example.com')).toBe('[이메일]');
  });
  it('collectMaskSecrets includes the rule variants for text and screenshots', async () => {
    await store([rule({ value: 'hunter2!' })]);
    for (const output of ['text', 'screenshot'] as const) {
      const list = collectMaskSecrets({}, output);
      expect(list).toContain('hunter2!');
      expect(list).toContain(encodeURIComponent('hunter2!'));
    }
  });
  it('reloads when the stored rules change', async () => {
    local.data[USER_MASK_KEY] = [rule({ value: 'changed-value' })];
    listeners.forEach(l => l({ [USER_MASK_KEY]: {} }, 'local'));
    await userMasksReady();
    expect(lookupUserReplacement('changed-value')).toBe('[비밀번호]');
  });
});

describe('fail closed', () => {
  it('refuses a tool call when the rules could not be loaded', async () => {
    const original = local.get;
    local.get = async () => { throw new Error('storage down'); };
    expect(await loadUserMaskRules()).toBe(false);
    const out = await executeTool('get_page_text', {}, { browser: {} } as never);
    local.get = original;
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/hidden|masked|Hide from the AI/i);
    expect(await loadUserMaskRules()).toBe(true);
  });
});

describe('placeholderRefusal', () => {
  it('refuses text holding a bracketed label', async () => {
    local.data[USER_MASK_KEY] = [rule()];
    await loadUserMaskRules();
    expect(placeholderRefusal('pass [비밀번호] here')).toMatch(/fill_saved/);
    expect(placeholderRefusal('plain text')).toBeUndefined();
  });
});

describe('backup', () => {
  it('never exports the rules key, even if it ended up on the settings object', async () => {
    const { prepareBackupSettings } = await import('../../src/lib/settings-backup');
    const polluted = { providers: [], [USER_MASK_KEY]: [rule()] } as never;
    for (const includeSecrets of [false, true]) {
      const out = JSON.stringify(prepareBackupSettings(polluted, includeSecrets));
      expect(out).not.toContain(USER_MASK_KEY);
      expect(out).not.toContain('hunter2!');
    }
  });
});

describe('model messages', () => {
  it('replaces hidden values in content and tool-call arguments without touching the originals', async () => {
    local.data[USER_MASK_KEY] = [rule()];
    await loadUserMaskRules();
    const original = [
      { role: 'user' as const, content: 'my password is hunter2!' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: '1', name: 'type', arguments: { text: 'hunter2!', nested: ['x hunter2!'] } }] },
    ];
    const out = maskUserMessages(original);
    expect(JSON.stringify(out)).not.toContain('hunter2!');
    expect(out[0].content).toBe('my password is [비밀번호]');
    expect(original[0].content).toContain('hunter2!');
  });
});
