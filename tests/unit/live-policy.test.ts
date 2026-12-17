import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatResult, LLMClient, ToolDef } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import { makeSitePolicy } from '../../src/lib/agent/sites';

// The user's rules read again while a run goes on: before each model call (runAgent's refresh) and
// right before each action and each step of run_steps (the context's livePolicy).

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: 'https://example.com/' }),
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});

const { runAgent } = await import('../../src/lib/agent/agent');
const { executeTool } = await import('../../src/lib/agent/tools');
type ToolContext = import('../../src/lib/agent/tools').ToolContext;
type LivePolicy = import('../../src/lib/agent/tools').LivePolicy;
type AgentEvent = import('../../src/lib/agent/agent').AgentEvent;

setLang('en');

const POLICY = makeSitePolicy('example.com', '')!;
const QA_ONLY = ['check_links', 'check_accessibility', 'get_console'];

/** A model that answers with the given replies in order and records the tools and system message of every call. */
function recordingModel(replies: ChatResult[], onCall: (n: number) => void = () => {}) {
  const calls: { tools: string[]; system: string }[] = [];
  const client: LLMClient = {
    async listModels() {
      return [];
    },
    async chat(messages: ChatMessage[], tools: ToolDef[]) {
      calls.push({ tools: tools.map((d) => d.name), system: messages[0]?.role === 'system' ? messages[0].content : '' });
      onCall(calls.length);
      const next = replies.shift();
      if (!next) throw new Error('no more replies');
      return next;
    },
  };
  return { client, calls };
}

/** A tab on example.com that records every page call that reaches it. */
function fakePage() {
  const calls: string[] = [];
  const page = new Proxy(
    { tabId: 1 },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        if (prop === 'then') return undefined;
        return async () => {
          calls.push(String(prop));
          if (prop === 'snapshotText') return '<page_snapshot>\nURL: https://example.com/\n</page_snapshot>';
          if (prop === 'tab') return { id: 1, url: 'https://example.com/' };
          return '';
        };
      },
    },
  );
  return { page, calls };
}

const toolCall = (name: string, args: Record<string, unknown> = {}): ChatResult => ({ content: '', toolCalls: [{ id: name, name, arguments: args }] });
const answer: ChatResult = { content: 'Done.', toolCalls: [] };

