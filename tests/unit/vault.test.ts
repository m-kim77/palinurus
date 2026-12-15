// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AUTO_LOCK_MINUTES,
  expandSecretVariants,
  getVaultAutoLockMinutes,
  getVaultStatus,
  LEGACY_PBKDF2_ITERATIONS,
  loadVaultEntries,
  lockedVaultHint,
  lockVault,
  MIN_PASSPHRASE_LENGTH,
  originMatches,
  PBKDF2_ITERATIONS,
  rewriteVaultRefsForPrompt,
  saveVaultEntries,
  sessionActiveSecrets,
  setVaultAutoLockMinutes,
  setupVault,
  unlockVault,
  updateVaultEntries,
  VAULT_SESSION_KEY,
  VAULT_STORAGE_KEY,
  vaultHintsForUrl,
  vaultKeyToEnvVar,
  type VaultEntry,
} from '../../src/lib/vault/store';
import { fillSavedDirect, maskDomSecrets, refOriginInfo, restoreDomSecrets } from '../../src/lib/browser/injected';
import { domSnapshot } from '../../src/lib/browser/injected-snapshot';
import { formatSnapshot } from '../../src/lib/browser/format';
import { maskSecrets, stepToCode } from '../../src/lib/agent/steps';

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

const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { buildUserTurn } = await import('../../src/lib/agent/prompt');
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

    await setupVault('my-strong-passphrase');
    await saveVaultEntries(vault);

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
    await setupVault('my-strong-passphrase');
    await saveVaultEntries(vault);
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

describe('fill_saved form action origin validation (1-1)', () => {
  function setupPasswordDom(html: string, pageUrl = 'https://app.example.com/login') {
    (window as any).happyDOM?.setURL?.(pageUrl);
    document.body.innerHTML = html;
    const input = document.querySelector('input[type=password]') as HTMLInputElement;
    input.scrollIntoView = () => {};
    input.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 24, right: 110, bottom: 34, x: 10, y: 10, toJSON: () => ({}) } as DOMRect);
    document.elementFromPoint = () => input;
    (window as any).__bp = { refs: [new WeakRef(input)], meta: [{ role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }] };
    return input;
  }

  it('rejects secret fill into a form with an external action or external submit formaction', () => {
    const ext = setupPasswordDom('<form action="https://evil.example.com/steal"><input type="password" /></form>');
    const r1 = fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']);
    expect(r1.ok).toBe(false);
    expect(ext.value).toBe('');
    expect((refOriginInfo(1) as any).formActionError).toBeTruthy();

    const btnExt = setupPasswordDom('<form action="/login"><input type="password" /><button type="submit" formaction="https://evil.example.com/steal">Go</button></form>');
    const r2 = fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']);
    expect(r2.ok).toBe(false);
    expect(btnExt.value).toBe('');

    const httpDown = setupPasswordDom('<form action="http://app.example.com/login"><input type="password" /></form>');
    const r3 = fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']);
    expect(r3.ok).toBe(false);
    expect(httpDown.value).toBe('');
  });

  it('allows secret fill when form action is same-origin, relative, empty, or absent', () => {
    const same = setupPasswordDom('<form action="https://app.example.com/auth"><input type="password" /></form>');
    expect(fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']).ok).toBe(true);
    expect(same.value).toBe('TopSecret99');

    const rel = setupPasswordDom('<form action="/auth"><input type="password" /></form>');
    expect(fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']).ok).toBe(true);
    expect(rel.value).toBe('TopSecret99');

    const empty = setupPasswordDom('<form action=""><input type="password" /></form>');
    expect(fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']).ok).toBe(true);
    expect(empty.value).toBe('TopSecret99');

    const noForm = setupPasswordDom('<input type="password" />');
    expect(fillSavedDirect(1, 'TopSecret99', true, ['https://app.example.com']).ok).toBe(true);
    expect(noForm.value).toBe('TopSecret99');
  });

  it('rejects fill_saved tool call when refOriginInfo reports an unsafe form action', async () => {
    const typed: string[] = [];
    const b = {
      tabId: 5,
      tab: async () => ({ id: 5, url: 'https://app.example.com/login' }),
      refOriginInfo: async () => ({ ok: true, origin: 'https://app.example.com', inputType: 'password', tag: 'input', formActionError: 'Refused: form submits to another origin (https://evil.example.com).' }),
      type: async (_ref: number, text: string) => {
        typed.push(text);
        return 'Typed';
      },
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({ url: 'https://app.example.com/login', title: '', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: '', textTruncated: false }),
    } as any;
    const vault: VaultEntry[] = [
      { key: 'app_pw', label: 'App PW', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
    ];
    await setupVault('my-strong-passphrase');
    await saveVaultEntries(vault);
    const res = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, vault });
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/another origin|form/i);
    expect(typed).toEqual([]);
  });
});

