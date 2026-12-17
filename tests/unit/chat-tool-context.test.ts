import { describe, expect, it, vi } from 'vitest';
import { newSessionAllowance, type AskChoice, type ConfirmChoice } from '../../src/lib/agent/allow';
import { buildChatToolContext, type ChatToolContextInput } from '../../src/lib/agent/chat-tool-context';
import type { ActivityReporter } from '../../src/lib/activity/activity';
import type { BrowserController } from '../../src/lib/browser/actions';
import type { FolderSource } from '../../src/lib/files/store';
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
    folders: [],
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
      const folders: FolderSource[] = [];
      const vault: VaultEntry[] = [];
      const activity = {} as ActivityReporter;
      const turnSecrets = new Set<string>(['x']);
      const activeSecrets = new Set<string>(['y']);
      const conversation = {};
      const input = makeInput({ signal, folders, vault, vaultLocked: true, activity, turnSecrets, activeSecrets, conversation });

      const ctx = buildChatToolContext(input);

      expect(ctx.signal).toBe(signal);
      expect(ctx.folders).toBe(folders);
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
