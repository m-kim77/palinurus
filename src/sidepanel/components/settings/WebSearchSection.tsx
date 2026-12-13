import { t } from '../../../lib/i18n';
import { sitePolicy, webEnabled, type Settings, type WebSettings } from '../../../lib/settings';
import { Check, CommitText, NumberField } from './fields';
import { Info } from './Info';

export function WebSearchSection({ settings, save }: { settings: Settings; save: (s: Settings) => void }) {
  const w = settings.web ?? {};
  const set = (patch: Partial<WebSettings>) => save({ ...settings, web: { ...w, ...patch } });
  const on = webEnabled(settings);
  const engine = w.engine ?? 'auto';
  return (
    <section id="set-web" data-testid="web-settings">
      <h3>
        {t('웹 검색', 'Web search')}
        <Info>
          {t(
            '모델은 로컬이어도 검색어는 검색 엔진으로 전송됩니다. SearXNG나 Brave Search API를 설정하면 백그라운드 탭 없이 바로 검색합니다. 봇 확인(CAPTCHA)이 뜨면 우회하지 않고 다른 엔진을 쓰거나 사용자에게 안내합니다. 페이지는 로그인 정보(쿠키) 없이 읽고, 내 컴퓨터·사내망 주소(localhost, 192.168.x, 그런 주소로 이어지는 이름과 리다이렉트)는 위에 적은 곳이 아니면 읽지 않습니다.',
            'Even with a local model, search queries go to a search engine. Configuring SearXNG or Brave Search API searches without opening a background tab. Bot checks (CAPTCHA) are never bypassed—another engine is tried or the user is informed. Pages are read without your cookies, and local/private addresses are blocked unless explicitly listed above.',
          )}
        </Info>
      </h3>
      {sitePolicy(settings) && <p className="hint small warn">{t('사이트 제한이 켜져 있어 웹 검색은 쓰지 않습니다.', 'Web search is not used while the site limit is on.')}</p>}
      <Check
        testId="web-enabled"
        checked={on}
        onChange={(v) => set({ enabled: v })}
        label={t('채팅에서 AI가 필요하면 웹을 검색하고 페이지를 읽게 하기', 'Let the chat AI search the web and read pages when it needs to')}
        desc={t('입력창의 "웹 검색" 버튼과 같습니다. 모델이 로컬이어도 검색어는 검색 엔진으로 전송됩니다.', 'Same as the Web search button in the chat box. Even with a local model, search queries go to a search engine.')}
      />
      {on && (
        <>
          <label className="field">
            <span>{t('검색 엔진', 'Search engine')}</span>
            <select data-testid="web-engine" value={engine} onChange={(e) => set({ engine: e.target.value as WebSettings['engine'] })}>
              <option value="auto">{t('자동 (설정한 API 우선 → Google 백그라운드 탭)', 'Auto (configured API first → Google background tab)')}</option>
              <option value="google">{t('Google (백그라운드 탭)', 'Google (background tab)')}</option>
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
            label={t('백그라운드 탭으로 Google 검색 허용', 'Allow Google search in a background tab')}
            desc={t(
              'API 키나 SearXNG가 없을 때 백그라운드 탭에서 검색 결과를 추출한 뒤 닫습니다. Google 계정에 로그인돼 있으면 검색 기록에 남을 수 있습니다.',
              'Opens a background tab to read search results when no API/SearXNG is configured, then closes it. If signed in to Google, queries may appear in your search history.',
            )}
          />
          {engine === 'google' && w.useTabs === false && (
            <p className="hint small warn">
              {t(
                '백그라운드 탭 검색이 꺼져 있어 Google 검색은 실행되지 않습니다. 위 옵션을 켜거나 SearXNG / Brave Search API를 선택하세요.',
                'Google search is disabled while background tab search is turned off. Turn on the option above or pick SearXNG / Brave Search API.',
              )}
            </p>
          )}
          <label className="field">
            <span>{t('제외할 사이트 (한 줄에 하나, 예: example.com)', 'Sites to leave out (one per line, e.g. example.com)')}</span>
            <CommitText multiline testId="web-blocked" placeholder="example.com" value={w.blocked ?? ''} onCommit={(v) => set({ blocked: v || undefined })} />
          </label>
          <label className="field">
            <span>{t('읽어도 되는 사내망·로컬 주소 (한 줄에 하나, 예: wiki.mycompany.local)', 'Local or intranet hosts it may read anyway (one per line, e.g. wiki.mycompany.local)')}</span>
            <CommitText multiline testId="web-allow" placeholder="wiki.mycompany.local" value={w.allowHosts ?? ''} onCommit={(v) => set({ allowHosts: v || undefined })} />
          </label>
        </>
      )}
    </section>
  );
}