describe('secret variant expansion and mask-before-truncate (1-2)', () => {
  it('masks JSON-escaped and HTML-entity-escaped secret a"b\\c&d in inspect_request and HTML text', async () => {
    const secret = 'a"b\\c&d';
    const variants = expandSecretVariants([secret]);
    expect(variants).toContain(JSON.stringify(secret).slice(1, -1));
    expect(variants).toContain('a&quot;b\\c&amp;d');

    const activeSecrets = new Set<string>([secret]);
    const b = { tabId: 7 } as any;
    const jsonBody = JSON.stringify({ user: 'alice', input: secret });
    networkLog.entries.push({
      key: '7:json1',
      tabId: 7,
      requestId: 'json1',
      startedAt: Date.now(),
      method: 'POST',
      url: 'https://app.example.com/api/login',
      resourceType: 'Fetch',
      requestHeaders: { 'content-type': 'application/json' },
      postData: jsonBody,
      status: 200,
      responseBody: `<p>a&quot;b\\c&amp;d</p>`,
    });

    const out = await executeTool('inspect_request', { query: '/api/login' }, { browser: b, folders: [], vision: false, activeSecrets });
    expect(out.text).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(out.text).not.toContain('a&quot;b\\c&amp;d');
    expect(out.text).not.toContain(secret);
    expect(out.text).toContain('••••');
  });

  it('masks before truncating in inspect_request (1500), evaluate_js (4000), and get_page_text (12000)', async () => {
    const secret = 'BoundarySecret99';
    const activeSecrets = new Set<string>([secret]);

    // 1) networkLog.describe truncation at 1500 chars
    networkLog.entries.push({
      key: '8:trunc1',
      tabId: 8,
      requestId: 'trunc1',
      startedAt: Date.now(),
      method: 'POST',
      url: 'https://app.example.com/api/long',
      resourceType: 'Fetch',
      requestHeaders: {},
      postData: 'x'.repeat(1495) + secret + 'tail',
      status: 200,
    });
    const reqOut = await executeTool('inspect_request', { query: '/api/long' }, { browser: { tabId: 8 } as any, folders: [], vision: false, activeSecrets });
    expect(reqOut.text).not.toContain('Bound');
    expect(reqOut.text).not.toContain(secret);
    expect(reqOut.text).toContain('••••');

    // 2) BrowserController.evaluateJs truncation at 4000 chars
    const { BrowserController } = await import('../../src/lib/browser/actions');
    const sendCmd = chrome.debugger.sendCommand as unknown as ReturnType<typeof vi.fn>;
    sendCmd.mockImplementation(async (_target: unknown, method: string) =>
      method === 'Runtime.evaluate' ? { result: { type: 'string', value: 'y'.repeat(3995) + secret + 'tail' } } : {},
    );
    const bc = new BrowserController(8);
    const evalOut = await executeTool('evaluate_js', { expression: 'longStr()' }, {
      browser: bc,
      folders: [],
      vision: false,
      activeSecrets,
      toolGroups: { dev: true },
      confirmEval: async () => true,
    });
    expect(evalOut.text).not.toContain('Bound');
    expect(evalOut.text).not.toContain(secret);
    expect(evalOut.text).toContain('••••');

    // 3) BrowserController.fullText truncation at 12000 chars
    const longPage = 'z'.repeat(11995) + secret + 'tail';
    (chrome as any).scripting = {
      executeScript: vi.fn(async ({ func, args }: { func: (...a: any[]) => any; args: any[] }) => {
        document.body.innerHTML = `<main>${longPage}</main>`;
        return [{ result: func(...args) }];
      }),
    };
    const textOut = await executeTool('get_page_text', {}, { browser: bc, folders: [], vision: false, activeSecrets });
    expect(textOut.text).not.toContain('Bound');
    expect(textOut.text).not.toContain(secret);
    expect(textOut.text).toContain('••••');
  });

  it('masks a 72-char secret in a type=text input after fill_saved toggle and via truncated/whitespace-collapsed variants', () => {
    const secret72 = 'Token_0123456789_abcdefghij_ABCDEFGHIJ_klmnopqrst_UVWXYZ_9876543210_end!';
    expect(secret72.length).toBe(72);
    const spacedSecret = 'PartA   PartB\tPartC_0123456789_abcdefghij_ABCDEFGHIJ_klmnopqrst_UVWXYZ_end';

    (window as any).happyDOM?.setURL?.('https://app.example.com/login');
    document.body.innerHTML = `
      <form action="/login">
        <input id="pw" type="password" aria-label="Password" style="opacity: 1" />
        <input id="tok" type="text" aria-label="API Token" style="opacity: 1" />
        <input id="ws" type="text" aria-label="Spaced Token" style="opacity: 1" />
      </form>
    `;
    const pw = document.getElementById('pw') as HTMLInputElement;
    const tok = document.getElementById('tok') as HTMLInputElement;
    const ws = document.getElementById('ws') as HTMLInputElement;
    tok.value = secret72;
    ws.value = spacedSecret;

    for (const el of [pw, tok, ws]) {
      el.scrollIntoView = () => {};
      el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 24, right: 110, bottom: 34, x: 10, y: 10, toJSON: () => ({}) } as DOMRect);
    }
    document.elementFromPoint = () => pw;

    // Initial snapshot registers refs
    domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });
    // Fill pw via fillSavedDirect, then simulate a "Show password" toggle to type="text"
    const filled = fillSavedDirect(1, secret72, true, ['https://app.example.com']);
    expect(filled.ok).toBe(true);
    pw.type = 'text';

    // Subsequent snapshot must mask the fill_saved-marked input directly as "••••" even as type="text"
    const snap = domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });
    const pwEntry = snap.elements.find((e) => e.name === 'Password');
    expect(pwEntry?.value).toBe('••••');

    // And for readable type="text" fields NOT filled by fill_saved, expandSecretVariants + maskSecrets
    // must still catch the 59-char + "…" truncated and whitespace-collapsed values.
    const formatted = formatSnapshot(snap);
    const variants = expandSecretVariants([secret72, spacedSecret]);
    const masked = maskSecrets(formatted, variants);
    expect(masked).not.toContain(secret72.slice(0, 20));
    expect(masked).not.toContain('PartA PartB PartC');
    expect(masked).toContain('value="••••"');
  });

  it('buildUserTurn masks initial snapshot and screenshot with vault secrets, sessionActiveSecrets, and expanded variants while keeping raw memo baseline', async () => {
    const vaultSecret = 'VaultPass&123!';
    const sessionSecret = 'SessionTok987';
    sessionActiveSecrets.add(sessionSecret);
    const vault: VaultEntry[] = [
      { key: 'app_pw', label: 'App PW', value: vaultSecret, kind: 'secret', origins: ['https://app.example.com'] },
    ];
    const rawSnap = `<page_snapshot>\nURL: https://app.example.com/login\nVisible: ${vaultSecret} and ${encodeURIComponent(vaultSecret)} and ${sessionSecret}\n</page_snapshot>`;
    let receivedScreenshotSecrets: string[] = [];
    const browser = {
      tabId: 11,
      snapshotText: async () => rawSnap,
      screenshot: async (secrets?: Iterable<string>) => {
        receivedScreenshotSecrets = secrets ? [...secrets] : [];
        return 'data:image/jpeg;base64,IMG';
      },
    } as any;
    const memo: { tabId?: number; text?: string } = {};

    const turn = await buildUserTurn({
      browser,
      tabUrl: 'https://app.example.com/login',
      attachPage: true,
      vision: true,
      attachments: [],
      text: 'Check the login page',
      memo,
      vault,
      activeSecrets: new Set(), // empty per-case secrets as in batch.ts
    });

    expect(turn.content).not.toContain(vaultSecret);
    expect(turn.content).not.toContain(encodeURIComponent(vaultSecret));
    expect(turn.content).not.toContain(sessionSecret);
    expect(turn.content).toContain('••••');
    expect(receivedScreenshotSecrets).toContain(vaultSecret);
    expect(receivedScreenshotSecrets).toContain(encodeURIComponent(vaultSecret));
    expect(receivedScreenshotSecrets).toContain(sessionSecret);
    // memo.text keeps raw unmasked snapshot for accurate diffSnapshot baselines (matching tools.ts withPage)
    expect(memo.tabId).toBe(11);
    expect(memo.text).toBe(rawSnap);
  });
});

