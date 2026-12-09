import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { Check } from './fields';

interface DeveloperSectionProps {
  settings: Settings;
  save: (s: Settings) => void;
}

/** Switches most people never need: the Developer tools tab and the optional tool groups. */
export function DeveloperSection({ settings, save }: DeveloperSectionProps) {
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
        label={t('QA 도구 (링크 점검 · 접근성 · 콘솔)', 'QA tools (link check, accessibility, console)')}
        desc={t('채팅과 MCP에서 check_links, check_accessibility, get_console 도구를 켭니다. 자동화 탭에서는 항상 켜져 있습니다.', 'Enables check_links, check_accessibility and get_console in Chat and MCP. Always on in Automation.')}
      />
      <Check
        testId="tool-group-dev"
        checked={!!settings.toolGroups?.dev}
        onChange={(on) => save({ ...settings, toolGroups: { ...settings.toolGroups, dev: on } })}
        label={t('JavaScript 실행 도구 (evaluate_js)', 'JavaScript tool (evaluate_js)')}
        desc={t('페이지에서 JavaScript 식을 실행합니다. 채팅과 MCP에서는 실행할 때마다 코드를 보여주고 확인을 받습니다.', 'Evaluates a JavaScript expression in the page. Always asks for confirmation showing the code in Chat and MCP.')}
      />
    </section>
  );
}