async function runWith(client: LLMClient, ctx: ToolContext, refresh?: (c: ToolContext) => Promise<ToolContext>) {
  const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
  const events: AgentEvent[] = [];
  await runAgent({ client, ctx, history, stream: false, refresh, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  return { history, events };
}

describe('runAgent with refresh', () => {
  it('drops the tools of a group turned off between two model calls', async () => {
    let groups = { qa: true };
    const { client, calls } = recordingModel([toolCall('scroll', { direction: 'down' }), answer], (n) => {
      if (n === 1) groups = { qa: false };
    });
    const { page } = fakePage();
    const start: ToolContext = { browser: page as never, folders: [], vision: false, toolGroups: groups };

    await runWith(client, start, async (c) => ({ ...c, toolGroups: groups }));

    expect(calls[0].tools).toEqual(expect.arrayContaining(QA_ONLY));
    for (const name of QA_ONLY) expect(calls[1].tools).not.toContain(name);
  });

  it('tells which tool names were added and removed', async () => {
    let groups: { qa: boolean; dev: boolean } = { qa: true, dev: false };
    const { client, calls } = recordingModel([toolCall('scroll', { direction: 'down' }), answer], (n) => {
      if (n === 1) groups = { qa: false, dev: true };
    });
    const { page } = fakePage();
    const start: ToolContext = { browser: page as never, folders: [], vision: false, toolGroups: groups };

    const { events } = await runWith(client, start, async (c) => ({ ...c, toolGroups: groups }));

    const changed = events.filter((e) => e.type === 'tools-changed');
    expect(changed).toHaveLength(1);
    const expectedRemoved = calls[0].tools.filter((n) => !calls[1].tools.includes(n));
    expect(changed[0]).toEqual({ type: 'tools-changed', added: ['evaluate_js'], removed: expectedRemoved });
    expect(expectedRemoved).toEqual(expect.arrayContaining(QA_ONLY));
  });

  it('emits no tools-changed event when the offered tools stay the same', async () => {
    const { client } = recordingModel([toolCall('scroll', { direction: 'down' }), answer]);
    const { page } = fakePage();
    const start: ToolContext = { browser: page as never, folders: [], vision: false };

    const { events } = await runWith(client, start, async (c) => ({ ...c }));

    expect(events.some((e) => e.type === 'tools-changed')).toBe(false);
  });

  it('writes a site limit turned on mid-run into the next system message and holds that step\'s tool calls to it', async () => {
    let sites: ToolContext['sites'];
    const { client, calls } = recordingModel([toolCall('scroll', { direction: 'down' }), toolCall('navigate', { url: 'https://other.test/' }), answer], (n) => {
      if (n === 1) sites = POLICY;
    });
    const { page, calls: pageCalls } = fakePage();
    const start: ToolContext = { browser: page as never, folders: [], vision: false };

    const { history } = await runWith(client, start, async (c) => ({ ...c, sites }));

    expect(calls[0].system).not.toMatch(/Site limit/);
    expect(calls[1].system).toMatch(/Site limit/);
    const navResult = history.find((m) => m.role === 'tool' && m.name === 'navigate');
    expect(navResult?.content).toMatch(/^Not opened/);
    expect(pageCalls).not.toContain('navigate');
  });

  it('does not change the context the run started with', async () => {
    const { client } = recordingModel([toolCall('scroll', { direction: 'down' }), answer]);
    const { page } = fakePage();
    const toolGroups = { qa: true };
    const start: ToolContext = { browser: page as never, folders: [], vision: false, toolGroups };

    await runWith(client, start, async (c) => ({ ...c, toolGroups: { qa: false }, sites: POLICY }));

    expect(Object.keys(start)).toEqual(['browser', 'folders', 'vision', 'toolGroups']);
    expect(start.browser).toBe(page);
    expect(start.toolGroups).toBe(toolGroups);
    expect(toolGroups).toEqual({ qa: true });
  });

  it('without refresh, gives every model call the same tools and system message and emits no tools-changed', async () => {
    const { client, calls } = recordingModel([toolCall('scroll', { direction: 'down' }), answer]);
    const { page } = fakePage();
    const start: ToolContext = { browser: page as never, folders: [], vision: false, toolGroups: { qa: true } };

    const { events } = await runWith(client, start);

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(events.some((e) => e.type === 'tools-changed')).toBe(false);
  });
});

describe('runAgent with refresh, after a pause', () => {
  it('reads the page after the user resumes under the rules refreshed during the pause', async () => {
    let detail: ToolContext['pageDetail'] = 'compact';
    let waits = 0;
    // Before the tool call: not paused. After the step: paused, and the user changes the page detail meanwhile.
    const waitIfPaused = async () => {
      waits += 1;
      if (waits === 1) return null;
      detail = 'full';
      return { resumed: true };
    };
    const snapshots: unknown[] = [];
    const { page } = fakePage();
    const browser = new Proxy(page, {
      get(target, prop, receiver) {
        if (prop === 'snapshotText') return async (d: unknown) => (snapshots.push(d), '<page_snapshot>\nURL: https://example.com/\n</page_snapshot>');
        return Reflect.get(target, prop, receiver);
      },
    });
    const { client } = recordingModel([toolCall('scroll', { direction: 'down' }), answer]);
    const start: ToolContext = { browser: browser as never, folders: [], vision: false, pageDetail: detail };
    const history: ChatMessage[] = [{ role: 'user', content: 'go' }];

    await runAgent({ client, ctx: start, history, stream: false, waitIfPaused, refresh: async (c) => ({ ...c, pageDetail: detail }), signal: new AbortController().signal, onEvent: () => {} });

    expect(snapshots).toEqual(['full']);
    expect(history.some((m) => m.role === 'tool' && m.content.includes('[User paused and resumed]'))).toBe(true);
  });
});

/** A tab on example.com whose address follows navigate and back; records every action that reaches it. */
function fakeBrowser(names: Record<number, string> = {}) {
  const calls: string[] = [];
  let url = 'https://example.com/';
  const b = {
    tabId: 7,
    lastTarget: undefined as unknown,
    lastDropTarget: undefined,
    tab: async () => ({ id: 7, url, title: 'Example' }),
    secretFieldNear: async () => false,
    describe: async (ref: number) => (names[ref] != null ? { role: 'button', name: names[ref], tag: 'button' } : undefined),
    submitLabel: async () => '',
    navTarget: async () => '',
    pressInfo: async () => ({ kind: 'control' as const }),
    click: vi.fn(async (ref: number) => {
      calls.push(`click ${ref}`);
      return `Clicked [${ref}]`;
    }),
    navigate: vi.fn(async (u: string) => {
      calls.push(`navigate ${u}`);
      url = u;
      return `Navigated to ${u}`;
    }),
    back: vi.fn(async () => {
      calls.push('back');
      url = 'https://example.com/';
      return 'Went back';
    }),
    evaluateJs: vi.fn(async () => '1'),
    snapshotText: async () => `<page_snapshot>\nURL: ${url}\n</page_snapshot>`,
    screenshot: async () => '',
    settle: async () => {},
  };
  return { b, calls };
}

const ctxFor = (b: unknown, extra: Partial<ToolContext> = {}): ToolContext => ({ browser: b as never, folders: [], vision: false, ...extra });
const liveOf = (policy: LivePolicy) => vi.fn(async () => policy);

describe('an action checks the live policy right before it acts', () => {
  it('refuses navigation to another site when the site limit was turned on mid-run', async () => {
    const { b, calls } = fakeBrowser();
    const ctx = ctxFor(b, { livePolicy: liveOf({ sites: POLICY }) });

    const r = await executeTool('navigate', { url: 'https://other.test/' }, ctx);

    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^Not opened/);
    expect(calls).toEqual([]);
  });

  it('completes a navigation to another site, without a stop, when the site limit was turned off mid-run', async () => {
    const { b, calls } = fakeBrowser();
    const ctx = ctxFor(b, { sites: POLICY, livePolicy: liveOf({ sites: undefined }) });

    const r = await executeTool('navigate', { url: 'https://other.test/' }, ctx);

    expect(r.error).toBeFalsy();
    expect(r.fatal).toBeFalsy();
    expect(r.text).toContain('URL: https://other.test/');
    expect(calls).toEqual(['navigate https://other.test/']);
  });

  it('stops on an off-site page when the site limit was turned on during the action', async () => {
    const { b, calls } = fakeBrowser();
    let policy: LivePolicy = {};
    b.navigate.mockImplementation(async (u: string) => {
      calls.push(`navigate ${u}`);
      policy = { sites: POLICY };
      return `Navigated to ${u}`;
    });
    b.tab = async () => ({ id: 7, url: calls.includes('back') ? 'https://example.com/' : 'https://other.test/', title: 'Other' });
    const ctx = ctxFor(b, { livePolicy: vi.fn(async () => policy) });

    const r = await executeTool('navigate', { url: 'https://other.test/' }, ctx);

    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the page went to https:\/\/other\.test\//);
    expect(calls).toEqual(['navigate https://other.test/', 'back']);
  });

  it('refuses open_tab to another site when the site limit was turned on mid-run', async () => {
    const { b } = fakeBrowser();
    const open = vi.fn(async () => 99);
    const ctx = ctxFor(b, { tabs: { open } as never, livePolicy: liveOf({ sites: POLICY }) });

    const r = await executeTool('open_tab', { url: 'https://other.test/' }, ctx);

    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^Not opened/);
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses a tool whose group was turned off mid-run', async () => {
    const { b } = fakeBrowser();
    const confirmEval = vi.fn(async () => true);
    const ctx = ctxFor(b, { toolGroups: { dev: true }, confirmEval, livePolicy: liveOf({ toolGroups: { dev: false } }) });

    const r = await executeTool('evaluate_js', { expression: '1' }, ctx);

    expect(r.error).toBe(true);
    expect(r.text).toMatch(/evaluate_js is turned off/);
    expect(confirmEval).not.toHaveBeenCalled();
    expect(b.evaluateJs).not.toHaveBeenCalled();
  });

  it('asks before evaluate_js when risky-action questions were turned on mid-run', async () => {
    const { b } = fakeBrowser();
    const confirm = vi.fn(async () => false);
    const ctx = ctxFor(b, { toolGroups: { dev: true }, livePolicy: liveOf({ toolGroups: { dev: true }, confirm }) });

    const r = await executeTool('evaluate_js', { expression: 'document.title' }, ctx);

    expect(confirm).toHaveBeenCalledWith('document.title', 'eval');
    expect(r.declined).toBe(true);
    expect(b.evaluateJs).not.toHaveBeenCalled();
  });

  it('asks about a risky click when risky-click questions were turned on mid-run', async () => {
    const { b, calls } = fakeBrowser({ 1: 'Delete account' });
    const confirm = vi.fn(async () => false);
    const ctx = ctxFor(b, { livePolicy: liveOf({ confirm }) });

    const r = await executeTool('click', { ref: 1 }, ctx);

    expect(confirm).toHaveBeenCalledWith('Delete account', 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('keeps the run\'s own rules when the live policy cannot be read', async () => {
    const { b, calls } = fakeBrowser();
    const ctx = ctxFor(b, { sites: POLICY, livePolicy: vi.fn(async () => Promise.reject(new Error('storage gone'))) });

    const r = await executeTool('navigate', { url: 'https://other.test/' }, ctx);

    expect(r.text).toMatch(/^Not opened/);
    expect(calls).toEqual([]);
  });
});

describe('a vault locked mid-run', () => {
  const vault = [{ key: 'login', label: 'Example login', value: 'pw-123', kind: 'secret' as const, origins: ['https://example.com'] }];

  it('shows the saved-value hints while the vault stays open', async () => {
    const { b } = fakeBrowser();
    const ctx = ctxFor(b, { vault, livePolicy: liveOf({ vaultLocked: false, vault }) });

    const r = await executeTool('get_page', {}, ctx);

    expect(r.text).toMatch(/Saved values available for this site/);
  });

  it('gives no saved-value hints once the vault was locked', async () => {
    const { b } = fakeBrowser();
    const ctx = ctxFor(b, { vault, livePolicy: liveOf({ vaultLocked: true }) });

    const r = await executeTool('get_page', {}, ctx);

    expect(r.text).not.toMatch(/Saved values available/);
    expect(r.text).not.toContain('login');
  });
});

describe('each step of run_steps checks the live policy', () => {
  it('asks about a later step once risky-click questions were turned on after an earlier step', async () => {
    const { b, calls } = fakeBrowser({ 1: 'Next', 2: 'Delete account' });
    const confirm = vi.fn(async () => false);
    let policy: LivePolicy = {};
    b.click.mockImplementation(async (ref: number) => {
      calls.push(`click ${ref}`);
      policy = { confirm };
      return `Clicked [${ref}]`;
    });
    const livePolicy = vi.fn(async () => policy);
    const ctx = ctxFor(b, { livePolicy });

    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }] }, ctx);

    // Read at the start of the call, before each of the two steps, and before the page is read back.
    expect(livePolicy).toHaveBeenCalledTimes(4);
    expect(confirm).toHaveBeenCalledWith('Delete account', 'click', 'https://example.com', expect.objectContaining({ step: 'step 2 of 2 of run_steps' }));
    expect(r.declined).toBe(true);
    expect(calls).toEqual(['click 1']);
  });

  it('stops on an off-site page after the steps when the site limit was turned on during them', async () => {
    const { b, calls } = fakeBrowser({ 1: 'Next' });
    let policy: LivePolicy = {};
    let url = 'https://example.com/';
    b.click.mockImplementation(async (ref: number) => {
      calls.push(`click ${ref}`);
      url = 'https://other.test/';
      policy = { sites: POLICY };
      return `Clicked [${ref}]`;
    });
    b.back.mockImplementation(async () => {
      calls.push('back');
      url = 'https://example.com/';
      return 'Went back';
    });
    b.tab = async () => ({ id: 7, url, title: 'Page' });
    const ctx = ctxFor(b, { livePolicy: vi.fn(async () => policy) });

    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }] }, ctx);

    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/Stopped: the page went to https:\/\/other\.test\//);
    expect(calls).toEqual(['click 1', 'back']);
  });
});

