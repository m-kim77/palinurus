import { useEffect, useState } from 'react';
import { detectLocalServers, PRESETS, type DetectedServer, type Preset, type ProviderConfig } from '../../../lib/providers';
import { sameModel } from '../../../lib/providers/served';
import { trimSlash, VISION_HINT } from '../../../lib/providers/util';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { aptitudeKey, loadAptitude, type AptitudeStore } from '../../../lib/aptitude/store';
import { AptitudePanel, VerdictPill } from './AptitudePanel';
import { ReaderModelField } from './ReaderModelField';

export function newProvider(preset: Preset, model = ''): ProviderConfig {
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

interface ModelSectionProps {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
  /** Opens the form of a connection (a saved one, or a new one not saved yet). */
  onEdit: (p: ProviderConfig) => void;
  /** Saves a connection found on a local server and makes it the active one. */
  onAdd: (p: ProviderConfig) => Promise<void>;
  /** Start searching for local servers as soon as the screen opens (the first-run button). */
  autoDetect?: boolean;
}

/** The saved model connections, with the two ways to add one: find a local server, or pick a preset. */
export function ModelSection({ settings, save, onEdit, onAdd, autoDetect }: ModelSectionProps) {
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedServer[] | null>(null);
  const [aptitude, setAptitude] = useState<AptitudeStore>({});
  /** The connection whose aptitude test is open. */
  const [testing, setTesting] = useState<string | null>(null);

  useEffect(() => {
    // A store that cannot be read only hides earlier results; the test itself still runs.
    void loadAptitude().then(setAptitude, () => setAptitude({}));
  }, []);

  const detect = async () => {
    setDetecting(true);
    setDetected(null);
    try {
      setDetected(await detectLocalServers(settings.providers));
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    if (autoDetect) void detect();
    // Only when the screen opens: a later settings change must not search again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section id="set-models">
      {!settings.providers.length && (
        <div className="card first-run" data-testid="no-provider">
          <b>{t('먼저 AI 모델을 연결하세요', 'Connect an AI model first')}</b>
          <p className="hint small">
            {t(
              'Ollama·LM Studio 같은 로컬 서버가 켜져 있으면 "내 컴퓨터에서 모델 찾기"를 누르세요. Anthropic·OpenAI 같은 API를 쓰려면 "직접 추가"에서 고르고 키를 넣으면 됩니다.',
              'If a local server such as Ollama or LM Studio is running, press "Find models on this computer". For an API such as Anthropic or OpenAI, pick it under "Add manually" and enter your key.',
            )}
          </p>
        </div>
      )}
      {settings.providers.map((p) => {
        const record = p.model ? aptitude[aptitudeKey(p)] : undefined;
        return (
          <div key={p.id}>
            <div className={`card provider ${settings.activeProviderId === p.id ? 'active' : ''}`} data-testid="provider-card">
              <label className="radio">
                <input type="radio" checked={settings.activeProviderId === p.id} onChange={() => save({ ...settings, activeProviderId: p.id })} />
                <span>
                  <b>{p.name}</b> <small>{p.model || t('모델 미선택', 'no model picked')}</small>
                  <br />
                  <small className="muted">
                    {p.baseUrl}
                    {p.vision ? ` · ${t('비전', 'vision')}` : ''}
                  </small>
                  {record && (
                    <>
                      <br />
                      <VerdictPill verdict={record.verdict} />
                    </>
                  )}
                </span>
              </label>
              <div className="provider-actions">
                <button className="ghost" data-testid="provider-edit" onClick={() => onEdit(p)}>
                  {t('수정', 'Edit')}
                </button>
                <button className={`ghost ${testing === p.id ? 'active-btn' : ''}`} data-testid="aptitude-open" aria-expanded={testing === p.id} disabled={!p.model} onClick={() => setTesting(testing === p.id ? null : p.id)}>
                  {t('적성 테스트', 'Aptitude test')}
                </button>
              </div>
            </div>
            {testing === p.id && <AptitudePanel provider={p} record={record} onSaved={setAptitude} />}
          </div>
        );
      })}
      <ReaderModelField settings={settings} save={save} />

      <div className="row">
        <button className="grow" onClick={detect} disabled={detecting} data-testid="detect">
          {detecting ? t('찾는 중…', 'Searching…') : t('내 컴퓨터에서 모델 찾기', 'Find models on this computer')}
        </button>
        <select
          value=""
          data-testid="add-preset"
          onChange={(e) => {
            const preset = PRESETS.find((p) => p.key === e.target.value);
            if (preset) onEdit(newProvider(preset));
          }}
        >
          <option value="">{t('＋ 직접 추가', '＋ Add manually')}</option>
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
                  <button className="ghost" onClick={() => onEdit({ ...newProvider(d.preset), baseUrl: d.baseUrl })}>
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
                        return onAdd({ ...newProvider(d.preset, m), baseUrl: d.baseUrl, name: `${d.preset.label}`, ...(d.apiKey ? { apiKey: d.apiKey } : {}) });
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
  );
}
