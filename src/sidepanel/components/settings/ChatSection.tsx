import { t } from '../../../lib/i18n';
import { effectiveQuickPrompts, type Settings } from '../../../lib/settings';
import { Check, LimitField } from './fields';
import { QuickPromptsEditor } from './QuickPromptsEditor';
import { PageDetailField } from './PageDetailField';
import { StartWithField } from './StartWithField';
import type { TerminalController } from '../../terminal-hook';

interface SectionProps {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
  /** The helper's state: which CLIs the "시작할 AI" list can offer. */
  terminal?: Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'>;
}

/** How a chat request is carried out and shown. */
export function ChatSection({ settings, save, terminal }: SectionProps) {
  return (
    <>
      <section id="set-session-screen">
        <Check
          testId="session-screen"
          checked={!!settings.sessionScreen}
          onChange={(on) => save({ ...settings, sessionScreen: on })}
          label={t('세션 화면', 'Session screen')}
          desc={t('여러 채팅, 프로젝트 폴더 권한, 채팅 안의 터미널 세션 탭과 보호된 Codex·Claude Code의 대화 보기를 씁니다. 끄면 예전 화면(터미널 상단 탭)으로 돌아갑니다.', 'Multiple chats, project folder rights, terminal sessions as tabs of the chat and chat for protected Codex and Claude Code sessions. Off: the old screen with the Terminal top tab.')}
        />
      </section>
      {settings.sessionScreen && (
        <section id="set-start-with">
          <StartWithField settings={settings} save={save} terminal={terminal} />
          <Check
            testId="notify-waits"
            checked={settings.notifyWaits !== false}
            onChange={(on) => save({ ...settings, notifyWaits: on })}
            label={t('세션이 기다리면 알림 보내기', 'Notify when a session waits')}
            desc={t('승인, 도움, 막힘, 끝난 위임이 있으면 Chrome 알림으로 알립니다. 아이콘 배지와 탭 묶음 표시는 항상 켜져 있습니다.', 'A Chrome notification for an approval, a request for help, a stuck run or a finished delegate. The icon badge and the tab group mark are always on.')}
          />
        </section>
      )}
      <section id="set-agent">
        <Check checked={settings.autoAttachPage} onChange={(on) => save({ ...settings, autoAttachPage: on })} label={t('페이지 자동 첨부', 'Attach the page')} desc={t('메시지마다 현재 페이지 내용을 함께 보냅니다.', 'Sends the current page with every message.')} />
        <Check
          testId="split-tasks"
          checked={settings.splitTasks !== false}
          onChange={(on) => save({ ...settings, splitTasks: on })}
          label={t('긴 요청은 단계별로 실행', 'Do long requests step by step')}
          desc={t('단계마다 새 대화로 시작하고 앞 단계의 결과만 넘겨서, AI가 처음 지시를 잊지 않습니다.', "Each step starts a fresh conversation with only the earlier steps' results, so the AI keeps the request in view.")}
        />
        <Check
          testId="group-tabs"
          checked={settings.groupTabs !== false}
          onChange={(on) => save({ ...settings, groupTabs: on })}
          label={t('AI가 쓰는 탭을 그룹으로 묶기', "Group the AI's tabs")}
          desc={t('그룹 이름에 모델과 하는 일이 보입니다. 탭을 그룹에 끌어 넣거나 빼면 AI 탭에 더하거나 뺍니다.', 'The group shows the model and what it does. Drag a tab in or out of the group to add or remove it.')}
        />
        <PageDetailField settings={settings} save={save} />
      </section>
      <section id="set-activity">
        <h3>{t('AI 작업 표시', 'Showing the AI at work')}</h3>
        <p className="hint small">{t('채팅과 MCP에 적용됩니다. AI가 찍는 스크린샷에는 보이지 않습니다.', "For the chat and MCP. Never in the AI's screenshots.")}</p>
        <Check
          testId="activity-border"
          checked={settings.activityBorder !== false}
          onChange={(on) => save({ ...settings, activityBorder: on })}
          label={t('작업 중인 탭에 테두리 표시', 'Border around the tab in use')}
          desc={t('AI가 쓰는 탭 가장자리가 은은하게 빛나고, 아래에 누가 무엇을 하는지 보입니다. 다른 탭으로 옮기면 잠깐 크게 알려 줍니다.', 'The edge of the tab the AI uses glows, with who is doing what at the bottom. Moving to another tab is announced briefly.')}
        />
        <Check
          testId="ai-cursor"
          checked={settings.aiCursor !== false}
          onChange={(on) => save({ ...settings, aiCursor: on })}
          label={t('AI 커서 보이기', "Show the AI's cursor")}
          desc={t('클릭하기 전에 커서가 그 자리로 움직여서 무엇을 누르는지 보입니다.', 'Before a click the cursor moves there, so you see what it presses.')}
        />
        <Check
          testId="smooth-scroll"
          checked={settings.smoothScroll !== false}
          onChange={(on) => save({ ...settings, smoothScroll: on })}
          label={t('부드럽게 스크롤', 'Scroll smoothly')}
          desc={t('한 번에 건너뛰지 않고 조금씩 내려가서 어디로 가는지 따라갈 수 있습니다.', 'Scrolls in small steps instead of one jump, so you can follow along.')}
        />
        <label className="field">
          <span>{t('움직임 속도', 'Motion speed')}</span>
          <select data-testid="motion-speed" value={settings.motionSpeed ?? 'normal'} onChange={(e) => save({ ...settings, motionSpeed: e.target.value === 'fast' ? 'fast' : 'normal' })}>
            <option value="normal">{t('보통 (클릭마다 0.3초)', 'Normal (0.3 s per click)')}</option>
            <option value="fast">{t('빠르게 (클릭마다 0.15초)', 'Fast (0.15 s per click)')}</option>
          </select>
        </label>
      </section>
      <section id="set-quick">
        <h3>{t('빠른 작업 버튼', 'Quick action buttons')}</h3>
        <p className="hint small">{t('채팅 입력창 위에 버튼으로 표시됩니다. 한 줄에 하나.', 'Shown as buttons above the chat box. One per line.')}</p>
        <QuickPromptsEditor value={effectiveQuickPrompts(settings)} onCommit={(quickPrompts) => save({ ...settings, quickPrompts })} />
      </section>
      <details className="fold">
        <summary>{t('응답 표시', 'How replies are shown')}</summary>
        <div className="fold-body">
          <Check
            testId="stream-toggle"
            checked={settings.stream !== false}
            onChange={(on) => save({ ...settings, stream: on })}
            label={t('답변을 생성되는 대로 보기', 'Show replies as they are written')}
            desc={t('모델이 생성하는 글과 생각을 실시간으로 보여줍니다.', 'Show the reply and thinking as the model generates them.')}
          />
          <Check
            testId="show-reasoning"
            checked={settings.showReasoning !== false}
            onChange={(on) => save({ ...settings, showReasoning: on })}
            label={t('생각 과정 표시', 'Show reasoning')}
            desc={t('추론 모델이 보낸 생각 과정을 접이식으로 보여줍니다.', 'Show the collapsible reasoning block from thinking models.')}
          />
          <Check
            testId="show-speed"
            checked={settings.showSpeed !== false}
            onChange={(on) => save({ ...settings, showSpeed: on })}
            label={t('토큰·속도 표시', 'Show tokens and speed')}
            desc={t('실행 요약에 입·출력 토큰, 초당 토큰(tok/s), 첫 토큰 시간을 표시합니다.', 'Include input/output tokens, tok/s and time to first token in the run summary.')}
          />
        </div>
      </details>
      <details className="fold" open={settings.stepLimit != null}>
        <summary>{t('고급', 'Advanced')}</summary>
        <div className="fold-body">
          <label className="field">
            <span>{t('최대 단계 수 (한 요청에서 AI가 할 수 있는 행동 수, 비우면 제한 없음)', 'Max steps (actions the AI may take for one request; empty: no limit)')}</span>
            <LimitField min={1} value={settings.stepLimit} onCommit={(n) => save({ ...settings, stepLimit: n })} data-testid="max-steps" />
          </label>
          <p className="hint small">
            {t(
              'AI가 같은 동작을 해서 같은 결과를 계속 얻으면 한 번 다른 방법을 쓰라고 알려 주고, 그래도 반복하면 멈춥니다.',
              'If the AI keeps doing the same thing with the same result, it is told once to try something else, and stopped if it repeats again.',
            )}
          </p>
        </div>
      </details>
    </>
  );
}