/** A tab whose snapshot shows `text`, hides what the given mask hides, and records the raw sites it was asked with. */
function pageShowing(text: string) {
  const { b } = fakeBrowser();
  const rawSites: (string[] | undefined)[] = [];
  const snapshotText = vi.fn(async (_detail: unknown, raw?: string[], mask?: (s: string) => string) => {
    rawSites.push(raw);
    const snap = `<page_snapshot>\nURL: https://example.com/\n${text}\n</page_snapshot>`;
    return mask ? mask(snap) : snap;
  });
  return { b: { ...b, snapshotText }, rawSites };
}

describe('raw-request sites follow the live policy', () => {
  it('masks again on the next tool call once the site was removed from the raw-request sites', async () => {
    const { b, rawSites } = pageShowing('token');
    let sites: string[] = ['example.com'];
    const ctx = ctxFor(b, { rawRequestSites: ['example.com'], livePolicy: vi.fn(async () => ({ rawRequestSites: sites })) });
    await executeTool('get_page', {}, ctx);

    sites = [];
    await executeTool('get_page', {}, ctx);

    expect(rawSites).toEqual([['example.com'], []]);
  });
});

describe('a failed vault read', () => {
  const vault = [{ key: 'login', label: 'Example login', value: 'pw-123', kind: 'secret' as const, origins: ['https://example.com'] }];

  it('gives the call no vault entries, not the run\'s old ones', async () => {
    const { b } = fakeBrowser();
    const ctx = ctxFor(b, { vault, livePolicy: liveOf({ vault: undefined, vaultLocked: false }) });

    const r = await executeTool('get_page', {}, ctx);

    expect(r.text).not.toMatch(/Saved values available/);
  });
});

