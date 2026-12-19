// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import type { PanelLanes } from '../../src/sidepanel/lanes';
import type { ChatViews } from '../../src/sidepanel/sessions/chat-views';
import type { Settings } from '../../src/lib/settings';
import type { TerminalController } from '../../src/sidepanel/terminal-hook';
import type { CliView } from '../../src/sidepanel/sessions/ChatSessionHost';
import type { CliTab } from '../../src/sidepanel/sessions/cli-tabs';

// Several conversation tabs in the Chat top tab (session-screen §2, §8; workspaces §3.1): one
// useChat and one Chat per view, each in its own lane, with its own saved chat and draft, and the
// panel as it was while the session screen is off.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Ev<A extends unknown[]> {
  private fns = new Set<(...a: A) => void>();
  addListener = (f: (...a: A) => void) => void this.fns.add(f);
  removeListener = (f: (...a: A) => void) => void this.fns.delete(f);
  hasListener = (f: (...a: A) => void) => this.fns.has(f);
  fire = (...a: A) => [...this.fns].forEach((f) => f(...a));
}

const events = {
  onUpdated: new Ev<[number, object]>(),
  onRemoved: new Ev<[number]>(),
  onReplaced: new Ev<[number, number]>(),
  onActivated: new Ev<[{ tabId: number }]>(),
  onCreated: new Ev<[object]>(),
  onMoved: new Ev<[number]>(),
  onAttached: new Ev<[number]>(),
  onDetached: new Ev<[number]>(),
};
const open = new Map<number, chrome.tabs.Tab>();
const session = new Map<string, unknown>();
const local = new Map<string, unknown>();
/** The panel opened as a page in tab 100 (as the e2e tests open it). */
const PANEL_TAB = 100;

const area = (m: Map<string, unknown>) => ({
  get: async (key: string | string[] | null) =>
    key == null ? Object.fromEntries(m) : Object.fromEntries([key].flat().filter((k) => m.has(k)).map((k) => [k, m.get(k)])),
  set: async (o: Record<string, unknown>) => void Object.entries(o).forEach(([k, v]) => m.set(k, v)),
  remove: async (k: string | string[]) => void [k].flat().forEach((x) => m.delete(x)),
});
const tab = (id: number) => ({ id, title: `Tab ${id}`, url: `https://t${id}.test/`, windowId: 1, index: id }) as chrome.tabs.Tab;
vi.stubGlobal('chrome', {
  runtime: { id: 'ext', connect: () => ({ onDisconnect: new Ev(), postMessage: () => {}, disconnect: () => {} }), onMessage: new Ev() },
  debugger: { onEvent: new Ev(), onDetach: new Ev(), sendCommand: async () => ({}) },
  windows: { getCurrent: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }], onFocusChanged: new Ev() },
  storage: { session: area(session), local: area(local), onChanged: new Ev() },
  tabs: {
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return t;
    },
    getCurrent: async () => ({ id: PANEL_TAB }),
    query: async (q: { active?: boolean }) => (q?.active ? [open.get(1)].filter(Boolean) : [...open.values()]),
    create: async () => ({ id: 999 }),
    remove: async () => undefined,
    update: async (id: number) => open.get(id),
    ...events,
  },
});

const { setLang } = await import('../../src/lib/i18n');
const { usePanelLanes } = await import('../../src/sidepanel/lanes');
const { useChatViews } = await import('../../src/sidepanel/sessions/chat-views');
const { ChatSessionHost } = await import('../../src/sidepanel/sessions/ChatSessionHost');
const { chatKey } = await import('../../src/lib/chat-session');
const { CHAT_VERSION } = await import('../../src/sidepanel/components/chatStore');
const { DEFAULT_SETTINGS } = await import('../../src/lib/settings');

setLang('en');

const SURFACE = { kind: 'tab' as const, id: PANEL_TAB };

