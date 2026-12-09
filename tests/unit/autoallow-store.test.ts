import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

type Changes = Record<string, { newValue?: unknown }>;
const session: Record<string, unknown> = {};
const local: Record<string, unknown> = {};
const changeListeners: ((changes: Changes, area: string) => void)[] = [];
let failLogWrite = false;

let failRuleRemove = false;
const area = (bag: Record<string, unknown>, name: string) => ({
  get: async (key: string) => ({ [key]: bag[key] }),
  set: async (items: Record<string, unknown>) => {
    if (name === 'local' && failLogWrite && 'autoAllowLog' in items) throw new Error('quota');
    Object.assign(bag, structuredClone(items));
    for (const l of changeListeners) l(Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }])), name);
  },
  remove: async (key: string) => {
    if (name === 'session' && failRuleRemove) throw new Error('storage');
    delete bag[key];
    for (const l of changeListeners) l({ [key]: {} }, name);
  },
});
vi.stubGlobal('chrome', { storage: { session: area(session, 'session'), local: area(local, 'local'), onChanged: { addListener: (l: (typeof changeListeners)[number]) => changeListeners.push(l) } } });

const { AutoAllow, MAX_LOG, loadAllowLog, clearAllowLog } = await import('../../src/lib/autoallow/store');

const HOUR = 3_600_000;
const START = new Date(2027, 0, 5, 9, 0).getTime();
const press = (over: object = {}) => ({ url: 'https://blog.naver.com/write', what: '발행', sensitive: false, tabId: 7, tabTitle: '글쓰기', by: 'chat', ...over });

let store: InstanceType<typeof AutoAllow>;

beforeEach(async () => {
  setLang('ko');
  vi.useFakeTimers();
  vi.setSystemTime(START);
  for (const k of Object.keys(session)) delete session[k];
  for (const k of Object.keys(local)) delete local[k];
  failLogWrite = false;
  failRuleRemove = false;
  store = new AutoAllow();
  await store.init();
});
afterEach(() => vi.useRealTimers());

describe('switching on and off', () => {
  it('is off until the user switches it on, and says why it cannot be', async () => {
    expect(store.state.rule).toBeUndefined();
    expect(await store.start('', ['save'], 1)).toContain('사이트');
    expect(await store.start('blog.naver.com', [], 1)).toContain('종류');
    expect(await store.start('blog.naver.com', ['save'], 24)).toBeTruthy();
    expect(store.state.rule).toBeUndefined();
    expect(session.autoAllow).toBeUndefined();
  });

  it('keeps the rule for the browser session only, and what was typed for next time', async () => {
    expect(await store.start('blog.naver.com *.tistory.com', ['save', 'send'], 4)).toBeNull();
    expect(store.state.rule).toEqual({ sites: ['blog.naver.com', '*.tistory.com'], kinds: ['save', 'send'], startedAt: START, until: START + 4 * HOUR });
    expect(session.autoAllow).toEqual(store.state.rule);
    expect(local.autoAllow).toBeUndefined();
    expect(local.autoAllowLast).toEqual({ sites: 'blog.naver.com\n*.tistory.com', kinds: ['save', 'send'], hours: 4 });
  });

  it('is switched off with one call, at once', async () => {
    await store.start('blog.naver.com', ['send'], 1);
    await store.stop();
    expect(store.state.rule).toBeUndefined();
    expect(session.autoAllow).toBeUndefined();
    expect(await store.check(press())).toEqual({ allow: false, reason: 'off' });
  });

  it('switches itself off when its time is over, and says so', async () => {
    const seen: boolean[] = [];
    store.subscribe(() => seen.push(!!store.state.rule));
    await store.start('blog.naver.com', ['send'], 1);
    await vi.advanceTimersByTimeAsync(HOUR - 1000);
    expect(store.state.rule).toBeDefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.state.rule).toBeUndefined();
    expect(store.state.ended).toContain('시간');
    expect(session.autoAllow).toBeUndefined();
    expect(seen.at(-1)).toBe(false);
  });

  it('is found again by a panel opened later in the same browser session, and not once its time is over', async () => {
    await store.start('blog.naver.com', ['send'], 1);
    const later = new AutoAllow();
    await later.init();
    expect(later.state.rule?.until).toBe(START + HOUR);
    vi.setSystemTime(START + 2 * HOUR);
    const tooLate = new AutoAllow();
    await tooLate.init();
    expect(tooLate.state.rule).toBeUndefined();
  });

  it('follows a stop made in another panel', async () => {
    await store.start('blog.naver.com', ['send'], 1);
    const other = new AutoAllow();
    await other.init();
    await other.stop();
    expect(store.state.rule).toBeUndefined();
    expect(await store.check(press())).toEqual({ allow: false, reason: 'off' });
  });

  it('stays off in this panel and says so when the rule cannot be removed from storage', async () => {
    await store.start('blog.naver.com', ['send'], 1);
    failRuleRemove = true;
    await store.stop();
    expect(store.state.rule).toBeUndefined();
    expect(store.state.ended).toContain('다른 창');
    expect(session.autoAllow).toBeDefined();
    // The rule it was told to stop is not taken up again, by a storage event or a new start of the panel's store.
    await store.init();
    expect(store.state.rule).toBeUndefined();
    expect(await store.check(press())).toMatchObject({ allow: false });
    // A rule the user starts afterwards is a new one.
    failRuleRemove = false;
    vi.setSystemTime(START + 1000);
    expect(await store.start('blog.naver.com', ['send'], 1)).toBeNull();
    expect(await store.check(press())).toMatchObject({ allow: true });
  });

  it('takes no rule that was written into storage by other means', async () => {
    session.autoAllow = { sites: ['*'], kinds: ['pay'], startedAt: START, until: START + 999 * HOUR };
    const fresh = new AutoAllow();
    await fresh.init();
    expect(fresh.state.rule).toBeUndefined();
    expect(await fresh.check(press())).toMatchObject({ allow: false });
  });
});

