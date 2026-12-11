import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

type Changes = Record<string, { newValue?: unknown }>;
const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const changeListeners: ((changes: Changes, area: string) => void)[] = [];
let failLogWrite = false;
let failLevelWrite = false;

const area = (bag: Record<string, unknown>, name: string) => ({
  get: async (key: string) => ({ [key]: bag[key] }),
  set: async (items: Record<string, unknown>) => {
    if (name === 'local' && failLogWrite && 'autoAllowLog' in items) throw new Error('quota');
    if (name === 'local' && failLevelWrite && 'autonomy' in items) throw new Error('quota');
    Object.assign(bag, structuredClone(items));
    for (const l of changeListeners) l(Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }])), name);
  },
  remove: async (key: string) => {
    delete bag[key];
    for (const l of changeListeners) l({ [key]: {} }, name);
  },
});
vi.stubGlobal('chrome', { storage: { session: area(session, 'session'), local: area(local, 'local'), onChanged: { addListener: (l: (typeof changeListeners)[number]) => changeListeners.push(l) } } });

const { AutoAllow, MAX_LOG, loadAllowLog, clearAllowLog } = await import('../../src/lib/autoallow/store');

const START = new Date(2027, 0, 5, 9, 0).getTime();
const press = (over: object = {}) => ({ url: 'https://blog.naver.com/write', what: '전송', sensitive: false, tabId: 7, tabTitle: '글쓰기', by: 'chat', ...over });

let store: InstanceType<typeof AutoAllow>;

beforeEach(async () => {
  setLang('ko');
  vi.useFakeTimers();
  vi.setSystemTime(START);
  for (const k of Object.keys(session)) delete session[k];
  for (const k of Object.keys(local)) delete local[k];
  failLogWrite = false;
  failLevelWrite = false;
  store = new AutoAllow();
  await store.init();
});
afterEach(() => vi.useRealTimers());

describe('the level', () => {
  it('starts at asking every time, and asks', async () => {
    expect(store.state.level).toBe('low');
    expect(await store.check(press())).toEqual({ allow: false, reason: 'off' });
  });

  it('is kept in local storage for every window and for the next time the browser starts', async () => {
    await store.setLevel('high');
    expect(local.autonomy).toBe('high');
    expect(session.autonomy).toBeUndefined();
    const later = new AutoAllow();
    await later.init();
    expect(later.state.level).toBe('high');
  });

  it('follows a level picked in another panel, for the next press at once', async () => {
    const other = new AutoAllow();
    await other.init();
    await other.setLevel('high');
    expect(store.state.level).toBe('high');
    expect(await store.check(press())).toMatchObject({ allow: true });
    await other.setLevel('low');
    expect(store.state.level).toBe('low');
    expect(await store.check(press())).toEqual({ allow: false, reason: 'off' });
  });

  it('takes nothing but a level from storage', async () => {
    local.autonomy = 'everything';
    const fresh = new AutoAllow();
    await fresh.init();
    expect(fresh.state.level).toBe('low');
    expect(await fresh.check(press())).toEqual({ allow: false, reason: 'off' });
  });
});

