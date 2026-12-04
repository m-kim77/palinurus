import { useEffect, useRef, useState } from 'react';
import { createClient, detectLocalServers, PRESETS, type DetectedServer, type Preset, type ProviderConfig } from '../../lib/providers';
import { followsLoaded, pickServed, sameModel } from '../../lib/providers/served';
import { isLocalUrl, trimSlash, VISION_HINT } from '../../lib/providers/util';
import { getLang, t, type LangSetting } from '../../lib/i18n';
import { bridgePort, effectiveQuickPrompts, newBridgeToken, QUICK_PROMPTS, sitePolicy, validSettingsFields, webEnabled, type BridgeSettings, type Settings, type SiteLimitSettings, type WebSettings } from '../../lib/settings';
import type { BridgeState } from '../bridge';
import { codexToml, CopyBlock, mcpJson, statusText } from './Bridge';


function newProvider(preset: Preset, model = ''): ProviderConfig {
  return {
    id: crypto.randomUUID(),
    name: preset.label,
    kind: preset.kind,
    baseUrl: preset.baseUrl,
    model,
    vision: VISION_HINT.test(model),
    // Thinking noticeably improves action choices on small models; ignored by models without it.
    ...(preset.kind === 'ollama' ? { numCtx: 16384, think: true } : preset.local ? { think: true } : {}),
  };
}

