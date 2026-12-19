import { Check } from '../settings/fields';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { NAMED_LEVELS, levelText, type AllowKind, type Autonomy, type NamedLevel } from '../../../lib/autoallow/rules';
import { autoAllow, loadRules, onRulesChange, removeRule, saveRule, type AutoAllowState } from '../../../lib/autoallow/store';
import type { UserRule } from '../../../lib/autoallow/user-rules';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { AllowLog } from './AllowLog';
import { LevelChips } from './LevelChips';
import { ChipWarning, LevelWarning, WEIGHTY_KINDS, alwaysAsked } from './LevelWarning';
import { originOfUrl } from '../../../lib/agent/allow';
import { UserRulesList } from './UserRulesList';
import { Info } from '../settings/Info';

const subscribe = (l: () => void) => autoAllow.subscribe(l);
const snapshot = () => autoAllow.state;

export function useAutoAllow(): AutoAllowState {
  return useSyncExternalStore(subscribe, snapshot);
}

/** The site of the tab in front of this window (the one beside the side panel), or '' for a page that is not a website. */
async function activeTabSite(): Promise<string> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return originOfUrl(tab?.url) ?? '';
}

/** The user's rules as stored, kept up to date when this panel or another changes them. */
function useRules(): UserRule[] {
  const [rules, setRules] = useState<UserRule[]>([]);
  useEffect(() => {
    let live = true;
    const read = () =>
      void loadRules().then(
        (next) => live && setRules(next),
        () => live && setRules([]),
      );
    read();
    const stop = onRulesChange(read);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return rules;
}

/** Across the top of the panel, whatever tab is shown, when the level went back to asking by itself. */
export function AutoAllowBar({ onOpen }: { onOpen: () => void }) {
  const state = useAutoAllow();
  if (!state.ended) return null;
  return (
    <div className="intercept-bar" data-testid="auto-allow-ended" role="status">
      <span className="grow">{state.ended}</span>
      <button className="link" data-testid="auto-allow-bar-open" onClick={onOpen}>
        {t('설정', 'Settings')}
      </button>
      <button className="link" data-testid="auto-allow-ended-close" onClick={() => autoAllow.dismissEnded()}>
        {t('닫기', 'Close')}
      </button>
    </div>
  );
}

interface LevelRowProps {
  level: Autonomy;
  current: Autonomy;
  onPick: (level: Autonomy) => void;
}

function LevelRow({ level, current, onPick }: LevelRowProps) {
  const text = levelText(level);
  return (
    <label className={`lvl-row${level === current ? ' on' : ''}`}>
      <input type="radio" name="autonomy" data-testid={`autonomy-${level}`} checked={level === current} onChange={() => onPick(level)} />
      <span className="set-main">
        <span className="set-title">
          {text.name}
          {level === 'low' && <span className="pill plain">{t('기본', 'Default')}</span>}
        </span>
        <span className="set-desc">{text.desc}</span>
      </span>
    </label>
  );
}

interface AutonomySectionProps {
  settings: Settings;
  save: (s: Settings) => Promise<void> | void;
}

/** A level that takes a second, deliberate press, as turning a safeguard off does elsewhere. */
const needsWarning = (level: NamedLevel): level is 'high' | 'full' => level === 'high' || level === 'full';

/**
 * Settings → Safety: how much the AI may do without asking, for every site at once, plus the
 * user's own rules for single buttons. Like every other setting it takes effect when picked; the
 * loosest levels take a second, deliberate press.
 */
export function AutonomySection({ settings, save }: AutonomySectionProps) {
  const { level, kinds } = useAutoAllow();
  const rules = useRules();
  const [warning, setWarning] = useState<'high' | 'full' | null>(null);
  const [chipWarning, setChipWarning] = useState<AllowKind | null>(null);
  /** A change is being saved: the chips and the confirm buttons wait, so two quick presses cannot undo each other. */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** "Ask before risky actions" was switched off in an older version: nothing is asked at all then. */
  const notAsking = settings.confirmRisky === false;

  const run = async (job: () => Promise<void>) => {
    if (busy) return;
    setWarning(null);
    setChipWarning(null);
    setError(null);
    setBusy(true);
    try {
      await job();
      // A level means asking as it says: the older switches that asked less are put back.
      if (notAsking || settings.alwaysAskPay === false) await save({ ...settings, confirmRisky: true, alwaysAskPay: undefined });
    } catch (e) {
      setError(t(`바꾸지 못했습니다: ${(e as Error).message}`, `Could not change it: ${(e as Error).message}`));
    } finally {
      setBusy(false);
    }
  };
  const pick = (next: Autonomy) => {
    if (next === 'custom' || next === level) return;
    if (needsWarning(next)) return setWarning(next);
    void run(() => autoAllow.setLevel(next));
  };
  const toggle = (kind: AllowKind) => {
    // Moving a hard-to-undo kind to "Runs right away" takes a second press; moving one back is one press.
    if (!kinds.includes(kind) && WEIGHTY_KINDS.includes(kind)) return setChipWarning(kind);
    void run(() => autoAllow.toggleKind(kind));
  };
  const shown: readonly Autonomy[] = level === 'custom' ? [...NAMED_LEVELS, 'custom'] : NAMED_LEVELS;

  return (
    <section id="set-autoallow" data-testid="auto-allow-settings">
      <h3 id="set-confirm">
        {t('권한', 'Permissions')}
        <Info>
          {t(
            '같은 버튼이 1분 안에 10번 넘게(통틀어 30번 넘게) 묻지 않고 눌리면 "매번 묻기"로 돌아갑니다. 단계와 규칙은 사람만 이 화면에서 바꿀 수 있고, 자동화 화면의 실행은 단계와 상관없이 묻지 않습니다.',
            'If the same button is pressed unasked more than 10 times within a minute (30 presses in all), the level goes back to "Ask every time". Only a person can change the level and the rules, here; Automation runs do not ask, whatever the level.',
          )}
        </Info>
      </h3>
      <p className="hint small lvl-lead">{t('AI가 버튼을 누르기 전에 얼마나 물어볼지 정합니다. 모든 사이트에 적용됩니다.', 'How much the AI asks before pressing a button. Applies on every site.')}</p>
      <div className="lvl-list" role="radiogroup" aria-label={t('권한', 'Permissions')}>
        {shown.map((l) => (
          <LevelRow key={l} level={l} current={level} onPick={pick} />
        ))}
      </div>
      {warning && <LevelWarning level={warning} onKeep={() => setWarning(null)} onConfirm={() => void run(() => autoAllow.setLevel(warning))} />}
      {notAsking && (
        <div className="warn-box" data-testid="autonomy-not-asking">
          <b>{t('지금은 아무것도 묻지 않습니다', 'Nothing is asked now')}</b>
          <p>{t('예전 버전에서 "위험한 동작 전에 묻기"를 꺼 두어, 버튼을 묻지 않고 누릅니다.', '"Ask before risky actions" was switched off in an older version, so buttons are pressed without asking.')}</p>
          <div className="row tight end">
            <button className="small-btn" data-testid="autonomy-resume" onClick={() => void run(async () => undefined)}>
              {t('다시 묻기', 'Ask again')}
            </button>
          </div>
        </div>
      )}
      <LevelChips kinds={kinds} onToggle={toggle} disabled={busy} />
      {chipWarning && <ChipWarning kind={chipWarning} onKeep={() => setChipWarning(null)} onConfirm={() => void run(() => autoAllow.toggleKind(chipWarning))} />}
      <p className="hint small">{t('항목을 누르면 반대쪽으로 옮겨지고 "직접 설정"이 됩니다.', 'Press an item to move it to the other side; the level becomes "Custom".')}</p>
      {error && (
        <p className="hint small warn" role="alert" data-testid="autonomy-error">
          {error}
        </p>
      )}
      <p className="hint small" data-testid="autonomy-always-asked">
        {t(`${alwaysAsked(settings.alwaysAllowEval === true).join(', ')}은 어느 단계에서도 묻습니다.`, `${alwaysAsked(settings.alwaysAllowEval === true).join(', ')} are asked about at every level.`)}
      </p>
      <Check
        testId="always-allow-eval"
        label={t('AI의 JavaScript 실행 항상 허용', 'Always allow the AI to run JavaScript')}
        checked={settings.alwaysAllowEval === true}
        onChange={(on) => save({ ...settings, alwaysAllowEval: on || undefined })}
        desc={t(
          '켜면 채팅과 MCP에서 evaluate_js를 실행할 때 코드를 보여주고 묻지 않습니다. 실행한 코드는 콘솔 탭에 남습니다. 페이지의 로그인 정보로 무엇이든 할 수 있으니 믿는 작업에서만 켜세요. 도구 자체는 기능과 연동 → 개발자에서 켭니다.',
          'When on, evaluate_js runs in Chat and MCP without showing the code and asking. What ran stays in the Console tab. A script can do anything with your login on the page: turn this on only for work you trust. The tool itself is turned on under Features and integrations → Developers.',
        )}
      />
      <Check
        testId="terminal-allow-internet"
        label={t('터미널 도구의 인터넷 접속 허용', 'Allow terminal tools to access the internet')}
        checked={settings.terminal?.allowInternet !== false}
        onChange={(allowInternet) => save({ ...settings, terminal: { ...settings.terminal, allowInternet } })}
        desc={t('새 채팅 세션에서 명령어와 도구가 외부 서버로 데이터를 보낼 수 있습니다. 꺼도 크롬 조작은 가능합니다. 일부 도구는 차단을 지원하지 않습니다.', 'Commands and tools in new chat sessions can send data to external servers. Turning this off leaves Chrome controls available. Some tools cannot block access.')}
      />
      <UserRulesList rules={rules} onSave={saveRule} onRemove={removeRule} currentSite={activeTabSite} />
      <details className="lvl-more" data-testid="auto-allow-log-fold">
        <summary>{t('묻지 않고 한 동작 기록', 'What was done without asking')}</summary>
        <AllowLog />
      </details>
    </section>
  );
}