describe('masking after the vault locks mid-run', () => {
  const entry = { key: 'login', label: 'Example login', value: 'pw-123', kind: 'secret' as const, origins: ['https://example.com'] };

  it('still masks a vault value on the page in the next snapshot and tool output', async () => {
    const { liveChatToolContext } = await import('../../src/lib/agent/chat-tool-context');
    const { DEFAULT_SETTINGS } = await import('../../src/lib/settings-store');
    const { b } = pageShowing('Password is pw-123');
    let vaultState: { vault?: (typeof entry)[]; vaultLocked?: boolean } = { vault: [entry] };
    const { ctx, refresh } = liveChatToolContext(
      { browser: b as never, folders: [], ask: async () => 'deny', allowance: { allowed: new Set() } as never, provider: { id: 'p', name: 'P', kind: 'ollama', baseUrl: 'http://x', model: 'm' } },
      { settings: DEFAULT_SETTINGS, vault: [entry] },
      { settings: async () => DEFAULT_SETTINGS, vault: async () => vaultState },
    );
    vaultState = { vaultLocked: true };
    const afterLock = await refresh(ctx);

    const r = await executeTool('get_page', {}, afterLock);

    expect(afterLock.vault).toBeUndefined();
    expect(r.text).toContain('Password is');
    expect(r.text).not.toContain('pw-123');
  });
});