/** A number input that lets the user clear and retype without the value snapping back mid-edit. */
function NumberField({ value, min, max, onCommit, ...rest }: { value: number; min: number; max: number; onCommit: (n: number) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min' | 'max'>) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    const next = Number.isFinite(n) && text.trim() !== '' ? Math.min(max, Math.max(min, n)) : value;
    setText(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
}

/** A text field (or textarea) that saves when it loses focus, not on every keystroke. */
function CommitText({
  value,
  onCommit,
  multiline,
  testId,
  ...rest
}: { value: string; onCommit: (v: string) => void; multiline?: boolean; testId?: string; placeholder?: string; type?: string; autoComplete?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (text.trim() !== value.trim()) onCommit(text.trim());
  };
  if (multiline) return <textarea rows={3} data-testid={testId} placeholder={rest.placeholder} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
  return (
    <input
      {...rest}
      data-testid={testId}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
}

/** A checkbox with a short label and, under it, the fine print. */
function Check({ label, desc, testId, checked, onChange }: { label: string; desc?: string; testId?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" data-testid={testId} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="check-text">
        {label}
        {desc && <small>{desc}</small>}
      </span>
    </label>
  );
}

/** Background a setting needs once, folded away until asked for. */
function More({ children }: { children: React.ReactNode }) {
  return (
    <details className="more">
      <summary>{t('자세히', 'Details')}</summary>
      <p className="hint small">{children}</p>
    </details>
  );
}

function SiteLimitSection({ settings, save }: { settings: Settings; save: (s: Settings) => void }) {
  const l = settings.siteLimit ?? {};
  const set = (patch: Partial<SiteLimitSettings>) => save({ ...settings, siteLimit: { ...l, ...patch } });
  const empty = !!l.enabled && !sitePolicy(settings);
  return (
    <section id="set-sites" data-testid="site-limit-settings">
      <h3>{t('사이트 제한', 'Site limit')}</h3>
      <Check
        testId="site-limit-enabled"
        checked={!!l.enabled}
        onChange={(on) => set({ enabled: on })}
        label={t('AI가 정해 둔 사이트에서만 이동·클릭하게 하기', 'Keep the AI on the sites you list')}
        desc={t('채팅과 자동화 모두에 적용됩니다.', 'Applies to the chat and to automation runs.')}
      />
      {l.enabled && (
        <>
          <label className="field">
            <span>{t('허용할 사이트 (한 줄에 하나, 비우면 제외 목록만 적용)', 'Allowed sites (one per line; empty = only the exclusions apply)')}</span>
            <CommitText multiline testId="site-allow" placeholder={'example.com\n*.example.com'} value={l.allow ?? ''} onCommit={(v) => set({ allow: v || undefined })} />
          </label>
          <label className="field">
            <span>{t('제외할 사이트 (허용 목록에 맞아도 막음)', 'Excluded sites (blocked even if allowed above)')}</span>
            <CommitText multiline testId="site-block" placeholder="admin-*.example.com" value={l.block ?? ''} onCommit={(v) => set({ block: v || undefined })} />
          </label>
          {empty && <p className="hint small warn">{t('목록이 비어 있어 지금은 아무것도 막지 않습니다.', 'Both lists are empty, so nothing is limited yet.')}</p>}
          <More>
            {t(
              '"example.com"은 그 주소만, "*.example.com"은 하위 도메인, "admin-*.example.com"처럼 *는 아무 글자나 뜻합니다. 포트를 적지 않으면 기본 포트(80/443)만 허용하고, 다른 포트는 "host:8443"처럼 적습니다. 목록 밖 주소로의 이동·새 탭·링크 클릭은 거절되고, 리다이렉트나 스크립트로 페이지가 목록 밖으로 나가면 되돌린 뒤 실행을 멈춥니다(그 한 번의 요청은 이미 나간 뒤입니다). 켜져 있는 동안 웹 검색은 쓰지 않고, 링크 점검은 목록 안의 링크만 확인합니다.',
              '"example.com" is that host only, "*.example.com" its subdomains, and * matches anything as in "admin-*.example.com". Without a port only the default one (80/443) is allowed; write "host:8443" for another. Navigating, opening a tab or clicking a link to an address outside the list is refused; if a redirect or script takes the page outside anyway, it is sent back and the run stops (that one request has already gone out). While this is on, web search is not used and the link check only checks links inside the list.',
            )}
          </More>
        </>
      )}
      <Check
        testId="link-check"
        checked={settings.linkCheck !== false}
        onChange={(on) => save({ ...settings, linkCheck: on })}
        label={t('링크 점검 도구 사용', 'Let the AI use the link check')}
        desc={t('페이지의 링크를 백그라운드에서 한꺼번에 요청합니다.', 'Requests every link of the page in the background.')}
      />
    </section>
  );
}

function BridgeSection({ settings, save, bridge }: { settings: Settings; save: (s: Settings) => void; bridge?: BridgeState }) {
  const b = settings.bridge ?? {};
  const set = (patch: Partial<BridgeSettings>) => save({ ...settings, bridge: { ...b, ...patch } });
  const [showToken, setShowToken] = useState(false);
  const port = bridgePort(settings);
  const token = b.token ?? '';
  const st = statusText(bridge?.status ?? { state: 'off' }, port);
  return (
    <section id="set-mcp" data-testid="bridge-settings">
      <h3>{t('MCP 연결 (Claude Code · Codex)', 'MCP connection (Claude Code · Codex)')}</h3>
      <Check
        testId="bridge-enabled"
        checked={!!b.enabled}
        // The token is made the first time the connection is turned on.
        onChange={(on) => set({ enabled: on, token: b.token ?? newBridgeToken() })}
        label={t('MCP 클라이언트가 이 확장의 브라우저 도구를 쓰게 하기', "Let MCP clients use this extension's browser tools")}
        desc={t('Claude Code, Codex 등. 사이드 패널이 열려 있는 동안만 동작합니다.', 'Claude Code, Codex and others. Works only while the side panel is open.')}
      />
      {b.enabled && (
        <>
          <div className={st.ok ? 'status ok' : 'status'} data-testid="bridge-status">
            {st.text}
          </div>
          <label className="field">
            <span>{t('포트 (PALINURUS_PORT)', 'Port (PALINURUS_PORT)')}</span>
            <NumberField min={1024} max={65535} value={port} onCommit={(n) => set({ port: n })} data-testid="bridge-port" />
          </label>
          <label className="field">
            <span>{t('페어링 토큰 (PALINURUS_TOKEN)', 'Pairing token (PALINURUS_TOKEN)')}</span>
            <div className="row tight">
              <input data-testid="bridge-token" readOnly type={showToken ? 'text' : 'password'} value={token} autoComplete="off" />
              <button className="ghost" onClick={() => setShowToken(!showToken)}>
                {showToken ? t('숨김', 'Hide') : t('보기', 'Show')}
              </button>
              <button className="ghost" data-testid="bridge-token-copy" onClick={() => navigator.clipboard.writeText(token)}>
                {t('복사', 'Copy')}
              </button>
              <button className="ghost" data-testid="bridge-token-new" title={t('지금 토큰을 쓰는 MCP 설정은 다시 넣어야 합니다', 'MCP configs that use the current token must be updated')} onClick={() => set({ token: newBridgeToken() })}>
                {t('새 토큰', 'New token')}
              </button>
            </div>
          </label>
          <p className="hint small">
            {t(
              'Claude Code: 프로젝트의 .mcp.json에 아래를 넣고, 셸에서 PALINURUS_TOKEN 환경 변수에 토큰을 지정하세요(.mcp.json에 토큰을 직접 적었다면 저장소에 올리지 마세요). 경로는 이 저장소의 실제 위치로 바꾸세요.',
              'Claude Code: put this in the project\'s .mcp.json and set the PALINURUS_TOKEN environment variable to the token in your shell (if you write the token into .mcp.json itself, do not commit it). Replace the path with where this repository is.',
            )}
          </p>
          <CopyBlock testId="bridge-mcp-json" text={mcpJson(port)} />
          <p className="hint small">{t('Codex: ~/.codex/config.toml에 추가하세요 (토큰 포함).', 'Codex: add this to ~/.codex/config.toml (the token is included).')}</p>
          <CopyBlock testId="bridge-codex-toml" text={codexToml(port, token)} />
          <More>
            {t(
              '브릿지는 127.0.0.1에서만 열리고, 패널과 브릿지는 토큰을 직접 보내지 않고 서로 토큰을 아는지 확인한 뒤에만 연결됩니다. 여러 클라이언트를 동시에 켜도 먼저 켠 쪽이 포트를 열고 나머지는 그쪽을 거쳐 같은 패널을 씁니다. AI 탭, 사이트 제한, 결제·삭제·전송 전 확인이 채팅과 똑같이 적용되며, 사이드 패널이 열려 있는 동안만 동작합니다. 웹 검색과 표 도구는 넘기지 않습니다(클라이언트가 직접 합니다).',
              'The bridge listens on 127.0.0.1 only, and the panel and the bridge connect only after each proves it knows the token (the token itself is never sent). Several clients can run at once: the first one opens the port and the others go through it to the same panel. The AI tabs, the site limit and the question before pay / delete / send apply exactly as in the chat, and it works only while the side panel is open. Web search and the table tool are not offered (the clients do those themselves).',
            )}
          </More>
        </>
      )}
    </section>
  );
}

function WebSearchSection({ settings, save }: { settings: Settings; save: (s: Settings) => void }) {
  const w = settings.web ?? {};
  const set = (patch: Partial<WebSettings>) => save({ ...settings, web: { ...w, ...patch } });
  const on = webEnabled(settings);
  const engine = w.engine ?? 'auto';
  return (
    <section id="set-web" data-testid="web-settings">
      <h3>{t('웹 검색', 'Web search')}</h3>
      {sitePolicy(settings) && <p className="hint small warn">{t('사이트 제한이 켜져 있어 웹 검색은 쓰지 않습니다.', 'Web search is not used while the site limit is on.')}</p>}
      <Check
        testId="web-enabled"
        checked={on}
        onChange={(v) => set({ enabled: v })}
        label={t('채팅에서 AI가 필요하면 웹을 검색하고 페이지를 읽게 하기', 'Let the chat AI search the web and read pages when it needs to')}
        desc={t('입력창의 🌐 버튼과 같습니다. 모델이 로컬이어도 검색어는 검색 엔진으로 전송됩니다.', 'Same as the 🌐 button by the chat box. Even with a local model, search queries go to a search engine.')}
      />
      {on && (
        <>
          <label className="field">
            <span>{t('검색 엔진', 'Search engine')}</span>
            <select data-testid="web-engine" value={engine} onChange={(e) => set({ engine: e.target.value as WebSettings['engine'] })}>
              <option value="auto">{t('자동 (DuckDuckGo → Bing → Google → Wikipedia)', 'Auto (DuckDuckGo → Bing → Google → Wikipedia)')}</option>
              <option value="duckduckgo">DuckDuckGo</option>
              <option value="bing">Bing</option>
              <option value="google">{t('Google (백그라운드 탭)', 'Google (background tab)')}</option>
              <option value="wikipedia">{t('Wikipedia만', 'Wikipedia only')}</option>
              <option value="searxng">{t('SearXNG (내 검색 서버)', 'SearXNG (your own search server)')}</option>
              <option value="brave">{t('Brave Search API (키 필요)', 'Brave Search API (needs a key)')}</option>
            </select>
          </label>
          {(engine === 'searxng' || !!w.searxngUrl) && (
            <label className="field">
              <span>{t('SearXNG 주소 — 자동 모드에서도 가장 먼저 씁니다', 'SearXNG address — used first in Auto mode too')}</span>
              <CommitText testId="web-searxng" placeholder="http://localhost:8080" value={w.searxngUrl ?? ''} onCommit={(v) => set({ searxngUrl: v || undefined })} />
            </label>
          )}
          {(engine === 'brave' || !!w.braveKey) && (
            <label className="field">
              <span>
                {t('Brave Search API 키 — 자동 모드에서도 먼저 씁니다', 'Brave Search API key — used first in Auto mode too')}{' '}
                <a href="https://api-dashboard.search.brave.com/" target="_blank" rel="noreferrer">
                  {t('키 발급 ↗', 'Get a key ↗')}
                </a>
              </span>
              <CommitText testId="web-brave-key" type="password" autoComplete="off" value={w.braveKey ?? ''} onCommit={(v) => set({ braveKey: v || undefined })} />
            </label>
          )}
          <div className="row tight">
            <label className="field grow">
              <span>{t('지역', 'Region')}</span>
              <select data-testid="web-region" value={w.region ?? 'auto'} onChange={(e) => set({ region: e.target.value as WebSettings['region'] })}>
                <option value="auto">{t('자동 (검색어가 한글이면 한국)', 'Auto (Korea for Korean queries)')}</option>
                <option value="kr">{t('한국', 'Korea')}</option>
                <option value="us">{t('미국', 'United States')}</option>
                <option value="jp">{t('일본', 'Japan')}</option>
                <option value="global">{t('전 세계', 'Worldwide')}</option>
              </select>
            </label>
            <label className="field">
              <span>{t('결과 수', 'Results')}</span>
              <NumberField min={1} max={10} value={w.results ?? 5} onCommit={(n) => set({ results: n })} data-testid="web-results" />
            </label>
          </div>
          <Check
            testId="web-tabs"
            checked={w.useTabs !== false}
            onChange={(v) => set({ useTabs: v })}
            label={t('다른 엔진이 막히면 백그라운드 탭으로 Google 검색', 'Fall back to Google in a background tab')}
            desc={t(
              '다른 엔진이 막히거나 엉뚱한 결과를 줄 때 탭을 잠깐 열었다 닫습니다. Google에 로그인돼 있으면 검색 기록에 남을 수 있습니다.',
              'Used when the other engines block or return unrelated results; the tab opens for a moment and closes. If you are signed in to Google, the search may appear in your history.',
            )}
          />
          <label className="field">
            <span>{t('제외할 사이트 (한 줄에 하나, 예: example.com)', 'Sites to leave out (one per line, e.g. example.com)')}</span>
            <CommitText multiline testId="web-blocked" placeholder="example.com" value={w.blocked ?? ''} onCommit={(v) => set({ blocked: v || undefined })} />
          </label>
          <label className="field">
            <span>{t('읽어도 되는 사내망·로컬 주소 (한 줄에 하나, 예: wiki.mycompany.local)', 'Local or intranet hosts it may read anyway (one per line, e.g. wiki.mycompany.local)')}</span>
            <CommitText multiline testId="web-allow" placeholder="wiki.mycompany.local" value={w.allowHosts ?? ''} onCommit={(v) => set({ allowHosts: v || undefined })} />
          </label>
          <More>
            {t(
              '모델은 로컬이어도 검색어는 검색 엔진으로 전송됩니다. 고른 엔진이 막히거나, 결과가 없거나, 검색어와 상관없는 결과를 주면 다른 엔진(DuckDuckGo, Bing, 위 설정을 켰다면 Google, 마지막으로 Wikipedia)에도 보냅니다. "Wikipedia만"은 Wikipedia에만 보냅니다. 페이지는 로그인 정보(쿠키) 없이 읽고, 내 컴퓨터·사내망 주소(localhost, 192.168.x, 그런 주소로 이어지는 이름과 리다이렉트)는 위에 적은 곳이 아니면 읽지 않습니다. 프록시를 쓰면 이름을 DNS-over-HTTPS(Cloudflare)로 조회해 확인합니다. 자동화 탭의 테스트 실행에는 쓰지 않습니다.',
              'Even with a local model, search queries go to a search engine. When the chosen engine blocks, finds nothing or returns unrelated results, they also go to the others (DuckDuckGo, Bing, Google if allowed above, and finally Wikipedia); "Wikipedia only" sends them to Wikipedia alone. Pages are read without your login (no cookies), and local or private addresses (localhost, 192.168.x, names and redirects that lead there) are not read unless listed above; behind a proxy, names are checked with a DNS-over-HTTPS lookup (Cloudflare). Automation runs do not use web search.',
            )}
          </More>
        </>
      )}
    </section>
  );
}

function QuickPromptsEditor({ value, onCommit }: { value: string[]; onCommit: (v: string[]) => void }) {
  const [text, setText] = useState(value.join('\n'));
  useEffect(() => setText(value.join('\n')), [value]);
  const commit = () => {
    const list = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (list.join('\n') !== value.join('\n')) onCommit(list);
  };
  return (
    <>
      <textarea data-testid="quick-prompts" rows={5} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />
      <div className="row">
        <button className="ghost" onClick={() => onCommit(QUICK_PROMPTS[getLang()])}>
          {t('기본값으로', 'Reset to defaults')}
        </button>
      </div>
    </>
  );
}

function BackupButtons({ settings, save }: { settings: Settings; save: (s: Settings) => Promise<void> }) {
  const [status, setStatus] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const exportAll = async () => {
    const automation = (await chrome.storage.local.get('automation')).automation as { text?: string; startUrl?: string; useStartUrl?: boolean } | undefined;
    const data = { app: 'palinurus', version: 1, exportedAt: new Date().toISOString(), settings, automation: automation ? { text: automation.text, startUrl: automation.startUrl, useStartUrl: automation.useStartUrl } : undefined };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `palinurus-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const importAll = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      if ((data?.app !== 'palinurus' && data?.app !== 'browser-pilot') || !data.settings || !Array.isArray(data.settings.providers)) throw new Error(t('Palinurus 설정 파일이 아닙니다.', 'Not a Palinurus settings file.'));
      // Only the fields of the right type come in; anything else keeps the current value.
      const incoming = validSettingsFields(data.settings);
      const providers = [...settings.providers];
      for (const p of incoming.providers) {
        const i = providers.findIndex((x) => x.id === p.id);
        if (i >= 0) providers[i] = p;
        else providers.push(p);
      }
      await save({
        ...settings,
        ...incoming,
        providers,
        activeProviderId: providers.some((p) => p.id === incoming.activeProviderId) ? incoming.activeProviderId : settings.activeProviderId ?? providers[0]?.id,
      });
      const cases = typeof data.automation?.text === 'string' ? data.automation.text : '';
      if (cases) {
        const { automation } = await chrome.storage.local.get('automation');
        const a = data.automation;
        await chrome.storage.local.set({
          automation: {
            ...(automation ?? {}),
            text: cases,
            ...(typeof a.startUrl === 'string' ? { startUrl: a.startUrl } : {}),
            ...(typeof a.useStartUrl === 'boolean' ? { useStartUrl: a.useStartUrl } : {}),
          },
        });
      }
      setStatus(
        t(
          `불러왔습니다: 모델 연결 ${incoming.providers.length}개${cases ? ', 자동화 케이스' : ''}`,
          `Imported: ${incoming.providers.length} model connection${incoming.providers.length === 1 ? '' : 's'}${cases ? ', automation cases' : ''}`,
        ),
      );
    } catch (e) {
      setStatus(`${t('불러오기 실패', 'Import failed')}: ${(e as Error).message}`);
    }
  };
  return (
    <div className="row">
      <button className="ghost" onClick={exportAll} data-testid="backup-export">
        {t('내보내기 (.json)', 'Export (.json)')}
      </button>
      <button className="ghost" onClick={() => fileRef.current?.click()}>
        {t('불러오기', 'Import')}
      </button>
      <input ref={fileRef} type="file" accept="application/json,.json" hidden data-testid="backup-import" onChange={(e) => e.target.files?.[0] && importAll(e.target.files[0])} />
      {status && <small className={status.startsWith(t('불러오기 실패', 'Import failed')) ? 'status bad' : 'status ok'}>{status}</small>}
    </div>
  );
}

export function SettingsView({ settings, save, bridge }: { settings: Settings; save: (s: Settings) => Promise<void>; bridge?: BridgeState }) {
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedServer[] | null>(null);
  /** The connection whose × was pressed: the next press on "Delete" removes it. */
  const [removing, setRemoving] = useState<string | null>(null);

  const upsert = async (p: ProviderConfig) => {
    const exists = settings.providers.some((x) => x.id === p.id);
    const providers = exists ? settings.providers.map((x) => (x.id === p.id ? p : x)) : [...settings.providers, p];
    await save({ ...settings, providers, activeProviderId: exists ? settings.activeProviderId ?? p.id : p.id });
    setEditing(null);
  };

  const detect = async () => {
    setDetecting(true);
    setDetected(null);
    try {
      setDetected(await detectLocalServers(settings.providers));
    } finally {
      setDetecting(false);
    }
  };

  if (editing) return <ProviderForm initial={editing} onSave={upsert} onCancel={() => setEditing(null)} />;

  const sections: [string, string][] = [
    ['models', t('모델', 'Models')],
    ['agent', t('에이전트', 'Agent')],
    ['sites', t('사이트', 'Sites')],
    ['web', t('검색', 'Search')],
    ['mcp', 'MCP'],
    ['quick', t('빠른 작업', 'Quick')],
    ['general', t('일반', 'General')],
  ];

  return (
    <div className="settings">
      <nav className="settings-nav" aria-label={t('설정 항목', 'Settings sections')}>
        {sections.map(([id, label]) => (
          <button key={id} className="chip-btn" data-testid={`settings-nav-${id}`} onClick={() => document.getElementById(`set-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
            {label}
          </button>
        ))}
      </nav>
      <section id="set-models">
        <h3>{t('모델 연결', 'Model connections')}</h3>
        {!settings.providers.length && (
          <div className="card first-run" data-testid="no-provider">
            <b>{t('먼저 AI 모델을 연결하세요', 'Connect an AI model first')}</b>
            <p className="hint small">
              {t(
                'Ollama·LM Studio 같은 로컬 서버가 켜져 있으면 "로컬 LLM 자동 찾기"를 누르세요. Anthropic·OpenAI 같은 API를 쓰려면 "직접 추가"에서 고르고 키를 넣으면 됩니다.',
                'If a local server such as Ollama or LM Studio is running, press "Find local LLM servers". For an API such as Anthropic or OpenAI, pick it under "Add manually" and enter your key.',
              )}
            </p>
          </div>
        )}
        {settings.providers.map((p) => (
          <div key={p.id} className={`card provider ${settings.activeProviderId === p.id ? 'active' : ''}`} data-testid="provider-card">
            <label className="radio">
              <input type="radio" checked={settings.activeProviderId === p.id} onChange={() => save({ ...settings, activeProviderId: p.id })} />
              <span>
                <b>{p.name}</b> <small>{p.model || t('모델 미선택', 'no model picked')}</small>
                <br />
                <small className="muted">
                  {p.baseUrl}
                  {p.vision ? ` · ${t('비전', 'vision')}` : ''}
                </small>
              </span>
            </label>
            <button className="ghost" onClick={() => setEditing(p)}>
              {t('수정', 'Edit')}
            </button>
            {removing === p.id ? (
              <button
                className="danger"
                data-testid="provider-remove-confirm"
                onBlur={() => setRemoving(null)}
                onClick={() => {
                  const providers = settings.providers.filter((x) => x.id !== p.id);
                  // Another connection stays selected; only removing the selected one moves the choice.
                  save({ ...settings, providers, activeProviderId: settings.activeProviderId === p.id ? providers[0]?.id : settings.activeProviderId });
                  setRemoving(null);
                }}
              >
                {t('삭제', 'Delete')}
              </button>
            ) : (
              // Removing a connection also drops its API key: ask once more.
              <button className="ghost" data-testid="provider-remove" onClick={() => setRemoving(p.id)} aria-label={t('삭제', 'Delete')} title={t('이 연결 삭제', 'Remove this connection')}>
                ×
              </button>
            )}
          </div>
        ))}

        <div className="row">
          <button onClick={detect} disabled={detecting} data-testid="detect">
            {detecting ? t('찾는 중…', 'Searching…') : t('🔍 로컬 LLM 자동 찾기', '🔍 Find local LLM servers')}
          </button>
          <select
            value=""
            data-testid="add-preset"
            onChange={(e) => {
              const preset = PRESETS.find((p) => p.key === e.target.value);
              if (preset) setEditing(newProvider(preset));
            }}
          >
            <option value="">{t('+ 직접 추가…', '+ Add manually…')}</option>
            <optgroup label={t('로컬', 'Local')}>
              {PRESETS.filter((p) => p.local).map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </optgroup>
            <optgroup label={t('API 키', 'API key')}>
              {PRESETS.filter((p) => !p.local).map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </optgroup>
          </select>
        </div>

        {detected && (
          <div className="detected" data-testid="detected">
            {!detected.length && <p className="hint">{t('켜져 있는 로컬 서버를 찾지 못했습니다. Ollama / LM Studio 서버가 실행 중인지 확인하세요.', 'No running local server found. Check that Ollama / LM Studio is serving.')}</p>}
            {detected.map((d) => (
              <div key={`${d.preset.key}@${d.baseUrl}`} className="card">
                <b>{d.preset.label}</b> <small className="muted">{d.baseUrl}</small>
                {!d.models.length ? (
                  <div className="row">
                    <small>{d.preset.needsKey ? t('API 키가 필요합니다.', 'Needs an API key.') : t('설치된 모델이 없습니다.', 'No models installed.')}</small>
                    <button className="ghost" onClick={() => setEditing({ ...newProvider(d.preset), baseUrl: d.baseUrl })}>
                      {t('설정', 'Set up')}
                    </button>
                  </div>
                ) : (
                  <div className="model-list">
                    {d.models.map((m) => (
                      <button
                        key={m}
                        className={`chip-btn ${d.loaded?.includes(m) ? 'accent' : ''}`}
                        data-testid="detected-model"
                        title={d.loaded?.includes(m) ? t('서버에 올라가 있음', 'Loaded on the server') : undefined}
                        onClick={() => {
                          // The same server and model already saved: select that connection instead of adding a copy.
                          const same = settings.providers.find((x) => trimSlash(x.baseUrl).toLowerCase() === d.baseUrl.toLowerCase() && sameModel(x.model, m));
                          if (same) return save({ ...settings, activeProviderId: same.id });
                          upsert({ ...newProvider(d.preset, m), baseUrl: d.baseUrl, name: `${d.preset.label}`, ...(d.apiKey ? { apiKey: d.apiKey } : {}) });
                        }}
                      >
                        + {d.loaded?.includes(m) ? '● ' : ''}
                        {m}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <p className="hint small">{t('API 키는 이 컴퓨터의 크롬 확장 저장소에만 저장되며, 해당 API 서버 외에는 전송되지 않습니다.', "API keys are stored only in this browser's extension storage and are sent only to their own API server.")}</p>
      </section>

      <section id="set-agent">
        <h3>{t('에이전트', 'Agent')}</h3>
        <label className="field">
          <span>{t('최대 단계 (한 번의 요청에서 AI가 할 수 있는 행동 수)', 'Max steps (actions the AI may take for one request)')}</span>
          <NumberField min={1} max={100} value={settings.maxSteps} onCommit={(n) => save({ ...settings, maxSteps: n })} data-testid="max-steps" />
        </label>
        <Check checked={settings.autoAttachPage} onChange={(on) => save({ ...settings, autoAttachPage: on })} label={t('메시지마다 현재 페이지 내용을 자동 첨부', 'Attach the current page to every message')} />
        <Check
          testId="confirm-risky"
          checked={settings.confirmRisky !== false}
          onChange={(on) => save({ ...settings, confirmRisky: on })}
          label={t('결제·구매·삭제·전송 버튼은 누르기 전에 물어보기', 'Ask before clicking pay / buy / delete / send buttons')}
          desc={t('채팅 탭과 MCP 클라이언트에 적용됩니다. 자동화 실행은 묻지 않습니다.', 'Applies to the chat tab and MCP clients. Automation runs do not ask.')}
        />
        <Check
          testId="split-tasks"
          checked={settings.splitTasks !== false}
          onChange={(on) => save({ ...settings, splitTasks: on })}
          label={t('긴 요청은 단계로 나눠서 실행', 'Do long requests step by step')}
          desc={t('단계마다 새 대화로 시작하고 앞 단계의 결과만 넘겨서, AI가 처음 지시를 잊지 않습니다.', "Each step starts a fresh conversation with only the earlier steps' results, so the AI keeps the request in view.")}
        />
        <Check
          testId="group-tabs"
          checked={settings.groupTabs !== false}
          onChange={(on) => save({ ...settings, groupTabs: on })}
          label={t('AI가 쓰는 탭을 "🤖 Pilot" 탭 그룹으로 묶기', 'Show the AI\'s tabs as a "🤖 Pilot" tab group')}
          desc={t('그룹에 탭을 끌어 넣거나 빼면 AI 탭에 더하거나 뺍니다.', 'Drag a tab in or out of the group to add or remove it.')}
        />
      </section>

      <SiteLimitSection settings={settings} save={save} />

      <WebSearchSection settings={settings} save={save} />

      <BridgeSection settings={settings} save={save} bridge={bridge} />

      <section id="set-quick">
        <h3>{t('빠른 작업', 'Quick actions')}</h3>
        <p className="hint small">{t('채팅 입력창 위에 버튼으로 표시됩니다. 한 줄에 하나.', 'Shown as buttons above the chat box. One per line.')}</p>
        <QuickPromptsEditor value={effectiveQuickPrompts(settings)} onCommit={(quickPrompts) => save({ ...settings, quickPrompts })} />
      </section>
      <section id="set-general">
        <h3>{t('언어', 'Language')}</h3>
        <select data-testid="language" value={settings.language ?? 'auto'} onChange={(e) => save({ ...settings, language: e.target.value as LangSetting })}>
          <option value="auto">{t('자동 (브라우저 언어)', 'Auto (browser language)')}</option>
          <option value="ko">한국어</option>
          <option value="en">English</option>
        </select>
      </section>
      <section>
        <h3>{t('백업', 'Backup')}</h3>
        <p className="hint small">
          {t(
            '모델 연결, 빠른 작업, 자동화 케이스를 JSON 파일로 저장하거나 다른 컴퓨터에서 불러옵니다. API 키도 포함되니 파일을 안전하게 보관하세요.',
            'Save model connections, quick actions and automation cases to a JSON file, or load them on another computer. API keys are included, so keep the file safe.',
          )}
        </p>
        <BackupButtons settings={settings} save={save} />
      </section>
      <p className="hint small">{t('설정은 바꾸는 즉시 저장됩니다.', 'Changes are saved as you make them.')}</p>
    </div>
  );
}

function ProviderForm({ initial, onSave, onCancel }: { initial: ProviderConfig; onSave: (p: ProviderConfig) => void; onCancel: () => void }) {
  const [p, setP] = useState(initial);
  const [models, setModels] = useState<string[]>([]);
  /** What the server has in memory now (null: it does not say). */
  const [loaded, setLoaded] = useState<string[] | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const preset = PRESETS.find((x) => x.baseUrl === initial.baseUrl) ?? PRESETS.find((x) => x.kind === p.kind);

  const set = (patch: Partial<ProviderConfig>) => setP((x) => ({ ...x, ...patch }));

  const loadModels = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const client = createClient(p);
      const st = client.modelStatus ? await client.modelStatus() : { models: await client.listModels(), loaded: null };
      setModels(st.models);
      setLoaded(st.loaded);
      // A local server answers with its loaded model: pick that one rather than keep a stale name.
      const pick = !p.model || followsLoaded(p) ? pickServed(p, st) : null;
      if (pick) set({ model: pick, vision: VISION_HINT.test(pick) });
      const inMemory = st.loaded?.length ? t(` · 올라간 모델: ${st.loaded.join(', ')}`, ` · loaded: ${st.loaded.join(', ')}`) : '';
      setStatus({ ok: true, text: t(`모델 ${st.models.length}개를 찾았습니다.`, `Found ${st.models.length} model${st.models.length === 1 ? '' : 's'}.`) + inMemory });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setStatus(null);
    const t0 = performance.now();
    try {
      const r = await createClient(p).chat([{ role: 'user', content: 'Reply with just: OK' }], []);
      const served = r.servedModel
        ? t(
            ` — ${p.model} 모델은 서버에 올라가 있지 않아, 지금 올라간 모델(${r.servedModel})이 답했습니다. 그 모델을 고르면 매번 같은 모델로 연결됩니다.`,
            ` — ${p.model} is not loaded on the server, so its loaded model (${r.servedModel}) answered. Pick that model to make this explicit.`,
          )
        : '';
      setStatus({ ok: true, text: `${t('연결 성공', 'Connected')} (${Math.round(performance.now() - t0)}ms): ${r.content.slice(0, 60) || t('(빈 응답)', '(empty reply)')}${served}` });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings form" data-testid="provider-form">
      <h3>{t(`${initial.name} 설정`, `${initial.name} settings`)}</h3>
      {preset?.note && <p className="hint">{t(preset.note.ko, preset.note.en)}</p>}
      <label className="field">
        <span>{t('이름', 'Name')}</span>
        <input value={p.name} onChange={(e) => set({ name: e.target.value })} />
      </label>
      <label className="field">
        <span>{t('API 형식', 'API type')}</span>
        <select value={p.kind} onChange={(e) => set({ kind: e.target.value as ProviderConfig['kind'] })}>
          <option value="ollama">Ollama</option>
          <option value="openai">{t('OpenAI 호환', 'OpenAI-compatible')}</option>
          <option value="anthropic">Anthropic</option>
        </select>
      </label>
      <label className="field">
        <span>{t('주소 (Base URL)', 'Base URL')}</span>
        <input data-testid="base-url" value={p.baseUrl} onChange={(e) => set({ baseUrl: e.target.value.trim() })} />
      </label>
      <label className="field">
        <span>
          {t('API 키', 'API key')} {preset?.needsKey ? '' : t('(선택)', '(optional)')}{' '}
          {preset?.keyUrl && (
            <a href={preset.keyUrl} target="_blank" rel="noreferrer">
              {t('키 발급 ↗', 'Get a key ↗')}
            </a>
          )}
        </span>
        <div className="row tight">
          <input
            data-testid="api-key"
            type={showKey ? 'text' : 'password'}
            placeholder={preset?.keyHint ?? ''}
            value={p.apiKey ?? ''}
            onChange={(e) => set({ apiKey: e.target.value.trim() || undefined })}
            autoComplete="off"
          />
          <button className="ghost" onClick={() => setShowKey(!showKey)}>
            {showKey ? t('숨김', 'Hide') : t('보기', 'Show')}
          </button>
        </div>
      </label>
      <label className="field">
        <span>{t('모델', 'Model')}</span>
        <div className="row tight">
          <input
            data-testid="model"
            list="model-options"
            value={p.model}
            placeholder={t('모델 이름', 'model name')}
            onChange={(e) => set({ model: e.target.value, vision: VISION_HINT.test(e.target.value) || p.vision })}
          />
          <datalist id="model-options">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button className="ghost" onClick={loadModels} disabled={busy} data-testid="load-models">
            {t('불러오기', 'Load')}
          </button>
        </div>
      </label>
      {models.length > 0 && (
        // The datalist only shows names matching what is typed; these show them all.
        <div className="model-list" data-testid="model-choices">
          {models.map((m) => {
            const inMemory = !!loaded?.some((x) => sameModel(m, x));
            return (
              <button
                key={m}
                className={`chip-btn ${sameModel(p.model, m) ? 'active' : ''}`}
                data-testid="model-choice"
                title={inMemory ? t('서버에 올라가 있음', 'Loaded on the server') : undefined}
                onClick={() => set({ model: m, vision: VISION_HINT.test(m) })}
              >
                {inMemory ? '● ' : ''}
                {m}
              </button>
            );
          })}
        </div>
      )}
      {p.kind !== 'anthropic' && isLocalUrl(p.baseUrl) && (
        <Check
          testId="follow-loaded"
          checked={p.followLoaded !== false}
          onChange={(on) => set({ followLoaded: on })}
          label={t('서버에 올라간 모델 따라가기', 'Follow the loaded model')}
          desc={t('Unsloth Studio·LM Studio·Ollama에서 올린 모델로 실행 전에 자동으로 바꿉니다.', 'Switches to the model loaded in Unsloth Studio, LM Studio or Ollama before each run.')}
        />
      )}
      <Check checked={!!p.vision} onChange={(on) => set({ vision: on })} label={t('비전 모델', 'Vision model')} desc={t('스크린샷도 함께 보내고, 이미지 번역에 쓸 수 있습니다.', 'Screenshots are sent too, and it can translate images.')} />
      {p.kind === 'ollama' && (
        <label className="field">
          <span>{t('컨텍스트 길이 (num_ctx) — 클수록 긴 페이지 처리, 메모리 더 사용', 'Context length (num_ctx) — larger handles long pages but uses more memory')}</span>
          <input type="number" step={1024} min={2048} value={p.numCtx ?? 16384} onChange={(e) => set({ numCtx: Number(e.target.value) || 16384 })} />
        </label>
      )}
      {p.kind === 'openai' && isLocalUrl(p.baseUrl) && (
        <label className="field">
          <span>{t('서버의 컨텍스트 길이 (선택) — 알면 거의 찼을 때 경고해 줍니다', 'Server context length (optional) — lets the panel warn when it is nearly full')}</span>
          <input
            type="number"
            step={1024}
            min={2048}
            placeholder={t('예: 32768', 'e.g. 32768')}
            value={p.numCtx ?? ''}
            onChange={(e) => set({ numCtx: e.target.value === '' ? undefined : Number(e.target.value) || undefined })}
          />
        </label>
      )}
      {(p.kind === 'ollama' || (p.kind === 'openai' && isLocalUrl(p.baseUrl))) && (
        <Check
          testId="think"
          checked={!!p.think}
          onChange={(on) => set({ think: on })}
          label={t('생각 모드', 'Thinking mode')}
          desc={
            t('qwen3 같은 추론 모델용: 단계당 느려지지만 판단이 정확해집니다.', 'For reasoning models such as qwen3: slower per step, better decisions.') +
            (p.kind === 'openai' ? t(' llama.cpp/vLLM/Unsloth 서버의 enable_thinking입니다.', ' This is enable_thinking on llama.cpp/vLLM/Unsloth servers.') : '')
          }
        />
      )}
      <label className="field">
        <span>{t('온도 (temperature) — 비우면 서버 기본값', 'Temperature — leave empty for the server default')}</span>
        <input
          type="number"
          step={0.1}
          min={0}
          max={2}
          placeholder={t('기본값', 'default')}
          value={p.temperature ?? ''}
          onChange={(e) => set({ temperature: e.target.value === '' ? undefined : Math.max(0, Number(e.target.value)) })}
        />
      </label>
      {status && (
        <div className={status.ok ? 'status ok' : 'status bad'} data-testid="provider-status">
          {status.text}
        </div>
      )}
      <div className="row">
        <button className="ghost" onClick={test} disabled={busy || !p.model} data-testid="test-conn">
          {t('연결 테스트', 'Test connection')}
        </button>
        <span className="spacer" />
        <button className="ghost" onClick={onCancel}>
          {t('취소', 'Cancel')}
        </button>
        <button onClick={() => onSave(p)} disabled={!p.model || !p.baseUrl} data-testid="save-provider">
          {t('저장', 'Save')}
        </button>
      </div>
    </div>
  );
}