describe('checking an action', () => {
  beforeEach(async () => {
    await store.start('blog.naver.com', ['save', 'send'], 1);
  });

  it('lets a covered action through and writes it down: time, tab, address, button, kind', async () => {
    expect(await store.check(press({ url: 'https://blog.naver.com/write?token=abc123&x=1', by: 'Claude Code' }))).toEqual({ allow: true, pattern: 'blog.naver.com', category: 'send', until: START + HOUR });
    const log = await loadAllowLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ at: START, tabId: 7, tabTitle: '글쓰기', what: '발행', category: 'send', pattern: 'blog.naver.com', by: 'Claude Code' });
    expect(log[0].url).toContain('blog.naver.com/write');
    expect(log[0].url).not.toContain('abc123');
  });

  it('asks, and writes nothing, for another site, an unticked kind, paying, or a password field', async () => {
    expect(await store.check(press({ url: 'https://cafe.naver.com/' }))).toEqual({ allow: false, reason: 'site' });
    expect(await store.check(press({ what: '삭제' }))).toEqual({ allow: false, reason: 'kind' });
    expect(await store.check(press({ what: '결제하기' }))).toEqual({ allow: false, reason: 'pay' });
    expect(await store.check(press({ sensitive: true }))).toEqual({ allow: false, reason: 'sensitive' });
    expect(await loadAllowLog()).toEqual([]);
    expect(store.state.rule).toBeDefined();
  });

  it('does not let through what it cannot write down', async () => {
    failLogWrite = true;
    expect(await store.check(press())).toMatchObject({ allow: false });
    failLogWrite = false;
    expect(await store.check(press())).toMatchObject({ allow: true });
  });

  it('stops itself when the same button is pressed more than ten times within a minute', async () => {
    for (let i = 0; i < 10; i += 1) expect(await store.check(press()), `press ${i + 1}`).toMatchObject({ allow: true });
    expect(await store.check(press())).toEqual({ allow: false, reason: 'burst' });
    expect(store.state.rule).toBeUndefined();
    expect(store.state.ended).toContain('10');
    expect(session.autoAllow).toBeUndefined();
    expect(await loadAllowLog()).toHaveLength(10);
    // Off means off: the next press is asked about too.
    expect(await store.check(press())).toEqual({ allow: false, reason: 'off' });
  });

  it('counts each button, each site and each minute by itself', async () => {
    for (let i = 0; i < 10; i += 1) await store.check(press());
    expect(await store.check(press({ what: '저장' }))).toMatchObject({ allow: true });
    vi.setSystemTime(START + 61_000);
    expect(await store.check(press())).toMatchObject({ allow: true });
    expect(store.state.rule).toBeDefined();
  });

  it('counts the presses of every panel together', async () => {
    const other = new AutoAllow();
    await other.init();
    for (let i = 0; i < 5; i += 1) await store.check(press());
    for (let i = 0; i < 5; i += 1) expect(await other.check(press({ by: 'Codex' }))).toMatchObject({ allow: true });
    expect(await store.check(press())).toEqual({ allow: false, reason: 'burst' });
    expect(other.state.rule).toBeUndefined();
  });

  it('judges by the test id or form text that made the press risky as well as by the name', async () => {
    expect(await store.check(press({ what: 'Confirm', context: 'confirm-delete' }))).toEqual({ allow: false, reason: 'kind' });
    expect(await store.check(press({ what: 'Submit (Enter)', context: 'Submit · /cart/checkout' }))).toEqual({ allow: false, reason: 'pay' });
    expect(await loadAllowLog()).toEqual([]);
  });

  it('counts presses that arrive together one after another', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, () => store.check(press())));
    expect(answers.filter((a) => a.allow)).toHaveLength(10);
  });

  it('asks once its time is over, even before the timer has run', async () => {
    vi.setSystemTime(START + HOUR + 1);
    expect(await store.check(press())).toEqual({ allow: false, reason: 'expired' });
    expect(store.state.rule).toBeUndefined();
  });
});

describe('the record', () => {
  it('keeps the newest entries first, up to a limit, and can be cleared', async () => {
    local.autoAllowLog = Array.from({ length: MAX_LOG }, (_, i) => ({ at: i, url: 'https://blog.naver.com/', what: `old ${i}`, category: 'send', pattern: 'blog.naver.com', by: 'chat' }));
    await store.start('blog.naver.com', ['send'], 1);
    await store.check(press());
    const log = await loadAllowLog();
    expect(log).toHaveLength(MAX_LOG);
    expect(log[0].what).toBe('발행');
    await clearAllowLog();
    expect(await loadAllowLog()).toEqual([]);
  });

  it('reads as empty when what is stored is not a list', async () => {
    local.autoAllowLog = 'broken';
    expect(await loadAllowLog()).toEqual([]);
  });
});
