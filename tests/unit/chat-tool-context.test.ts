import { describe, expect, it, vi } from 'vitest';
import { readOnlyAll } from '../../src/lib/files/rights';
import { newSessionAllowance, type AskChoice, type ConfirmChoice } from '../../src/lib/agent/allow';
import { buildChatToolContext, liveChatToolContext, type ChatRunInput, type ChatToolContextInput } from '../../src/lib/agent/chat-tool-context';
import type { ActivityReporter } from '../../src/lib/activity/activity';
import type { BrowserController } from '../../src/lib/browser/actions';
import type { ProviderConfig } from '../../src/lib/providers/types';
import { DEFAULT_SETTINGS, type Settings } from '../../src/lib/settings-store';
import type { VaultEntry } from '../../src/lib/vault/store';

vi.mock('../../src/lib/autoallow/store', () => ({
  autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) },
}));

const provider = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'p1',
  name: 'Local',
  kind: 'ollama',
  baseUrl: 'http://localhost:11434',
  model: 'm',
  ...over,
});

const settings = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, providers: [provider()], ...over });

const asking = (choice: ConfirmChoice) => vi.fn<AskChoice>(async () => choice);

function makeInput(over: Partial<ChatToolContextInput> = {}): ChatToolContextInput {
  return {
    settings: settings(),
    provider: provider(),
    browser: { tabId: 1 } as unknown as BrowserController,
    
    ask: asking('once'),
    allowance: newSessionAllowance(),
    ...over,
  };
}