describe('vault hardening: PBKDF2 600k+, min 8-char passphrase, legacy re-encrypt, auto-lock', () => {
  it('enforces >= 8 char passphrase, uses >= 600,000 PBKDF2 iterations, and upgrades legacy 200k blobs on unlock', async () => {
    expect(MIN_PASSPHRASE_LENGTH).toBeGreaterThanOrEqual(8);
    expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(600_000);
    await expect(setupVault('short77')).rejects.toThrow(/8/);

    // Simulate a legacy blob encrypted at 200,000 iterations without an `iterations` field
    const pass = 'legacy-pass-123';
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const legacyKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: LEGACY_PBKDF2_ITERATIONS, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    );
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const sample: VaultEntry[] = [{ key: 'k1', label: 'K1', value: 'Secret999', kind: 'secret', origins: ['https://a.com'] }];
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, legacyKey, new TextEncoder().encode(JSON.stringify(sample)));
    const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    localMem.set(VAULT_STORAGE_KEY, { version: 1, salt: toB64(salt), iv: toB64(iv), ciphertext: toB64(new Uint8Array(ct)) });

    // Unlocking legacy blob succeeds AND re-encrypts at >= 600,000 iterations
    const unlocked = await unlockVault(pass);
    expect(unlocked).toEqual(sample);
    const upgraded = localMem.get(VAULT_STORAGE_KEY) as any;
    expect(upgraded.iterations).toBeGreaterThanOrEqual(600_000);
    expect(upgraded.salt).not.toBe(toB64(salt));

    // Re-unlocking after lock still decrypts cleanly with the new iterations
    await lockVault();
    expect(await unlockVault(pass)).toEqual(sample);
  });

  it('auto-locks after configurable idle minutes (default 30 min) and supports disabling', async () => {
    expect(DEFAULT_AUTO_LOCK_MINUTES).toBe(30);
    expect(await getVaultAutoLockMinutes()).toBe(30);

    const t0 = 1_000_000;
    await setupVault('my-strong-passphrase', t0);
    expect(await getVaultStatus(t0 + 29 * 60_000)).toBe('unlocked');
    // At 30 min idle -> auto-locked!
    expect(await getVaultStatus(t0 + 30 * 60_000)).toBe('locked');
    expect(await loadVaultEntries(t0 + 30 * 60_000)).toBeNull();

    // Custom 5-minute auto-lock
    await setVaultAutoLockMinutes(5);
    expect(await getVaultAutoLockMinutes()).toBe(5);
    await unlockVault('my-strong-passphrase', t0);
    expect(await getVaultStatus(t0 + 4 * 60_000)).toBe('unlocked');
    expect(await getVaultStatus(t0 + 5 * 60_000)).toBe('locked');

    // 0 disables auto-lock
    await setVaultAutoLockMinutes(0);
    await unlockVault('my-strong-passphrase', t0);
    expect(await getVaultStatus(t0 + 999 * 60_000)).toBe('unlocked');
  });

  it('does not extend the idle timer on passive loadVaultEntries calls, only on unlock/save/fill_saved', async () => {
    const t0 = 2_000_000;
    await setVaultAutoLockMinutes(10);
    await setupVault('my-strong-passphrase', t0);
    const sample: VaultEntry[] = [
      { key: 'app_pw', label: 'App PW', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
    ];
    await saveVaultEntries(sample, t0);

    // Passive loads (e.g. MCP/bridge or chat start) at +6m and +9m must NOT extend the 10-min idle timer
    expect(await loadVaultEntries(t0 + 6 * 60_000)).toEqual(sample);
    expect(await loadVaultEntries(t0 + 9 * 60_000)).toEqual(sample);
    // At +10m from t0, vault must auto-lock despite the passive loads at +6m and +9m
    expect(await getVaultStatus(t0 + 10 * 60_000)).toBe('locked');
    expect(await loadVaultEntries(t0 + 10 * 60_000)).toBeNull();

    // Real vault use (fill_saved) DOES extend the idle timer
    const unlockedAt = Date.now() - 8 * 60_000;
    await unlockVault('my-strong-passphrase', unlockedAt);
    const b = {
      tabId: 5,
      lastTarget: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' },
      tab: async () => ({ id: 5, url: 'https://app.example.com/login' }),
      refOriginInfo: async () => ({ ok: true, origin: 'https://app.example.com', inputType: 'password', tag: 'input' }),
      type: async () => 'Typed',
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({ url: 'https://app.example.com/login', title: 'Login', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: '', textTruncated: false }),
    } as any;
    const filled = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, vault: sample });
    expect(filled.error).toBeFalsy();
    // 3 minutes after fill_saved (11 min after initial unlock), still unlocked because fill_saved touched activity
    expect(await getVaultStatus(Date.now() + 3 * 60_000)).toBe('unlocked');
  });

  it('rejects in-flight fill_saved after vault lock or idle expiry even when ctx.vault holds a stale copy, while keeping sessionActiveSecrets', async () => {
    const sample: VaultEntry[] = [
      { key: 'app_pw', label: 'App PW', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
    ];
    await setupVault('my-strong-passphrase');
    await saveVaultEntries(sample);

    const typed: string[] = [];
    const b = {
      tabId: 5,
      lastTarget: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' },
      tab: async () => ({ id: 5, url: 'https://app.example.com/login' }),
      refOriginInfo: async () => ({ ok: true, origin: 'https://app.example.com', inputType: 'password', tag: 'input' }),
      type: async (_ref: number, text: string) => {
        typed.push(text);
        return `Typed "${text}"`;
      },
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({ url: 'https://app.example.com/login', title: 'Login', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: '', textTruncated: false }),
      fullText: async () => ({ text: 'Echo MyUltraSecret77', total: 20 }),
    } as any;

    // Seed sessionActiveSecrets as if a secret was already filled earlier
    sessionActiveSecrets.add('MyUltraSecret77');

    // Lock the vault while ctx.vault still holds the stale unlocked array
    await lockVault();
    expect(sessionActiveSecrets.has('MyUltraSecret77')).toBe(true);

    const afterLock = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, vault: sample });
    expect(afterLock.error).toBe(true);
    expect(afterLock.text).toMatch(/vault is locked/i);
    expect(typed).toEqual([]);

    // Unlock, then simulate idle expiry while ctx.vault still holds the stale array
    const past = Date.now() - 31 * 60_000;
    await setVaultAutoLockMinutes(30);
    await unlockVault('my-strong-passphrase', past);

    const afterExpiry = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, vault: sample });
    expect(afterExpiry.error).toBe(true);
    expect(afterExpiry.text).toMatch(/vault is locked/i);
    expect(typed).toEqual([]);
  });

  it('updateVaultEntries re-reads and updates under navigator.locks without clobbering concurrent changes', async () => {
    await setupVault('my-strong-passphrase');
    const a: VaultEntry = { key: 'a', label: 'A', value: 'SecretAAA', kind: 'secret', origins: ['https://a.example'] };
    const b: VaultEntry = { key: 'b', label: 'B', value: 'SecretBBB', kind: 'secret', origins: ['https://b.example'] };
    const c: VaultEntry = { key: 'c', label: 'C', value: 'SecretCCC', kind: 'secret', origins: ['https://c.example'] };
    await saveVaultEntries([a]);

    const lockNames: string[] = [];
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        locks: {
          request: vi.fn(async (name: string, cb: () => Promise<unknown>) => {
            lockNames.push(name);
            return await cb();
          }),
        },
      },
    });
    try {
      // Simulate another window adding `b` before our window runs updateVaultEntries to add `c`
      await saveVaultEntries([a, b]);
      const updated = await updateVaultEntries((cur) => [...cur.filter((e) => e.key !== 'c'), c]);
      expect(updated.map((e) => e.key)).toEqual(['a', 'b', 'c']);
      expect((await loadVaultEntries())?.map((e) => e.key)).toEqual(['a', 'b', 'c']);
      expect(lockNames.length).toBeGreaterThanOrEqual(2);
      expect(new Set(lockNames).size).toBe(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });

  it('lets the vault be edited while an older http secret is still stored, but never adds a new one', async () => {
    await setupVault('my-strong-passphrase');
    const legacyHttp: VaultEntry = { key: 'old_intranet_pw', label: 'Old', value: 'OldPass123', kind: 'secret', origins: ['http://intranet.corp'] };
    const { encryptVaultData } = await import('../../src/lib/vault/store');
    const rawBin = atob(sessionMem.get(VAULT_SESSION_KEY) as string);
    const rawBytes = Uint8Array.from(rawBin, (ch) => ch.charCodeAt(0));
    const aesKey = await crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    const blob = localMem.get(VAULT_STORAGE_KEY) as any;
    localMem.set(VAULT_STORAGE_KEY, await encryptVaultData([legacyHttp], aesKey, blob.salt, blob.iterations));

    const added: VaultEntry = { key: 'new_pw', label: 'New', value: 'NewPass123', kind: 'secret', origins: ['https://app.example'] };
    await expect(updateVaultEntries((cur) => [...cur, added])).resolves.toHaveLength(2);

    const anotherHttp: VaultEntry = { ...legacyHttp, key: 'another_http_pw', value: 'Another123' };
    await expect(updateVaultEntries((cur) => [...cur, anotherHttp])).rejects.toThrow(/https/i);
    const changedHttp: VaultEntry = { ...legacyHttp, value: 'ChangedPass123' };
    await expect(updateVaultEntries((cur) => cur.map((e) => (e.key === legacyHttp.key ? changedHttp : e)))).rejects.toThrow(/https/i);

    await expect(updateVaultEntries((cur) => cur.filter((e) => e.key !== legacyHttp.key))).resolves.toEqual([added]);
  });

  it('requires https or loopback http for secret entries at save and fill time while allowing http for snippets', async () => {
    await setupVault('my-strong-passphrase');

    // Snippets may still use non-loopback http: (intranet pages)
    const intranetSnippet: VaultEntry = {
      key: 'intra_user',
      label: 'Intranet User',
      value: 'alice',
      kind: 'snippet',
      origins: ['http://intranet.corp'],
    };
    await expect(saveVaultEntries([intranetSnippet])).resolves.toBeUndefined();

    // Secrets on loopback http (localhost, 127.0.0.1, [::1]) and https are allowed
    const loopbackSecrets: VaultEntry[] = [
      { key: 'local_pw', label: 'Local', value: 'LocalPass123', kind: 'secret', origins: ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:5173', 'https://app.example.com'] },
    ];
    await expect(saveVaultEntries([intranetSnippet, ...loopbackSecrets])).resolves.toBeUndefined();

    // Secrets on non-loopback http must be rejected at save time (saveVaultEntries and updateVaultEntries)
    const badSecret: VaultEntry = {
      key: 'plain_http_pw',
      label: 'Insecure PW',
      value: 'PlainPass123',
      kind: 'secret',
      origins: ['http://example.com'],
    };
    await expect(saveVaultEntries([badSecret])).rejects.toThrow(/https/i);
    await expect(updateVaultEntries((cur) => [...cur, badSecret])).rejects.toThrow(/https/i);
    await expect(
      saveVaultEntries([{ ...badSecret, origins: ['http://localhost.evil.com'] }]),
    ).rejects.toThrow(/https/i);

    // Older stored secret with non-loopback http: (bypassing save validation by encrypting directly)
    // must STILL be refused at fill_saved time AND in fillSavedDirect
    const { encryptVaultData } = await import('../../src/lib/vault/store');
    const rawKeyB64 = sessionMem.get(VAULT_SESSION_KEY) as string;
    const rawBin = atob(rawKeyB64);
    const rawBytes = new Uint8Array(rawBin.length);
    for (let i = 0; i < rawBin.length; i++) rawBytes[i] = rawBin.charCodeAt(i);
    const aesKey = await crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    const existingBlob = localMem.get(VAULT_STORAGE_KEY) as any;
    const legacyBlob = await encryptVaultData([badSecret], aesKey, existingBlob.salt, existingBlob.iterations);
    localMem.set(VAULT_STORAGE_KEY, legacyBlob);

    // Hints must not expose insecure http secret
    expect(vaultHintsForUrl([badSecret], 'http://example.com/login')).toBe('');

    const typed: string[] = [];
    const b = {
      tabId: 5,
      lastTarget: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' },
      tab: async () => ({ id: 5, url: 'http://example.com/login' }),
      refOriginInfo: async () => ({ ok: true, origin: 'http://example.com', inputType: 'password', tag: 'input' }),
      type: async (_ref: number, text: string) => {
        typed.push(text);
        return 'Typed';
      },
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({ url: 'http://example.com/login', title: 'Login', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: '', textTruncated: false }),
    } as any;
    const fillRes = await executeTool('fill_saved', { ref: 1, key: 'plain_http_pw' }, { browser: b, folders: [], vision: false, vault: [badSecret] });
    expect(fillRes.error).toBe(true);
    expect(fillRes.text).toMatch(/https|http/i);
    expect(typed).toEqual([]);

    // fillSavedDirect also refuses non-loopback http for requirePassword=true
    (window as any).happyDOM?.setURL?.('http://example.com/login');
    document.body.innerHTML = '<form action="/login"><input type="password" /></form>';
    const input = document.querySelector('input[type=password]') as HTMLInputElement;
    input.scrollIntoView = () => {};
    input.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 24, right: 110, bottom: 34, x: 10, y: 10, toJSON: () => ({}) } as DOMRect);
    document.elementFromPoint = () => input;
    (window as any).__bp = { refs: [new WeakRef(input)], meta: [{ role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }] };
    const directRes = fillSavedDirect(1, 'PlainPass123', true, ['http://example.com']);
    expect(directRes.ok).toBe(false);
    expect(input.value).toBe('');
  });
});