const provider = (id: string, name: string) => ({ id, name, kind: 'openai' as const, baseUrl: 'https://llm.test/v1', model: `${name}-model` });
const OFF: Settings = { ...DEFAULT_SETTINGS, sessionScreen: false, providers: [provider('p1', 'gemma')], activeProviderId: 'p1' };
const ON: Settings = { ...OFF, sessionScreen: true };

let probe: { views: ChatViews; lanes: PanelLanes } | undefined;
const saves: Settings[] = [];
const startCli = vi.fn();
const openSettings = vi.fn();
type Cli = {
  terminal: Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'> & Partial<Pick<TerminalController, 'dismissEnded'>>;
  accountOf: ReadonlyMap<string, string>;
  onStart: typeof startCli;
  view?: CliView;
};
function Panel({ settings, cli }: { settings: Settings; cli?: Cli }) {
  const lanes = usePanelLanes();
  const views = useChatViews();
  probe = { views, lanes };
  return (
    <ChatSessionHost
      views={views}
      lanes={lanes}
      enabled={!!settings.sessionScreen}
      active
      settings={settings}
      saveSettings={async (s) => void saves.push(s)}
      folders={[]}
      reloadFolders={async () => {}}
      openSettings={openSettings}
      cli={cli}
    />
  );
}

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const run = async (f: () => void = () => {}) => {
  await act(async () => {
    f();
    await flush();
  });
};

async function mount(settings: Settings, cli?: Cli) {
  history.replaceState({}, '', '/');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await run(() => root.render(<Panel settings={settings} cli={cli} />));
  await run();
  await run();
  return () => probe!;
}

function unmount() {
  act(() => root.unmount());
  host.remove();
}

const viewEl = (view: string) => host.querySelector<HTMLElement>(`[data-testid=chat-view-${view}]`);
const click = (testId: string) => run(() => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.click());

/** A chat the panel saved for a view before it was closed. */
function savedChat(view: string, text: string, ids: number[]) {
  session.set(chatKey(SURFACE, view), {
    version: CHAT_VERSION,
    items: [{ id: 1, kind: 'user', text, attachments: [] }],
    history: [{ role: 'user', content: text }],
    lastTabId: null,
    aliases: [],
    scope: { ids, by: 'user' },
    secrets: [],
  });
}

beforeEach(() => {
  open.clear();
  session.clear();
  local.clear();
  for (const id of [1, 2, 5, 6, 7, PANEL_TAB]) open.set(id, tab(id));
});
afterEach(() => {
  if (host?.isConnected) unmount();
  probe = undefined;
});


const helper = (agents: string[], sessions: RunningSessionInfo[] = []): Cli => ({
  terminal: {
    connectionState: 'connected',
    hello: { type: 'hello', version: '0.1.3', os: 'darwin', agents: agents.map((id) => ({ id, name: id, tier: 'full' as const })) },
    sessions,
  },
  accountOf: new Map(),
  onStart: startCli,
});
const TERMINAL_ON: Settings = { ...ON, terminal: { enabled: true } };
const two = (s: Settings): Settings => ({ ...s, providers: [provider('p1', 'gemma'), provider('p2', 'llama')] });
const item = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  saves.length = 0;
  startCli.mockReset();
  openSettings.mockReset();
});