describe('buildChatToolContext', () => {
  describe('vision', () => {
    it('is on when the provider has vision', () => {
      const input = makeInput({ provider: provider({ vision: true }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.vision).toBe(true);
    });

    it('is off when the provider says nothing about vision', () => {
      const input = makeInput({ provider: provider() });

      const ctx = buildChatToolContext(input);

      expect(ctx.vision).toBe(false);
    });
  });

  describe('confirm', () => {
    it('is undefined when confirmRisky is false', () => {
      const input = makeInput({ settings: settings({ confirmRisky: false }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.confirm).toBeUndefined();
    });

    it('is a function when confirmRisky is true', () => {
      const input = makeInput({ settings: settings({ confirmRisky: true }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.confirm).toBeTypeOf('function');
    });

    it('is a function when confirmRisky is not set', () => {
      const input = makeInput({ settings: { ...settings(), confirmRisky: undefined as unknown as boolean } });

      const ctx = buildChatToolContext(input);

      expect(ctx.confirm).toBeTypeOf('function');
    });

    it('asks through the given ask function', async () => {
      const ask = asking('once');
      const ctx = buildChatToolContext(makeInput({ ask }));

      const answer = await ctx.confirm?.('Send', 'click', 'example.com');

      expect(answer).toBeTruthy();
      expect(ask).toHaveBeenCalledTimes(1);
    });
  });

  describe('confirmUpload and confirmResend', () => {
    it.each([true, false])('are set when confirmRisky is %s', (confirmRisky) => {
      const input = makeInput({ settings: settings({ confirmRisky }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.confirmUpload).toBeTypeOf('function');
      expect(ctx.confirmResend).toBeTypeOf('function');
    });

    it('asks about an upload even when confirmRisky is false', async () => {
      const ask = asking('once');
      const ctx = buildChatToolContext(makeInput({ ask, settings: settings({ confirmRisky: false }) }));

      await ctx.confirmUpload?.('photo.png', 'example.com');

      expect(ask).toHaveBeenCalledWith('photo.png', 'upload');
    });

    it('refuses an upload the user denies', async () => {
      const ctx = buildChatToolContext(makeInput({ ask: asking('deny') }));

      const answer = await ctx.confirmUpload?.('photo.png', 'example.com');

      expect(answer).toMatchObject({ ok: false });
    });
  });

  describe('confirmEval', () => {
    it.each<ConfirmChoice>(['once', 'session', 'rule'])('resolves true when the user answers %s', async (choice) => {
      const ask = asking(choice);
      const ctx = buildChatToolContext(makeInput({ ask }));

      const allowed = await ctx.confirmEval?.('document.title');

      expect(allowed).toBe(true);
      expect(ask).toHaveBeenCalledWith('document.title', 'eval');
    });

    it('resolves false when the user answers deny', async () => {
      const ctx = buildChatToolContext(makeInput({ ask: asking('deny') }));

      const allowed = await ctx.confirmEval?.('document.title');

      expect(allowed).toBe(false);
    });
  });

  describe('settings', () => {
    it('takes resend limits from settings', () => {
      const input = makeInput({ settings: settings({ resendPerSecond: 3, resendCap: 7 }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.resendLimits).toEqual({ perSecond: 3, cap: 7 });
    });

    it('takes the page detail from settings', () => {
      const input = makeInput({ settings: settings({ pageDetail: 'compact' }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.pageDetail).toBe('compact');
    });

    it('takes the tool groups from settings', () => {
      const toolGroups = { qa: true, dev: false };
      const input = makeInput({ settings: settings({ toolGroups }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.toolGroups).toBe(toolGroups);
    });

    it('turns web search off when a site limit is on', () => {
      const input = makeInput({ settings: settings({ siteLimit: { enabled: true, allow: 'example.com', block: '' } }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.sites).toBeDefined();
      expect(ctx.web).toBeUndefined();
    });

    it('lists the sites whose requests are shown unmasked', () => {
      const input = makeInput({ settings: settings({ rawRequestSites: 'a.example.com\nb.example.com' }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.rawRequestSites).toEqual(['a.example.com', 'b.example.com']);
    });

    it('reads with the run\'s own connection when the reader is "same"', () => {
      const run = provider({ id: 'served', model: 'loaded' });
      const input = makeInput({ provider: run, settings: settings({ readerModel: 'same' }) });

      const ctx = buildChatToolContext(input);

      expect(ctx.reader?.provider).toBe(run);
    });
  });

  describe('values passed in', () => {
    it('appear unchanged on the result', () => {
      const signal = new AbortController().signal;
      const folderRights = readOnlyAll(() => []);
      const vault: VaultEntry[] = [];
      const activity = {} as ActivityReporter;
      const turnSecrets = new Set<string>(['x']);
      const activeSecrets = new Set<string>(['y']);
      const conversation = {};
      const input = makeInput({ signal, folderRights, vault, vaultLocked: true, activity, turnSecrets, activeSecrets, conversation });

      const ctx = buildChatToolContext(input);

      expect(ctx.signal).toBe(signal);
      expect(ctx.folderRights).toBe(folderRights);
      expect(ctx.vault).toBe(vault);
      expect(ctx.vaultLocked).toBe(true);
      expect(ctx.activity).toBe(activity);
      expect(ctx.turnSecrets).toBe(turnSecrets);
      expect(ctx.activeSecrets).toBe(activeSecrets);
      expect(ctx.conversation).toBe(conversation);
      expect(ctx.browser).toBe(input.browser);
    });

    it('does not change the input', () => {
      const input = makeInput();
      const before = { ...input };

      buildChatToolContext(input);

      expect(input).toEqual(before);
    });
  });
});

describe('liveChatToolContext', () => {
  const runInput = (over: Partial<ChatRunInput> = {}): ChatRunInput => {
    const { settings: _s, ...rest } = makeInput();
    return { ...rest, ...over };
  };
  const SITE_LIMIT = { enabled: true, allow: 'example.com', block: '' };

  it('starts with the settings and vault state the run began with', () => {
    const live = liveChatToolContext(runInput(), { settings: settings({ toolGroups: { qa: true } }), vaultLocked: true }, { settings: async () => settings(), vault: async () => ({}) });

    expect(live.ctx.toolGroups).toEqual({ qa: true });
    expect(live.ctx.vaultLocked).toBe(true);
    expect(live.ctx.livePolicy).toBeTypeOf('function');
  });

  it('refreshes from the latest saved settings and vault state, keeping the run\'s connection', async () => {
    const run = provider({ id: 'served', model: 'loaded', vision: true });
    const latest = settings({ siteLimit: SITE_LIMIT, toolGroups: { dev: true }, providers: [provider({ vision: false })] });
    const live = liveChatToolContext(runInput({ provider: run }), { settings: settings() }, { settings: async () => latest, vault: async () => ({ vaultLocked: true }) });

    const next = await live.refresh(live.ctx);

    expect(next).not.toBe(live.ctx);
    expect(next.sites).toBeDefined();
    expect(next.toolGroups).toEqual({ dev: true });
    expect(next.vaultLocked).toBe(true);
    expect(next.vision).toBe(true);
    expect(next.livePolicy).toBeTypeOf('function');
    expect(live.ctx.sites).toBeUndefined();
  });

  it('takes the browser from the tab scope\'s current tab at each refresh', async () => {
    const first = { tabId: 1 } as unknown as BrowserController;
    const second = { tabId: 2 } as unknown as BrowserController;
    let current = first;
    const tabs = { browser: () => current } as unknown as ChatRunInput['tabs'];
    const live = liveChatToolContext(runInput({ tabs }), { settings: settings() }, { settings: async () => settings(), vault: async () => ({}) });
    current = second;

    const next = await live.refresh(live.ctx);

    expect(live.ctx.browser).toBe(first);
    expect(next.browser).toBe(second);
  });

  it('falls back to the last refreshed context, not the first one or the one passed in, when the settings cannot be read', async () => {
    let fail = false;
    const read = { settings: async () => (fail ? Promise.reject(new Error('storage')) : settings({ siteLimit: SITE_LIMIT })), vault: async () => ({}) };
    const live = liveChatToolContext(runInput(), { settings: settings() }, read);
    const refreshed = await live.refresh(live.ctx);
    fail = true;

    const next = await live.refresh(live.ctx);

    expect(next).toBe(refreshed);
    expect(next.sites).toBeDefined();
  });

  it('falls back to the context passed in before any refresh succeeded', async () => {
    const live = liveChatToolContext(runInput(), { settings: settings() }, { settings: async () => Promise.reject(new Error('storage')), vault: async () => ({}) });

    const next = await live.refresh(live.ctx);

    expect(next).toBe(live.ctx);
  });

  it('gives a live policy from the latest settings and vault state', async () => {
    let latest = settings({ confirmRisky: false });
    const live = liveChatToolContext(runInput(), { settings: latest }, { settings: async () => latest, vault: async () => ({ vaultLocked: true }) });
    latest = settings({ confirmRisky: true, siteLimit: SITE_LIMIT, toolGroups: { qa: true } });

    const policy = await live.ctx.livePolicy!();

    expect(policy.confirm).toBeTypeOf('function');
    expect(policy.sites).toBeDefined();
    expect(policy.toolGroups).toEqual({ qa: true });
    expect(policy.vaultLocked).toBe(true);
    expect(live.ctx.confirm).toBeUndefined();
  });
});

describe('a forced risky-click question (an assistant terminal, a panel CLI session: workspaces §8)', () => {
  it('asks with confirmRisky off while the force is on, and records the press through the given hook', async () => {
    const ask = asking('once');
    const record = vi.fn();
    const ctx = buildChatToolContext(makeInput({ ask, settings: settings({ confirmRisky: false }), forceConfirm: () => true, autoAllowHook: { by: 'Codex (delegate_task)', check: async () => ({ allow: false, reason: 'off' }) as never, record } }));

    expect(await ctx.confirm?.('Delete', 'click', 'example.com')).toBeTruthy();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ decision: 'approved', kind: 'click' }));
  });

  it('follows the setting when the force is off, and counts a check that throws as forced', () => {
    expect(buildChatToolContext(makeInput({ settings: settings({ confirmRisky: false }), forceConfirm: () => false })).confirm).toBeUndefined();
    expect(buildChatToolContext(makeInput({ settings: settings({ confirmRisky: false }), forceConfirm: () => { throw new Error('no terminal'); } })).confirm).toBeTypeOf('function');
  });

  it('is read again before each action: a force that comes on mid-run asks the next action', async () => {
    let force = false;
    const off = settings({ confirmRisky: false });
    const { settings: _s, ...rest } = makeInput();
    const live = liveChatToolContext({ ...rest, forceConfirm: () => force }, { settings: off }, { settings: async () => off, vault: async () => ({}) });
    expect(live.ctx.confirm).toBeUndefined();
    expect((await live.ctx.livePolicy!()).confirm).toBeUndefined();

    force = true;

    expect((await live.ctx.livePolicy!()).confirm).toBeTypeOf('function');
  });
});