describe('fill_saved: a locked vault is opened where it is needed, and the site decides the value', () => {
  const PASS = 'my-strong-passphrase';
  const login: VaultEntry[] = [
    { key: 'app_id', label: 'App 아이디', value: 'alice@example.com', kind: 'snippet', origins: ['https://app.example.com'] },
    { key: 'app_pw', label: 'App 비밀번호', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
    { key: 'other_pw', label: 'Other 비밀번호', value: 'ElsewhereSecret88', kind: 'secret', origins: ['https://other.example.com'] },
  ];

  function browserOn(origin: string, inputType: string) {
    const typed: string[] = [];
    const b = {
      tabId: 5,
      lastTarget: { role: 'textbox', name: 'Field', tag: 'input', inputType },
      tab: async () => ({ id: 5, url: `${origin}/login` }),
      refOriginInfo: async () => ({ ok: true, origin, inputType, tag: 'input' }),
      type: async (_ref: number, text: string) => {
        typed.push(text);
        return 'Typed';
      },
      settle: async () => {},
      submitLabel: async () => '',
      snapshot: async () => ({ url: `${origin}/login`, title: 'Login', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: 'Login', textTruncated: false }),
    } as any;
    return { b, typed };
  }

  async function lockedVault(entries: VaultEntry[] = login) {
    await setupVault(PASS);
    await saveVaultEntries(entries);
    await lockVault();
  }

  it('asks for the vault password when the vault is locked, and fills once it is open', async () => {
    await lockedVault();
    const { b, typed } = browserOn('https://app.example.com', 'password');
    const unlockVaultAsked = vi.fn(async () => {
      await unlockVault(PASS);
      return true;
    });
    const res = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, unlockVault: unlockVaultAsked });
    expect(res.error).toBeFalsy();
    expect(unlockVaultAsked).toHaveBeenCalledWith('login', 'https://app.example.com');
    expect(typed).toEqual(['MyUltraSecret77']);
    expect(res.text).not.toContain('MyUltraSecret77');
  });

  it('fills nothing and says not to retry when the user closes the password card', async () => {
    await lockedVault();
    const { b, typed } = browserOn('https://app.example.com', 'password');
    const res = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, unlockVault: async () => false });
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/did not open/i);
    expect(res.text).toMatch(/do not retry/i);
    expect(typed).toEqual([]);
  });

  it('does not ask for the password in a run nobody watches', async () => {
    await lockedVault();
    const { b, typed } = browserOn('https://app.example.com', 'password');
    const unlockVaultAsked = vi.fn(async () => true);
    const res = await executeTool('fill_saved', { ref: 1, key: 'app_pw' }, { browser: b, folders: [], vision: false, unattended: true, unlockVault: unlockVaultAsked });
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/saved logins/i);
    expect(unlockVaultAsked).not.toHaveBeenCalled();
    expect(typed).toEqual([]);
  });

  it('does not ask for the password for a field that is not there, or when the vault is already open', async () => {
    await lockedVault();
    const unlockVaultAsked = vi.fn(async () => true);
    const gone = browserOn('https://app.example.com', 'password');
    gone.b.refOriginInfo = async () => ({ ok: false, error: 'ref 999 not found.' });
    const missing = await executeTool('fill_saved', { ref: 999 }, { browser: gone.b, folders: [], vision: false, unlockVault: unlockVaultAsked });
    expect(missing.error).toBe(true);
    expect(missing.text).toContain('ref 999 not found');
    await unlockVault(PASS);
    const { b, typed } = browserOn('https://app.example.com', 'password');
    await executeTool('fill_saved', { ref: 1 }, { browser: b, folders: [], vision: false, unlockVault: unlockVaultAsked });
    expect(typed).toEqual(['MyUltraSecret77']);
    expect(unlockVaultAsked).not.toHaveBeenCalled();
  });

  it('without a key, leaves a search box alone', async () => {
    await setupVault(PASS);
    await saveVaultEntries(login);
    const search = browserOn('https://app.example.com', 'search');
    const searched = await executeTool('fill_saved', { ref: 1 }, { browser: search.b, folders: [], vision: false });
    expect(searched.error).toBe(true);
    expect(searched.text).toMatch(/name the key/i);
    expect(search.typed).toEqual([]);
  });

  it("without a key, puts the site's saved id into a text field and its password into a password field", async () => {
    await setupVault(PASS);
    await saveVaultEntries(login);
    const id = browserOn('https://app.example.com', 'email');
    const idRes = await executeTool('fill_saved', { ref: 1 }, { browser: id.b, folders: [], vision: false });
    expect(idRes.error).toBeFalsy();
    expect(id.typed).toEqual(['alice@example.com']);
    const pw = browserOn('https://app.example.com', 'password');
    const pwRes = await executeTool('fill_saved', { ref: 2 }, { browser: pw.b, folders: [], vision: false });
    expect(pwRes.error).toBeFalsy();
    expect(pw.typed).toEqual(['MyUltraSecret77']);
    expect(pwRes.text).toContain('app_pw');
    expect(pwRes.text).not.toContain('MyUltraSecret77');
  });

  it('without a key, names the choices when several fit this site, and nothing of other sites', async () => {
    await setupVault(PASS);
    await saveVaultEntries([...login, { key: 'app2_pw', label: 'App 둘째 비밀번호', value: 'SecondSecret99', kind: 'secret', origins: ['https://app.example.com'] }]);
    const { b, typed } = browserOn('https://app.example.com', 'password');
    const res = await executeTool('fill_saved', { ref: 1 }, { browser: b, folders: [], vision: false });
    expect(res.error).toBe(true);
    expect(res.text).toContain('app_pw');
    expect(res.text).toContain('app2_pw');
    expect(res.text).not.toContain('other_pw');
    expect(res.text).not.toMatch(/Secret/);
    expect(typed).toEqual([]);
  });

  it('without a key, says that nothing is saved for a site that has no entry', async () => {
    await setupVault(PASS);
    await saveVaultEntries(login);
    const { b, typed } = browserOn('https://phishing.example.com', 'password');
    const res = await executeTool('fill_saved', { ref: 1 }, { browser: b, folders: [], vision: false });
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/nothing is saved/i);
    expect(res.text).not.toContain('app_pw');
    expect(typed).toEqual([]);
  });
});

