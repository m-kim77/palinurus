import { scopeHost } from '../../../lib/browser/fixed-headers';
import { t } from '../../../lib/i18n';
import { publicSuffixRawSites, rawRequestSites } from '../../../lib/settings';
import type { Settings } from '../../../lib/settings';
import { clampCap, clampPerSecond, RESEND_CAP_MAX, RESEND_CAP_MIN, RESEND_PER_SECOND_MAX, RESEND_PER_SECOND_MIN } from '../../../lib/recon/limiter';
import { Check, CommitText, NumberField } from './fields';

interface DeveloperSectionProps {
  settings: Settings;
  save: (s: Settings) => void;
}

/** Switches most people never need: the Developer tools tab and the optional tool groups. */
export function DeveloperSection({ settings, save }: DeveloperSectionProps) {
  const ignoredSites = rawRequestSites(settings).filter((s) => !scopeHost(s));
  const suffixSites = publicSuffixRawSites(settings);
  return (
    <section id="set-dev" data-testid="developer-settings">
      <h3>{t('개발자 기능', 'Developer features')}</h3>
      <Check
        testId="show-devtools"
        checked={!!settings.showDevtools}
        onChange={(on) => save({ ...settings, showDevtools: on })}
        label={t('개발자 도구 탭 보이기', 'Show the Developer tools tab')}
        desc={t('페이지가 보낸 요청과 콘솔 오류를 보고 복사합니다. 꺼도 기록은 계속됩니다.', 'See and copy the requests the page sent and its console errors. Recording goes on while it is hidden.')}
      />
      <Check
        testId="tool-group-qa"
        checked={!!settings.toolGroups?.qa}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, qa: on }, linkCheck: undefined })}
        label={t('QA 도구 (링크 점검 · 접근성 · 콘솔 · 요청 조회)', 'QA tools (link check, accessibility, console, requests)')}
        desc={t(
          '채팅과 MCP에서 check_links, check_accessibility, get_console, list_requests, get_request 도구를 켭니다. 자동화 화면에서는 항상 켜져 있습니다.',
          'Enables check_links, check_accessibility, get_console, list_requests and get_request in Chat and MCP. Always on in Automation.',
        )}
      />
      <Check
        testId="tool-group-dev"
        checked={!!settings.toolGroups?.dev}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, dev: on } })}
        label={t('JavaScript 실행 도구 (evaluate_js)', 'JavaScript tool (evaluate_js)')}
        desc={t('페이지에서 JavaScript 식을 실행합니다. 채팅과 MCP에서는 실행할 때마다 코드를 보여주고 확인을 받습니다(안전과 통제 → 권한에서 항상 허용으로 바꿀 수 있습니다).', 'Evaluates a JavaScript expression in the page. Asks for confirmation showing the code in Chat and MCP (Safety and control → Permissions can set it to always allowed).')}
      />
      <Check
        testId="tool-group-recon"
        checked={!!settings.toolGroups?.recon}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, recon: on } })}
        label={t('Recon 도구 (요청 다시 보내기 · 엔드포인트 지도 · 보안 헤더 점검)', 'Recon tools (resend requests, endpoint map, security headers)')}
        desc={t(
          '이 도구는 사용자의 로그인으로 요청을 보냅니다. 테스트가 허락된 사이트에서만 켜세요. 채팅과 MCP에서 resend_request, compare_access(보내기)와 endpoint_map, check_security_headers, get_storage, search_sources, get_source, list_sockets, get_frames(읽기만)를 켜고, 이 도구들이 받는 요청 id를 위해 list_requests와 get_request도 켭니다. GET이 아닌 요청은 매번 확인을 받고, 자동화에는 들어가지 않습니다. 다른 계정 비교용 신원은 개발자 도구 → 다시 보내기에서 저장합니다.',
          "These tools send requests with your login: turn them on only for sites you are allowed to test. Enables resend_request and compare_access (they send) and endpoint_map, check_security_headers, get_storage, search_sources, get_source, list_sockets and get_frames (read only) in Chat and MCP, with list_requests and get_request for the request ids they take. Anything but GET asks first; never offered in Automation. Identities for comparing another account are saved under Developer tools → Resend.",
        )}
      />
      {settings.toolGroups?.recon && (
        <div className="row" data-testid="recon-limits">
          <label className="field">
            <span>{t('초당 다시 보내기', 'Resends per second')}</span>
            <NumberField min={RESEND_PER_SECOND_MIN} max={RESEND_PER_SECOND_MAX} value={clampPerSecond(settings.resendPerSecond)} onCommit={(n) => save({ ...settings, resendPerSecond: clampPerSecond(n) })} data-testid="resend-per-second" />
          </label>
          <label className="field">
            <span>{t('대화·MCP 세션당 최대', 'Most per conversation or MCP session')}</span>
            <NumberField min={RESEND_CAP_MIN} max={RESEND_CAP_MAX} value={clampCap(settings.resendCap)} onCommit={(n) => save({ ...settings, resendCap: clampCap(n) })} data-testid="resend-cap" />
          </label>
        </div>
      )}
      <label className="field">
        <span>{t('AI에게 요청을 원본 그대로 보여 줄 사이트', 'Sites whose requests the AI sees unmasked')}</span>
        <CommitText multiline testId="raw-request-sites" value={settings.rawRequestSites ?? ''} onCommit={(v) => save({ ...settings, rawRequestSites: v || undefined })} placeholder={'staging.example.com\nlocalhost:3000'} />
      </label>
      {ignoredSites.length > 0 && (
        <div className="status bad" data-testid="raw-request-ignored">
          {t(`사이트 하나로 읽을 수 없어 무시됩니다: ${ignoredSites.join(', ')}`, `Not one site, so ignored: ${ignoredSites.join(', ')}`)}
        </div>
      )}
      {suffixSites.length > 0 && (
        <div className="status bad" data-testid="raw-request-public-suffix">
          {t(
            `여러 사이트가 함께 쓰는 공개 접미사라 무시됩니다: ${suffixSites.join(', ')}. 사이트 하나를 적으세요(예: staging.example.co.uk, alice.github.io).`,
            `A public suffix that many unrelated sites share, so ignored: ${suffixSites.join(', ')}. Write one site instead (e.g. staging.example.co.uk, alice.github.io).`,
          )}
        </div>
      )}
      <p className={`hint small${settings.rawRequestSites ? ' warn' : ''}`} data-testid="raw-request-warning">
        {t(
          '한 줄에 사이트 하나. 비워 두면 list_requests와 get_request는 쿠키·토큰·비밀번호를, get_html과 "자세히" 페이지 읽기는 숨은 입력과 토큰처럼 보이는 값을 항상 가립니다. 여기 적은 사이트의 요청은 가리지 않고 모델에게 넘어가므로, 클라우드 모델이나 MCP 클라이언트를 쓰면 그 값이 그 회사로 전송됩니다. 테스트 서버에만 쓰세요.',
          'One site per line. Left empty, list_requests and get_request always hide cookies, tokens and passwords, and get_html and the full page detail hide hidden inputs and token-like values. Requests to the sites written here reach the model unmasked, so with a cloud model or an MCP client those values are sent to that company. Use it for test servers only.',
        )}
      </p>
    </section>
  );
}
