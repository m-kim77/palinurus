import { t } from '../../../lib/i18n';
import { sitePolicy, type Settings, type SiteLimitSettings } from '../../../lib/settings';
import { Check, CommitText, More } from './fields';

export function SiteLimitSection({ settings, save }: { settings: Settings; save: (s: Settings) => void }) {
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
        testId="tool-group-qa"
        checked={!!settings.toolGroups?.qa}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, qa: on }, linkCheck: undefined })}
        label={t('QA 도구 그룹 (링크 점검 · 접근성 · 콘솔)', 'QA tool group (link check, accessibility, console)')}
        desc={t('채팅과 MCP에서 check_links, check_accessibility, get_console 도구를 켭니다. 자동화 탭에서는 항상 켜져 있습니다.', 'Enables check_links, check_accessibility and get_console in Chat and MCP. Always on in Automation.')}
      />
      <Check
        testId="tool-group-dev"
        checked={!!settings.toolGroups?.dev}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, dev: on } })}
        label={t('개발자 도구 그룹 (evaluate_js)', 'Developer tool group (evaluate_js)')}
        desc={t('페이지에서 JavaScript 식을 실행합니다. 채팅과 MCP에서는 실행할 때마다 코드를 보여주고 확인을 받습니다.', 'Evaluates a JavaScript expression in the page. Always asks for confirmation showing the code in Chat and MCP.')}
      />
    </section>
  );
}