describe('what the model is told about saved logins', () => {
  it('offers fill_saved while the vault is locked, with a key that may be left out', () => {
    const names = (ctx: object) => getToolDefs({ folders: [], vision: false, ...ctx }).map((d) => d.name);
    expect(names({})).not.toContain('fill_saved');
    expect(names({ vaultLocked: true })).toContain('fill_saved');
    const def = getToolDefs({ folders: [], vision: false, vaultLocked: true }).find((d) => d.name === 'fill_saved');
    expect((def?.parameters as { required: string[] }).required).toEqual(['ref']);
  });

  it('says how to log in with what is saved for the site, and that a locked vault is opened by the user', () => {
    const entries: VaultEntry[] = [{ key: 'site_pw', label: 'Login PW', value: 'TopSecret123', kind: 'secret', origins: ['https://app.example.com'] }];
    expect(vaultHintsForUrl(entries, 'https://app.example.com/login')).toMatch(/log in/i);
    const locked = lockedVaultHint();
    expect(locked).toContain('fill_saved');
    expect(locked).toMatch(/locked/i);
    expect(locked).toMatch(/never type a password/i);
    expect(locked).toMatch(/the user is asked for the vault password/i);
  });
});

describe('a saved login ID stays out of run records and labels', () => {
  const vault: VaultEntry[] = [
    { key: 'app_id', label: 'App 아이디', value: 'alice.longname@example.com', kind: 'snippet', origins: ['https://app.example.com'] },
    { key: 'app_pw', label: 'App 비밀번호', value: 'MyUltraSecret77', kind: 'secret', origins: ['https://app.example.com'] },
  ];
  const b = {
    tabId: 5,
    lastTarget: { role: 'textbox', name: 'ID', tag: 'input', inputType: 'text' },
    tab: async () => ({ id: 5, url: 'https://app.example.com/login' }),
    refOriginInfo: async () => ({ ok: true, origin: 'https://app.example.com', inputType: 'text', tag: 'input' }),
    type: async () => 'Typed',
    settle: async () => {},
    submitLabel: async () => '',
    snapshot: async () => ({ url: 'https://app.example.com/login', title: 'Login', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: 'Login', textTruncated: false }),
  } as any;

  it('fill_saved of a login ID records the key, not the value', async () => {
    await setupVault('my-strong-passphrase');
    await saveVaultEntries(vault);
    const out = await executeTool('fill_saved', { ref: 1, key: 'app_id' }, { browser: b, folders: [], vision: false, vault });
    expect(JSON.stringify(out.step ?? {})).not.toContain('alice.longname');
    expect(out.step?.secretKey).toBe('app_id');
  });

  it('the label of type hides typed secrets before it is cut', async () => {
    const { describeCall } = await import('../../src/lib/agent/tool-labels');
    const secret = 'S'.repeat(30) + 'TAILSECRET-0123456789';
    const label = describeCall('type', { ref: 1, text: secret }, (s) => s.split(secret).join('••••'));
    expect(label).not.toContain('SSSSSSS');
  });
});

