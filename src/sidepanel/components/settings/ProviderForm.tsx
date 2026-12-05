import { useState } from 'react';
import { createClient, EFFORTS, PRESETS, type Effort, type ProviderConfig } from '../../../lib/providers';
import { followsLoaded, pickServed, sameModel } from '../../../lib/providers/served';
import { isLocalUrl, VISION_HINT } from '../../../lib/providers/util';
import { t } from '../../../lib/i18n';
import { Check } from './fields';

const EFFORT_LABEL: Record<Effort, () => string> = {
  low: () => t('low — 빠르게', 'low — fast'),
  medium: () => 'medium',
  high: () => 'high',
  xhigh: () => t('xhigh — 깊게', 'xhigh — deep'),
  max: () => t('max — 최대 (느림)', 'max — maximum (slow)'),
};

export function ProviderForm({ initial, onSave, onCancel }: { initial: ProviderConfig; onSave: (p: ProviderConfig) => void; onCancel: () => void }) {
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
      {(p.kind === 'anthropic' || (p.kind === 'openai' && (!isLocalUrl(p.baseUrl) || !!p.think))) && (
        <label className="field">
          <span>
            {t('생각 깊이 (effort) — 깊을수록 판단이 낫지만 느리고 토큰을 더 씁니다', 'Thinking effort — deeper is smarter but slower and uses more tokens')}
          </span>
          <select data-testid="effort" value={p.effort ?? ''} onChange={(e) => set({ effort: (e.target.value || undefined) as ProviderConfig['effort'] })}>
            <option value="">{t('모델 기본값', 'Model default')}</option>
            {(p.kind === 'anthropic' ? EFFORTS : EFFORTS.filter((x) => x !== 'max')).map((x) => (
              <option key={x} value={x}>
                {EFFORT_LABEL[x]()}
              </option>
            ))}
          </select>
          <small className="hint">
            {p.kind === 'anthropic'
              ? t(
                  'Claude의 output_config.effort입니다. Opus 5.5 기본값은 medium, 그 외 대부분은 high. 브라우저 조작엔 medium~high를 권합니다.',
                  "Claude's output_config.effort. Opus 5.5 defaults to medium, most others to high. medium–high suits browsing.",
                )
              : t(
                  'reasoning_effort입니다 (OpenAI o·gpt-5, Gemini, Grok, gpt-oss 등). 받지 않는 모델이면 자동으로 빼고 보냅니다.',
                  'This is reasoning_effort (OpenAI o/gpt-5, Gemini, Grok, gpt-oss…). Models that do not take it get the request without it.',
                )}
          </small>
        </label>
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
