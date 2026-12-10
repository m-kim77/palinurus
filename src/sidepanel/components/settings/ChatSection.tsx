import { useState } from 'react';
import { t } from '../../../lib/i18n';
import { effectiveQuickPrompts, type Settings } from '../../../lib/settings';
import { Check, LimitField } from './fields';
import { QuickPromptsEditor } from './QuickPromptsEditor';

interface SectionProps {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
}

/** How a chat request is carried out and shown. */
export function ChatSection({ settings, save }: SectionProps) {
  return (
    <>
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
          desc={t('"🤖 Pilot" 탭 그룹에 탭을 끌어 넣거나 빼면 AI 탭에 더하거나 뺍니다.', 'Drag a tab in or out of the "🤖 Pilot" tab group to add or remove it.')}
        />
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

/** Asking before a risky action. Turning it off takes a second, deliberate press. */
export function ConfirmRiskySetting({ settings, save }: SectionProps) {
  const [confirmingOff, setConfirmingOff] = useState(false);
  const on = settings.confirmRisky !== false;
  return (
    <>
      <Check
        testId="confirm-risky"
        checked={on}
        onChange={(next) => {
          if (next) {
            setConfirmingOff(false);
            return save({ ...settings, confirmRisky: true });
          }
          setConfirmingOff(true);
        }}
        label={t('위험한 동작 전에 묻기', 'Ask before risky actions')}
        desc={t('결제·구매·삭제·전송 버튼을 누르기 전에 묻습니다. 채팅과 MCP에 적용되고, 자동화 실행은 묻지 않습니다.', 'Asks before clicking pay / buy / delete / send buttons. Applies to chat and MCP; automation runs do not ask.')}
      />
      {confirmingOff && on && (
        <div className="warn-box" role="alertdialog" data-testid="confirm-risky-warning">
          <b>{t('동작 전 확인을 끌까요?', 'Turn off asking?')}</b>
          <p>{t('끄면 AI가 결제·삭제·전송 버튼을 확인 없이 누를 수 있습니다.', 'When off, the AI may click pay, delete and send buttons without asking.')}</p>
          <div className="row tight end">
            <button className="ghost small-btn" data-testid="confirm-risky-keep" onClick={() => setConfirmingOff(false)}>
              {t('확인 유지', 'Keep asking')}
            </button>
            <button
              className="danger small-btn"
              data-testid="confirm-risky-off"
              onClick={() => {
                setConfirmingOff(false);
                void save({ ...settings, confirmRisky: false });
              }}
            >
              {t('확인 끄기', 'Turn off')}
            </button>
          </div>
        </div>
      )}
      <Check
        testId="always-ask-pay"
        checked={on && settings.alwaysAskPay !== false}
        disabled={!on}
        onChange={(next) => save({ ...settings, alwaysAskPay: next })}
        label={t('결제·구매는 항상 묻기', 'Always ask before paying or buying')}
        desc={t(
          '‘이번 세션 동안 허용’을 눌렀거나 ‘항상 허용’한 사이트에서도 결제·구매 버튼은 매번 묻습니다. 끄면 그런 곳에서는 묻지 않고 누릅니다.',
          'Pay and buy buttons are asked about every time, also after “Allow this session” and on always-allowed sites. When off, they are clicked there without asking.',
        )}
      />
    </>
  );
}
