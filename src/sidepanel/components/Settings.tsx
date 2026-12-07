import { useEffect, useState } from 'react';
import { detectLocalServers, PRESETS, type DetectedServer, type Preset, type ProviderConfig } from '../../lib/providers';
import { sameModel } from '../../lib/providers/served';
import { trimSlash, VISION_HINT } from '../../lib/providers/util';
import type { FolderSource } from '../../lib/files/store';
import { t, type LangSetting } from '../../lib/i18n';
import { effectiveQuickPrompts, type Settings } from '../../lib/settings';
import type { BridgeState } from '../bridge';
import type { TargetTab } from '../hooks';
import { Files } from './Files';
import { Translate } from './Translate';
import { BackupButtons } from './settings/BackupButtons';
import { BridgeSection } from './settings/BridgeSection';
import { Check, LimitField } from './settings/fields';
import { ProviderForm } from './settings/ProviderForm';
import { QuickPromptsEditor } from './settings/QuickPromptsEditor';
import { SiteLimitSection } from './settings/SiteLimitSection';
import { VaultSection } from './settings/VaultSection';
import { WebSearchSection } from './settings/WebSearchSection';


function newProvider(preset: Preset, model = ''): ProviderConfig {
  return {
    id: crypto.randomUUID(),
    name: preset.label,
    kind: preset.kind,
    baseUrl: preset.baseUrl,
    model,
    vision: VISION_HINT.test(model),
    // Thinking noticeably improves action choices on small models; ignored by models without it.
    ...(preset.kind === 'ollama' ? { numCtx: 16384, thinking: 'on' as const } : preset.local ? { thinking: 'on' as const } : {}),
  };
}

export function SettingsView({
  settings,
  save,
  bridge,
  target,
  folders = [],
  reloadFolders,
  initialSection,
  onSectionScrolled,
}: {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
  bridge?: BridgeState;
  target?: TargetTab;
  folders?: FolderSource[];
  reloadFolders?: () => Promise<void>;
  initialSection?: string | null;
  onSectionScrolled?: () => void;
}) {
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedServer[] | null>(null);
  /** The connection whose × was pressed: the next press on "Delete" removes it. */
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    if (!initialSection) return;
    if (editing) {
      setEditing(null);
      return;
    }
    const el = document.getElementById(`set-${initialSection}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onSectionScrolled?.();
  }, [initialSection, editing, onSectionScrolled]);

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
    ['models', t('모델 연결', 'Models')],
    ['agent', t('채팅', 'Chat')],
    ['vault', t('보관함', 'Vault')],
    ['sites', t('도구·사이트', 'Tools')],
    ['translate', t('번역', 'Translate')],
    ['web', t('웹 검색', 'Web')],
    ['mcp', 'MCP'],
    ['files', t('파일', 'Files')],
    ['usage', t('사용량', 'Usage')],
    ['backup', t('백업', 'Backup')],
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
          <span>{t('최대 단계 (한 번의 요청에서 AI가 할 수 있는 행동 수, 비워 두면 제한 없음)', 'Max steps (actions the AI may take for one request; empty: no limit)')}</span>
          <LimitField min={1} value={settings.stepLimit} onCommit={(n) => save({ ...settings, stepLimit: n })} data-testid="max-steps" />
        </label>
        <p className="hint small">
          {t(
            'AI가 같은 동작을 해서 같은 결과를 계속 얻으면 한 번 다른 방법을 쓰라고 알려 주고, 그래도 반복하면 멈춥니다.',
            'If the AI keeps doing the same thing with the same result, it is told once to try something else, and stopped if it repeats again.',
          )}
        </p>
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
        <Check
          testId="stream-toggle"
          checked={settings.stream !== false}
          onChange={(on) => save({ ...settings, stream: on })}
          label={t('응답 스트리밍', 'Stream replies')}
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
      </section>

      <VaultSection />

      <SiteLimitSection settings={settings} save={save} />

      {target && (
        <section id="set-translate" data-testid="settings-translate">
          <h3>{t('번역', 'Translation')}</h3>
          <Translate settings={settings} save={save} target={target} />
        </section>
      )}

      <WebSearchSection settings={settings} save={save} />

      <BridgeSection settings={settings} save={save} bridge={bridge} />

      {reloadFolders && (
        <section id="set-files" data-testid="settings-files">
          <h3>{t('로컬 폴더', 'Local folders')}</h3>
          <Files folders={folders} reload={reloadFolders} />
        </section>
      )}

      <section id="set-quick">
        <h3>{t('빠른 작업', 'Quick actions')}</h3>
        <p className="hint small">{t('채팅 입력창 위에 버튼으로 표시됩니다. 한 줄에 하나.', 'Shown as buttons above the chat box. One per line.')}</p>
        <QuickPromptsEditor value={effectiveQuickPrompts(settings)} onCommit={(quickPrompts) => save({ ...settings, quickPrompts })} />
      </section>

      <section id="set-usage" data-testid="settings-usage">
        <h3>{t('사용량', 'Usage')}</h3>
        <p className="hint small">{t('모델별 실행 통계가 여기에 표시됩니다.', 'Per-model run metrics will appear here.')}</p>
      </section>

      <section id="set-general">
        <h3>{t('언어', 'Language')}</h3>
        <select data-testid="language" value={settings.language ?? 'auto'} onChange={(e) => save({ ...settings, language: e.target.value as LangSetting })}>
          <option value="auto">{t('자동 (브라우저 언어)', 'Auto (browser language)')}</option>
          <option value="ko">한국어</option>
          <option value="en">English</option>
        </select>
      </section>
      <section id="set-backup">
        <h3>{t('백업', 'Backup')}</h3>
        <p className="hint small">
          {t(
            '모델 연결, 빠른 작업, 자동화 케이스를 JSON 파일로 저장하거나 다른 컴퓨터에서 불러옵니다. 기본적으로 API 키와 비밀값은 제외됩니다.',
            'Save model connections, quick actions and automation cases to a JSON file, or load them on another computer. API keys and secrets are excluded by default.',
          )}
        </p>
        <BackupButtons settings={settings} save={save} />
      </section>
      <p className="hint small">{t('설정은 바꾸는 즉시 저장됩니다.', 'Changes are saved as you make them.')}</p>
    </div>
  );
}