describe('checking an action', () => {
  beforeEach(async () => {
    await store.setLevel('high');
  });

  it('lets a covered action through on any site and writes it down: time, tab, address, button, kind, level', async () => {
    expect(await store.check(press({ url: 'https://mail.example.org/write?token=abc123&x=1', by: 'Claude Code' }))).toEqual({ allow: true, level: 'high', category: 'send' });
    const log = await loadAllowLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ at: START, tabId: 7, tabTitle: '글쓰기', what: '전송', category: 'send', level: 'high', by: 'Claude Code' });
    expect(log[0].url).toContain('mail.example.org/write');
    expect(log[0].url).not.toContain('abc123');
  });

  it('asks, and writes nothing, for paying, an account or a password field', async () => {
    expect(await store.check(press({ what: '결제하기' }))).toEqual({ allow: false, reason: 'pay' });
    expect(await store.check(press({ what: '회원 탈퇴' }))).toEqual({ allow: false, reason: 'kind' });
    expect(await store.check(press({ sensitive: true }))).toEqual({ allow: false, reason: 'sensitive' });
    expect(await loadAllowLog()).toEqual([]);
  });

  it('at the middle level asks before sending', async () => {
    await store.setLevel('mid');
    expect(await store.check(press())).toEqual({ allow: false, reason: 'kind' });
    expect(await store.check(press({ what: '승인' }))).toMatchObject({ allow: true, category: 'save' });
  });

  it('does not let through what it cannot write down', async () => {
    failLogWrite = true;
    expect(await store.check(press())).toMatchObject({ allow: false });
    failLogWrite = false;
    expect(await store.check(press())).toMatchObject({ allow: true });
  });

  it('goes back to asking every time when the same button is pressed more than ten times within a minute', async () => {
    for (let i = 0; i < 10; i += 1) expect(await store.check(press()), `press ${i + 1}`).toMatchObject({ allow: true });
    expect(await store.check(press())).toEqual({ allow: false, reason: 'burst' });
    expect(store.state.level).toBe('low');
    expect(store.state.ended).toContain('10');
    expect(local.autonomy).toBe('low');
    expect(await loadAllowLog()).toHaveLength(10);
    // Back to asking means asking: the next press is asked about too.
    expect(await store.check(press({ what: '삭제' }))).toEqual({ allow: false, reason: 'off' });
    store.dismissEnded();
    expect(store.state.ended).toBeUndefined();
  });

  it('stays at asking every time after a burst, even when that could not be stored and the notice is closed', async () => {
    for (let i = 0; i < 10; i += 1) await store.check(press());
    failLevelWrite = true;
    expect(await store.check(press())).toEqual({ allow: false, reason: 'burst' });
    expect(local.autonomy).toBe('high');
    store.dismissEnded();
    vi.setSystemTime(START + 61_000);
    expect(await store.check(press({ what: '삭제' }))).toEqual({ allow: false, reason: 'off' });
    // A level the user picks again counts.
    failLevelWrite = false;
    await store.setLevel('high');
    expect(await store.check(press({ what: '삭제' }))).toMatchObject({ allow: true });
  });

  it('counts each button and each minute by itself', async () => {
    for (let i = 0; i < 10; i += 1) await store.check(press());
    expect(await store.check(press({ what: '삭제' }))).toMatchObject({ allow: true });
    vi.setSystemTime(START + 61_000);
    expect(await store.check(press())).toMatchObject({ allow: true });
    expect(store.state.level).toBe('high');
  });

  it('counts the presses of every panel together', async () => {
    const other = new AutoAllow();
    await other.init();
    for (let i = 0; i < 5; i += 1) await store.check(press());
    for (let i = 0; i < 5; i += 1) expect(await other.check(press({ by: 'Codex' }))).toMatchObject({ allow: true });
    expect(await store.check(press())).toEqual({ allow: false, reason: 'burst' });
    expect(other.state.level).toBe('low');
  });

  it('counts presses that arrive together one after another', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => store.check(press())));
    expect(answers.filter((a) => a.allow)).toHaveLength(10);
  });
});

describe('the record', () => {
  it('keeps the newest entries first, up to a limit, and can be cleared', async () => {
    local.autoAllowLog = Array.from({ length: MAX_LOG }, (_, i) => ({ at: i, url: 'https://blog.naver.com/', what: `old ${i}`, category: 'send', pattern: 'blog.naver.com', by: 'chat' }));
    await store.setLevel('high');
    await store.check(press());
    const log = await loadAllowLog();
    expect(log).toHaveLength(MAX_LOG);
    expect(log[0].what).toBe('전송');
    await clearAllowLog();
    expect(await loadAllowLog()).toEqual([]);
  });

  it('reads as empty when what is stored is not a list', async () => {
    local.autoAllowLog = 'broken';
    expect(await loadAllowLog()).toEqual([]);
  });
});