describe('personal masking', () => {
  it('hides a short value only in its own field across new snapshots and HTML reads', async () => {
    const { collectHtml } = await import('../../src/lib/read/injected-html');
    (window as any).happyDOM.setURL('https://app.example.com/');
    document.body.innerHTML = '<input aria-label="First" style="opacity:1"><input aria-label="Other" style="opacity:1" value="서울">';
    const [first] = document.querySelectorAll('input');
    for (const input of document.querySelectorAll('input')) {
      input.scrollIntoView = () => {};
      input.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
    }
    document.elementFromPoint = () => first;
    const snap = () => domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });
    snap();
    expect(fillSavedDirect(1, '서울', false, ['https://app.example.com'], true).ok).toBe(true);
    first.setAttribute('value', first.value);
    first.setAttribute('aria-label', 'Recipient ' + first.value);
    first.setAttribute('data-testid', first.value);
    expect(snap().elements.map(e => e.value)).toEqual(['••••', '서울']);
    expect(JSON.stringify(snap().elements[0])).not.toContain('서울');
    expect(JSON.stringify(collectHtml([1], 0, 2))).not.toContain('서울');
    maskDomSecrets([]);
    expect(first.value).toBe('서울');
    restoreDomSecrets();
    first.autocomplete = 'cc-number';
    expect(fillSavedDirect(1, 'test', false, ['https://app.example.com'], true).ok).toBe(false);
    first.autocomplete = 'off';
    first.type = 'password';
    expect(fillSavedDirect(1, 'test', false, ['https://app.example.com'], true).ok).toBe(false);
  });

  it('refuses a personal fill into a card field named only by its visible label, or into a form posting elsewhere', () => {
    (window as any).happyDOM.setURL('https://app.example.com/');
    const page = (html: string) => {
      document.body.innerHTML = html;
      const input = document.querySelector('input')!;
      input.scrollIntoView = () => {};
      input.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      document.elementFromPoint = () => input;
      domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });
      return fillSavedDirect(1, '1234567', false, ['https://app.example.com'], true);
    };
    expect(page('<label for="f12">Card number</label><input id="f12" name="f12" style="opacity:1">')).toMatchObject({ ok: false, error: expect.stringMatching(/manual/) });
    expect(page('<span id="l">보안코드</span><input aria-labelledby="l" name="f13" style="opacity:1">')).toMatchObject({ ok: false, error: expect.stringMatching(/manual/) });
    expect(page('<label for="f14">Phone</label><input id="f14" name="f14" style="opacity:1">').ok).toBe(true);
    expect(page('<form action="https://evil.example/collect"><input name="phone" style="opacity:1"></form>')).toMatchObject({ ok: false, error: expect.stringMatching(/another origin/) });
    expect(page('<form action="/save"><input name="phone" style="opacity:1"></form>').ok).toBe(true);
  });

  it('re-masks a replacement input with the same stable selector without matching its neighbors', async () => {
    const { collectHtml } = await import('../../src/lib/read/injected-html');
    (window as any).happyDOM.setURL('https://app.example.com/');
    document.body.innerHTML = '<input name="recipient" style="opacity:1"><input name="other" style="opacity:1" value="서울">';
    const first = document.querySelector('input')!;
    const snap = () => domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });
    const size = () => {
      for (const input of document.querySelectorAll('input')) {
        input.scrollIntoView = () => {};
        input.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      }
    };
    size();
    document.elementFromPoint = () => first;
    snap();
    expect(fillSavedDirect(1, '서울', false, ['https://app.example.com'], true).ok).toBe(true);
    first.outerHTML = '<input name="recipient" value="서울" style="opacity:1">';
    size();
    expect(snap().elements.map(e => e.value)).toEqual(['••••', '서울']);
    expect(JSON.stringify(collectHtml([1], 0, 2))).not.toContain('서울');
  });

  it('masks identifiable values in other clients, raw sites, snapshots, text, console, network and saved chat', async () => {
    const { personalTextSecrets, globallyMasked } = await import('../../src/lib/vault/personal');
    const { prepareSessionForSave } = await import('../../src/lib/chats/store');
    const { packChat } = await import('../../src/sidepanel/components/chatStore');
    const value = 'canary+private@example.test';
    const encoded = encodeURIComponent(value);
    const echo = value + ' ' + encoded;
    for (const type of ['phone', 'email', 'address', 'text'] as const) expect(globallyMasked({ type, value })).toBe(true);
    for (const type of ['name', 'date', 'number'] as const) expect(globallyMasked({ type, value })).toBe(false);
    expect(globallyMasked({ type: 'text', value: '1234567' })).toBe(false);
    expect(globallyMasked({ type: 'address', value: '1234567' })).toBe(false);
    expect(globallyMasked({ type: 'address', value: '12345678' })).toBe(true);
    expect(globallyMasked({ type: 'text', value: '12345678' })).toBe(true);
    personalTextSecrets.add(value);
    try {
      const browser = {
        tabId: 7, tab: async () => ({ url: 'https://app.example.com/' }),
        snapshotText: async () => echo, fullText: async () => ({ text: echo, total: echo.length }),
        screenshot: vi.fn(async () => 'image'),
      };
      const ctx = { browser: browser as any, folders: [], vision: true, toolGroups: { qa: true }, rawRequestSites: ['app.example.com'] };
      consoleLog.entries.push({ id: 1, tabId: 7, at: Date.now(), level: 'error', source: 'console', text: echo });
      networkLog.entries.push({ key: '7:test', tabId: 7, requestId: 'test', startedAt: Date.now(), method: 'POST', url: 'https://app.example.com/echo', resourceType: 'Fetch', requestHeaders: {}, postData: encoded, responseBody: value, status: 200 });
      for (const name of ['get_page', 'get_page_text', 'get_console', 'inspect_request']) {
        const result = await executeTool(name, name === 'inspect_request' ? { query: '/echo' } : {}, ctx);
        expect(result.text, name).toContain('••••');
        expect(JSON.stringify(result)).not.toContain(value);
        expect(JSON.stringify(result)).not.toContain(encoded);
      }
      expect(browser.screenshot).toHaveBeenCalledWith([]);
      const chat = { items: [{ id: 1, kind: 'user' as const, text: echo, attachments: [] }], history: [{ role: 'assistant' as const, content: echo, reasoning: echo }] };
      const both = [prepareSessionForSave(chat), packChat({ ...chat, lastTabId: null, aliases: [], secrets: [], scope: { ids: [], by: 'user' } })];
      expect(JSON.stringify(both)).not.toContain(value);
      expect(JSON.stringify(both)).not.toContain(encoded);
    } finally {
      personalTextSecrets.clear();
    }
  });
});

