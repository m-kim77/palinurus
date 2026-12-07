// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getVaultStatus,
  loadVaultEntries,
  lockVault,
  originMatches,
  rewriteVaultRefsForPrompt,
  saveVaultEntries,
  sessionActiveSecrets,
  setupVault,
  unlockVault,
  VAULT_SESSION_KEY,
  VAULT_STORAGE_KEY,
  vaultHintsForUrl,
  vaultKeyToEnvVar,
  type VaultEntry,
} from '../../src/lib/vault/store';
import { maskDomSecrets, restoreDomSecrets } from '../../src/lib/browser/injected';
import { stepToCode } from '../../src/lib/agent/steps';

const localMem = new Map<string, unknown>();
const sessionMem = new Map<string, unknown>();

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({})),
  },
  tabs: { onCreated: { addListener: () => {} } },
  storage: {
    local: {
      get: vi.fn(async (k: string) => (localMem.has(k) ? { [k]: localMem.get(k) } : {})),
      set: vi.fn(async (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) localMem.set(k, structuredClone(v));
      }),
      remove: vi.fn(async (k: string) => localMem.delete(k)),
    },
    session: {
      get: vi.fn(async (k: string) => (sessionMem.has(k) ? { [k]: sessionMem.get(k) } : {})),
      set: vi.fn(async (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) sessionMem.set(k, structuredClone(v));
      }),
      remove: vi.fn(async (k: string) => sessionMem.delete(k)),
    },
  },
});

const { executeTool } = await import('../../src/lib/agent/tools');
const { consoleLog } = await import('../../src/lib/browser/console');
const { networkLog } = await import('../../src/lib/browser/network');

beforeEach(() => {
  localMem.clear();
  sessionMem.clear();
  sessionActiveSecrets.clear();
  consoleLog.clear();
  networkLog.clear();
});

describe('encrypted vault storage', () => {
  it('encrypts/decrypts roundtrip, keeps unlocked key in session only, rejects wrong passphrase & locked state', async () => {
    expect(await getVaultStatus()).toBe('empty');
    expect(await loadVaultEntries()).toBeNull();

    await setupVault('my-strong-passphrase');
    expect(await getVaultStatus()).toBe('unlocked');
    expect(sessionMem.has(VAULT_SESSION_KEY)).toBe(true);
    expect(localMem.has(VAULT_STORAGE_KEY)).toBe(true);

    const sample: VaultEntry[] = [
      { key: 'naver-pw', label: 'Naver PW', value: 'SuperSecret!99', kind: 'secret', origins: ['https://nid.naver.com'] },
      { key: 'work_email', label: 'Work Email', value: 'me@example.com', kind: 'snippet', origins: ['https://example.com'] },
    ];
    await saveVaultEntries(sample);

    // Raw ciphertext in local storage must NEVER contain plaintext secret
    expect(JSON.stringify(localMem.get(VAULT_STORAGE_KEY))).not.toContain('SuperSecret!99');

    // Lock clears session key and prevents reading/writing
    await lockVault();
    expect(await getVaultStatus()).toBe('locked');
    expect(sessionMem.has(VAULT_SESSION_KEY)).toBe(false);
    expect(await loadVaultEntries()).toBeNull();
    await expect(saveVaultEntries(sample)).rejects.toThrow(/locked/i);

    // Wrong passphrase fails
    await expect(unlockVault('wrong-pass')).rejects.toThrow(/Incorrect passphrase/);
    expect(await getVaultStatus()).toBe('locked');

    // Right passphrase restores exact entries
    const unlocked = await unlockVault('my-strong-passphrase');
    expect(unlocked).toEqual(sample);
    expect(await getVaultStatus()).toBe('unlocked');
  });

  it('strictly matches origins (rejecting opaque "null") and only exposes key/label metadata in hints', () => {
    expect(originMatches('https://nid.naver.com', ['https://nid.naver.com'])).toBe(true);
    expect(originMatches('https://evil.naver.com', ['https://nid.naver.com'])).toBe(false);
    expect(originMatches('http://nid.naver.com', ['https://nid.naver.com'])).toBe(false);
    expect(originMatches('null', ['https://null', 'https://nid.naver.com'])).toBe(false);
    expect(originMatches('about:blank', ['https://nid.naver.com'])).toBe(false);

    const entries: VaultEntry[] = [
      { key: 'site_pw', label: 'Login PW', value: 'TopSecret123', kind: 'secret', origins: ['https://app.example.com'] },
    ];
    const hint = vaultHintsForUrl(entries, 'https://app.example.com/login');
    expect(hint).toContain('site_pw');
    expect(hint).toContain('Login PW');
    expect(hint).not.toContain('TopSecret123');
    expect(vaultHintsForUrl(entries, 'https://other.example.com/login')).toBe('');
  });

  it('rewrites {{vault:key}} for automation prompts without revealing secrets, and maps keys to env vars', () => {
    const entries: VaultEntry[] = [
      { key: 'naver-pw', label: 'PW', value: 'HiddenPass99', kind: 'secret', origins: ['https://nid.naver.com'] },
      { key: 'user_email', label: 'Email', value: 'qa@example.com', kind: 'snippet', origins: ['https://nid.naver.com'] },
    ];
    const prompt = rewriteVaultRefsForPrompt('이메일에 {{vault:user_email}}, 비밀번호에 {{vault:naver-pw}} 입력', entries, 'https://nid.naver.com/login');
    expect(prompt).toContain('qa@example.com');
    expect(prompt).toContain('fill_saved');
    expect(prompt).toContain('naver-pw');
    expect(prompt).not.toContain('HiddenPass99');
    // Snippet on mismatched origin is NOT inlined
    const otherPrompt = rewriteVaultRefsForPrompt('이메일 {{vault:user_email}}', entries, 'https://other.example.com/');
    expect(otherPrompt).not.toContain('qa@example.com');

    expect(vaultKeyToEnvVar('naver-pw')).toBe('NAVER_PW');
    expect(
      stepToCode({ action: 'type', target: { role: 'textbox', name: 'Password', tag: 'input' }, secret: true, secretKey: 'naver-pw' }),
    ).toContain('process.env.NAVER_PW');
  });
});