describe('the ＋ menu', () => {
  it('adds a conversation at once when there is one model and no terminal to choose from', async () => {
    const p = await mount(ON);
    await click('session-add');
    expect(item('new-session-menu')).toBeNull();
    expect(p().views.list()).toEqual(['v1', 'v2']);
  });

  it('lists the models and the installed CLIs with their accounts, and a model adds a conversation tab', async () => {
    const p = await mount(two(TERMINAL_ON), helper(['codex']));
    // A CLI is on offer, so the first-start screen comes first; picking the model starts the first conversation.
    expect(item('first-start')).not.toBeNull();
    await click('new-model-p2');
    expect(item('first-start')).toBeNull();
    expect(saves.at(-1)?.activeProviderId).toBe('p2');
    expect(p().views.list()).toEqual(['v1']);

    await click('session-add');
    expect(item('new-model-p1')).not.toBeNull();
    expect(item('new-cli-default:codex')).not.toBeNull();
    await click('new-model-p1');
    expect(p().views.list()).toEqual(['v1', 'v2']);
    expect(item('new-session-menu')).toBeNull();
  });

  it('starts a CLI account from the menu without adding a conversation tab', async () => {
    const cli = helper(['codex', 'claude']);
    const p = await mount(two({ ...TERMINAL_ON, accounts: [{ id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } }] }), cli);
    await click('new-model-p1');
    await click('session-add');
    await click('new-cli-codex2');
    expect(startCli).toHaveBeenCalledWith('codex', 'codex2');
    expect(p().views.list()).toEqual(['v1']);
  });

  it('shows only models when the helper is off or the terminal setting is off', async () => {
    const off: Cli = { ...helper(['codex']), terminal: { connectionState: 'disconnected', hello: undefined, sessions: [] } };
    await mount(two(TERMINAL_ON), off);
    expect(item('first-start')).toBeNull();
    await click('session-add');
    expect(item('new-model-p2')).not.toBeNull();
    expect(host.querySelector('[data-testid^="new-cli-"]')).toBeNull();
    unmount();
    await mount(two(ON), helper(['codex']));
    await click('session-add');
    expect(host.querySelector('[data-testid^="new-cli-"]')).toBeNull();
  });

  it('dims an account that has five tabs open and starts nothing on it', async () => {
    const five = Array.from({ length: 5 }, (_, i): RunningSessionInfo => ({ session_id: `c${i}`, workspace_id: 'w', agent: 'codex' }));
    await mount(two(TERMINAL_ON), helper(['codex'], five));
    await click('new-model-p1');
    await click('session-add');
    expect(item('new-cli-default:codex')!.getAttribute('aria-disabled')).toBe('true');
    await click('new-cli-default:codex');
    expect(startCli).not.toHaveBeenCalled();
  });
});

describe('the first-start screen', () => {
  it('starts with a CLI only: no conversation tab appears and no CLI starts by itself', async () => {
    const p = await mount(two(TERMINAL_ON), helper(['codex']));
    expect(item('first-start')).not.toBeNull();
    // Nothing of the chat is shown: no tab row, no input.
    expect(item('chat-view-switcher')).toBeNull();
    expect(viewEl('v1')!.style.display).toBe('none');
    await click('new-cli-default:codex');
    expect(startCli).toHaveBeenCalledWith('codex', 'default:codex');
    expect(startCli).toHaveBeenCalledTimes(1);
    expect(p().views.list()).toEqual(['v1']);
    expect(item('session-tab-v1')).toBeNull();
    expect(item('first-start')).not.toBeNull();
  });

  it('opens on the chosen AI and starts it on a click, not by itself', async () => {
    await mount(two({ ...TERMINAL_ON, startWith: { kind: 'account', id: 'default:codex' } }), helper(['codex']));
    expect(item('first-start-go')!.textContent).toContain('Codex');
    expect(startCli).not.toHaveBeenCalled();
    await click('first-start-go');
    expect(startCli).toHaveBeenCalledWith('codex', 'default:codex');
  });

  it('asks again, and never takes another AI, when the chosen one is gone', async () => {
    await mount(two({ ...TERMINAL_ON, startWith: { kind: 'account', id: 'codex-gone' } }), helper(['codex']));
    expect(item('first-start-missing')).not.toBeNull();
    expect(item('first-start-go')).toBeNull();
    expect(startCli).not.toHaveBeenCalled();
  });

  it('is not shown while the helper is off and nothing is chosen: the chat opens as it did', async () => {
    await mount(two(TERMINAL_ON));
    expect(item('first-start')).toBeNull();
    expect(item('chat-view-switcher')).not.toBeNull();
  });

  it('is not shown for a conversation that has history', async () => {
    savedChat('v1', 'hello one', [5]);
    await mount(two(TERMINAL_ON), helper(['codex']));
    await run();
    expect(item('first-start')).toBeNull();
    expect(viewEl('v1')!.textContent).toContain('hello one');
  });

  it('is never shown with the session screen off', async () => {
    await mount(two({ ...TERMINAL_ON, sessionScreen: false, startWith: { kind: 'account', id: 'default:codex' } }), helper(['codex']));
    expect(item('first-start')).toBeNull();
  });
});