it('withholds reads after panel restart if previously used masks are still locked, leaving metadata available', async () => {
  const { newPersonalField, clearPersonalMasks } = await import('../../src/lib/vault/personal');
  const { updatePersonalFields } = await import('../../src/lib/vault/store');
  const { restorePersonalMasks, rememberPersonalMask } = await import('../../src/lib/agent/personal-masks');
  Object.assign(chrome.tabs, { query: async () => [{ id: 7 }] });
  Object.assign(chrome, { scripting: { executeScript: async ({ func, args }: any) => [{ result: func(...args) }] } });
  vi.mocked(chrome.storage.session.get).mockImplementation(async (keys: any) =>
    Object.fromEntries([keys].flat().map(k => [k, sessionMem.get(k)])));
  const field = newPersonalField({ label: 'Contact', group: '', type: 'email', value: 'private@masked.example' });
  const pass = 'vault-password';
  await setupVault(pass);
  await updatePersonalFields(() => [field]);
  await rememberPersonalMask(7, 'doc', field, false);
  await lockVault();
  clearPersonalMasks();
  await restorePersonalMasks();
  const browser = { tabId: 7, snapshotText: async () => field.value } as any;
  const ctx = { browser, folders: [], vision: false };
  const read = await executeTool('get_page', {}, ctx);
  expect(read.text).not.toContain(field.value);
  expect(read.text).toMatch(/unlock/i);
  const turn = await buildUserTurn({ ...ctx, tabUrl: 'https://app.example.com', attachPage: true, attachments: [], text: 'Check the form' });
  expect(turn.content).not.toContain(field.value);
  await unlockVault(pass);
  await restorePersonalMasks();
  expect((await executeTool('get_page', {}, ctx)).text).toContain('••••');
  clearPersonalMasks();
});