describe('fill_saved tool enforcement and downstream secret masking', () => {
  const vault: VaultEntry[] = [
    { key: 'app_pw', label: 'App PW', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
    { key: 'app_id', label: 'App ID', value: 'alice@example.com', kind: 'snippet', origins: ['https://app.example.com'] },
  ];

  function makeBrowser(origin: string, inputType: string, echoed = false) {
    const typed: string[] = [];
    const b = {
      tabId: 5,
      lastTarget: { role: 'textbox', name: 'Password', tag: 'input', inputType },
      tab: async () => ({ id: 5, url: `${origin}/login` }),
      refOriginInfo: async () => ({ ok: true, origin, inputType, tag: 'input' }),
      type: async (_ref: number, text: string) => {
        typed.push(text);
        return `Typed "${text}"`;
      },
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({
        url: `${origin}/login`,
        title: 'Login',
        scrollY: 0,
        scrollHeight: 600,
        viewportHeight: 600,
        viewportWidth: 800,
        elements: [],
        omitted: 0,
        text: echoed ? 'Echoed: MyUltraSecret77' : 'Logged in',
        textTruncated: false,
      }),
      fullText: async () => ({ text: 'Body contains MyUltraSecret77', total: 29 }),
      screenshot: async () => 'data:image/jpeg;base64,OK',
    } as any;
    return { b, typed };
  }

  it('refuses when vault is locked, origin mismatches, or secret targets a non-password field', async () => {
    const { b, typed } = makeBrowser('https://phishing.example.com', 'password');
    const locked = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false });
    expect(locked.error).toBe(true);
    expect(locked.text).toMatch(/locked|empty/i);

    const wrongOrigin = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, vault });
    expect(wrongOrigin.error).toBe(true);
    expect(wrongOrigin.text).toMatch(/not available for origin/i);
    expect(typed).toEqual([]);

    const { b: textField, typed: typed2 } = makeBrowser('https://app.example.com', 'text');
    const nonPw = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: textField, folders: [], vision: false, vault });
    expect(nonPw.error).toBe(true);
    expect(nonPw.text).toMatch(/password field/i);
    expect(typed2).toEqual([]);
  });

  it('fills secret into password field on matching origin and masks it across snapshots, page text, console and network', async () => {
    const { b, typed } = makeBrowser('https://app.example.com', 'password', true);
    const activeSecrets = new Set<string>();
    const ctx = { browser: b, folders: [], vision: false, vault, activeSecrets, toolGroups: { qa: true } };

    const res = await executeTool('fill_saved', { ref: 2, key: 'app_pw' }, ctx);
    expect(res.error).toBeFalsy();
    expect(typed).toEqual(['MyUltraSecret77']);
    expect(res.text).toContain('value hidden');
    expect(res.text).not.toContain('MyUltraSecret77');
    expect(res.step?.secret).toBe(true);
    expect(res.step?.secretKey).toBe('app_pw');
    expect(activeSecrets.has('MyUltraSecret77')).toBe(true);

    // Downstream get_page_text must mask the secret
    const pageText = await executeTool('get_page_text', {}, ctx);
    expect(pageText.text).not.toContain('MyUltraSecret77');
    expect(pageText.text).toContain('••••');

    // Downstream get_console must mask the secret
    consoleLog.entries.push({ id: 1, tabId: 5, at: Date.now(), level: 'error', source: 'console', text: 'Failed login MyUltraSecret77' });
    const con = await executeTool('get_console', {}, ctx);
    expect(con.text).not.toContain('MyUltraSecret77');
    expect(con.text).toContain('••••');

    // Downstream inspect_request must mask both raw and URL-encoded secrets
    networkLog.entries.push({
      key: '5:r1',
      tabId: 5,
      requestId: 'r1',
      startedAt: Date.now(),
      method: 'POST',
      url: 'https://app.example.com/api/login',
      resourceType: 'Fetch',
      requestHeaders: {},
      postData: 'pw=MyUltraSecret%2177&raw=MyUltraSecret77',
      status: 200,
      responseBody: '{"echo":"MyUltraSecret77"}',
    });
    activeSecrets.add('MyUltraSecret!77');
    const req = await executeTool('inspect_request', { query: '/api/login' }, ctx);
    expect(req.text).not.toContain('MyUltraSecret77');
    expect(req.text).not.toContain('MyUltraSecret%2177');
    expect(req.text).toContain('••••');

    // Downstream evaluate_js must also mask secrets (even from another session without activeSecrets)
    b.evaluateJs = async () => 'leaked MyUltraSecret77';
    const evalOut = await executeTool('evaluate_js', { expression: '1' }, {
      browser: b,
      folders: [],
      vision: false,
      toolGroups: { dev: true },
      confirmEval: async () => true,
    });
    expect(evalOut.text).not.toContain('MyUltraSecret77');
    expect(evalOut.text).toContain('••••');
  });

  it('maskDomSecrets redacts light DOM, inputs and open Shadow DOM (longest-first) and restores cleanly', () => {
    document.body.innerHTML = `<p id="p">pw=SecretLongPass</p><input id="i" type="text" value="SecretLongPass" /><div id="host"></div>`;
    const host = document.getElementById('host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<span id="s">in shadow: SecretLongPass</span>`;

    const count = maskDomSecrets(['Secret', 'SecretLongPass']);
    expect(count).toBe(3);
    expect(document.getElementById('p')!.textContent).toBe('pw=••••');
    expect((document.getElementById('i') as HTMLInputElement).value).toBe('••••');
    expect(shadow.getElementById('s')!.textContent).toBe('in shadow: ••••');

    restoreDomSecrets();
    expect(document.getElementById('p')!.textContent).toBe('pw=SecretLongPass');
    expect((document.getElementById('i') as HTMLInputElement).value).toBe('SecretLongPass');
    expect(shadow.getElementById('s')!.textContent).toBe('in shadow: SecretLongPass');
  });
});