describe('the session row: tabs with a ✕, and the new-session tab', () => {
  const RUNNING: CliTab = { id: 's-run', name: 'Codex ①', color: 'blue', dot: 'orange', status: '작업 중', facts: { activity: 'running', pending: [], done: false }, ended: false };
  const ENDED: CliTab = { id: 's-end', name: 'Claude ①', color: 'green', dot: 'none', facts: { activity: 'idle', pending: [], done: true }, ended: true };
  const withView = (view: Partial<CliView>, dismissEnded = vi.fn()): Cli => {
    const base = helper(['codex', 'claude']);
    return {
      ...base,
      terminal: { ...base.terminal, dismissEnded },
      view: { tabs: [RUNNING, ENDED], shown: false, activeTabId: undefined, show: vi.fn(), hide: vi.fn(), ...view },
    };
  };
  const closeOf = (id: string) => item(`session-tab-close-${id}`) as HTMLButtonElement | null;

  it('a CLI picked in ＋ shows as its own tab, selected, while the running session keeps its tab', async () => {
    const showDraft = vi.fn();
    await mount(two(TERMINAL_ON), withView({ shown: true, activeTabId: 's-run', drafts: [{ id: 'd1', cli: 'codex', accountId: 'default:codex' }], shownDraftId: 'd1', showDraft }));
    const tab = item('session-tab-new-cli:d1')!;
    expect(tab.textContent).toContain('New Codex');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(item('session-tab-cli:s-run')!.getAttribute('aria-selected')).toBe('false');
  });

  it('every CLI picked in ＋ is a tab of its own; two of the same CLI are numbered', async () => {
    const drafts = [
      { id: 'd1', cli: 'codex' as const, accountId: 'default:codex' },
      { id: 'd2', cli: 'claude' as const, accountId: 'default:claude' },
      { id: 'd3', cli: 'codex' as const, accountId: 'default:codex' },
    ];
    await mount(two(TERMINAL_ON), withView({ shown: true, activeTabId: 's-run', drafts, shownDraftId: 'd2' }));
    expect(item('session-tab-new-cli:d1')!.textContent).toContain('New Codex ①');
    expect(item('session-tab-new-cli:d2')!.textContent).toContain('New Claude Code');
    expect(item('session-tab-new-cli:d3')!.textContent).toContain('New Codex ②');
    expect(item('session-tab-new-cli:d2')!.getAttribute('aria-selected')).toBe('true');
    expect(item('session-tab-cli:s-run')).not.toBeNull();
  });

  it('the new-session tab shows again on a click, and its ✕ takes it away without ending anything', async () => {
    const showDraft = vi.fn();
    const closeDraft = vi.fn();
    const dismissEnded = vi.fn();
    const cli = withView({ shown: true, activeTabId: 's-run', drafts: [{ id: 'd1', cli: 'codex', accountId: 'default:codex' }], showDraft, closeDraft }, dismissEnded);
    await mount(two(TERMINAL_ON), cli);
    await click('session-tab-new-cli:d1');
    expect(showDraft).toHaveBeenCalledWith('d1');
    await click('session-tab-close-new-cli:d1');
    expect(closeDraft).toHaveBeenCalledWith('d1');
    expect(dismissEnded).not.toHaveBeenCalled();
    expect(cli.view!.show).not.toHaveBeenCalled();
  });

  it('an ended CLI session closes from its ✕; a running one and an external one have no ✕', async () => {
    const dismissEnded = vi.fn();
    await mount(two(TERMINAL_ON), withView({}, dismissEnded));
    expect(closeOf('cli:s-run')).toBeNull();
    await click('session-tab-close-cli:s-end');
    expect(dismissEnded).toHaveBeenCalledWith('s-end');
  });
});
