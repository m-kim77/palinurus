import { useState } from 'react';
import { createClient, detectLocalServers, PRESETS, type DetectedServer, type Preset, type ProviderConfig } from '../../lib/providers';
import type { Settings } from '../../lib/settings';

const VISION_HINT = /(vl|vision|llava|gemma3|gemma-3|gemma4|pixtral|minicpm-v|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|qwen2\.5vl|qwen3-vl|moondream)/i;

function newProvider(preset: Preset, model = ''): ProviderConfig {
  return {
    id: crypto.randomUUID(),
    name: preset.label,
    kind: preset.kind,
    baseUrl: preset.baseUrl,
    model,
    vision: VISION_HINT.test(model),
    // Thinking noticeably improves action choices on small models; ignored by models without it.
    ...(preset.kind === 'ollama' ? { numCtx: 16384, think: true } : {}),
  };
}

export function SettingsView({ settings, save }: { settings: Settings; save: (s: Settings) => Promise<void> }) {
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<DetectedServer[] | null>(null);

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
      setDetected(await detectLocalServers());
    } finally {
      setDetecting(false);
    }
  };

  if (editing) return <ProviderForm initial={editing} onSave={upsert} onCancel={() => setEditing(null)} />;

  return (
    <div className="settings">
      <section>
        <h3>모델 연결</h3>
        {settings.providers.map((p) => (
          <div key={p.id} className={`card provider ${settings.activeProviderId === p.id ? 'active' : ''}`} data-testid="provider-card">
            <label className="radio">
              <input type="radio" checked={settings.activeProviderId === p.id} onChange={() => save({ ...settings, activeProviderId: p.id })} />
              <span>
                <b>{p.name}</b> <small>{p.model || '모델 미선택'}</small>
                <br />
                <small className="muted">
                  {p.baseUrl}
                  {p.vision ? ' · 비전' : ''}
                </small>
              </span>
            </label>
            <button className="ghost" onClick={() => setEditing(p)}>
              수정
            </button>
            <button
              className="ghost"
              onClick={() => {
                const providers = settings.providers.filter((x) => x.id !== p.id);
                save({ ...settings, providers, activeProviderId: providers[0]?.id });
              }}
              aria-label="삭제"
            >
              ×
            </button>
          </div>
        ))}

        <div className="row">
          <button onClick={detect} disabled={detecting} data-testid="detect">
            {detecting ? '찾는 중…' : '🔍 로컬 LLM 자동 찾기'}
          </button>
          <select
            value=""
            data-testid="add-preset"
            onChange={(e) => {
              const preset = PRESETS.find((p) => p.key === e.target.value);
              if (preset) setEditing(newProvider(preset));
            }}
          >
            <option value="">+ 직접 추가…</option>
            <optgroup label="로컬">
              {PRESETS.filter((p) => p.local).map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="API 키">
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
            {!detected.length && <p className="hint">켜져 있는 로컬 서버를 찾지 못했습니다. Ollama / LM Studio 서버가 실행 중인지 확인하세요.</p>}
            {detected.map((d) => (
              <div key={d.preset.key} className="card">
                <b>{d.preset.label}</b> <small className="muted">{d.baseUrl}</small>
                {!d.models.length ? (
                  <div className="row">
                    <small>{d.preset.needsKey ? 'API 키가 필요합니다.' : '설치된 모델이 없습니다.'}</small>
                    <button className="ghost" onClick={() => setEditing(newProvider(d.preset))}>
                      설정
                    </button>
                  </div>
                ) : (
                  <div className="model-list">
                    {d.models.map((m) => (
                      <button key={m} className="chip-btn" data-testid="detected-model" onClick={() => upsert({ ...newProvider(d.preset, m), name: `${d.preset.label}` })}>
                        + {m}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3>에이전트</h3>
        <label className="field">
          <span>최대 단계 (한 번의 요청에서 AI가 할 수 있는 행동 수)</span>
          <input
            type="number"
            min={1}
            max={100}
            value={settings.maxSteps}
            onChange={(e) => save({ ...settings, maxSteps: Math.max(1, Number(e.target.value) || 25) })}
          />
        </label>
        <label className="check">
          <input type="checkbox" checked={settings.autoAttachPage} onChange={(e) => save({ ...settings, autoAttachPage: e.target.checked })} />
          메시지마다 현재 페이지 내용을 자동 첨부
        </label>
      </section>
      <p className="hint small">API 키는 이 컴퓨터의 크롬 확장 저장소에만 저장되며, 해당 API 서버 외에는 전송되지 않습니다.</p>
    </div>
  );
}

function ProviderForm({ initial, onSave, onCancel }: { initial: ProviderConfig; onSave: (p: ProviderConfig) => void; onCancel: () => void }) {
  const [p, setP] = useState(initial);
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const preset = PRESETS.find((x) => x.baseUrl === initial.baseUrl) ?? PRESETS.find((x) => x.kind === p.kind);

  const set = (patch: Partial<ProviderConfig>) => setP((x) => ({ ...x, ...patch }));

  const loadModels = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const list = await createClient(p).listModels();
      setModels(list);
      if (!p.model && list[0]) set({ model: list[0], vision: VISION_HINT.test(list[0]) });
      setStatus({ ok: true, text: `모델 ${list.length}개를 찾았습니다.` });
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
      setStatus({ ok: true, text: `연결 성공 (${Math.round(performance.now() - t0)}ms): ${r.content.slice(0, 60) || '(빈 응답)'}` });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings form" data-testid="provider-form">
      <h3>{initial.name} 설정</h3>
      {preset?.note && <p className="hint">{preset.note}</p>}
      <label className="field">
        <span>이름</span>
        <input value={p.name} onChange={(e) => set({ name: e.target.value })} />
      </label>
      <label className="field">
        <span>API 형식</span>
        <select value={p.kind} onChange={(e) => set({ kind: e.target.value as ProviderConfig['kind'] })}>
          <option value="ollama">Ollama</option>
          <option value="openai">OpenAI 호환</option>
          <option value="anthropic">Anthropic</option>
        </select>
      </label>
      <label className="field">
        <span>주소 (Base URL)</span>
        <input data-testid="base-url" value={p.baseUrl} onChange={(e) => set({ baseUrl: e.target.value.trim() })} />
      </label>
      <label className="field">
        <span>
          API 키 {preset?.needsKey ? '' : '(선택)'}{' '}
          {preset?.keyUrl && (
            <a href={preset.keyUrl} target="_blank" rel="noreferrer">
              키 발급 ↗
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
            {showKey ? '숨김' : '보기'}
          </button>
        </div>
      </label>
      <label className="field">
        <span>모델</span>
        <div className="row tight">
          <input
            data-testid="model"
            list="model-options"
            value={p.model}
            placeholder="모델 이름"
            onChange={(e) => set({ model: e.target.value, vision: VISION_HINT.test(e.target.value) || p.vision })}
          />
          <datalist id="model-options">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button className="ghost" onClick={loadModels} disabled={busy} data-testid="load-models">
            불러오기
          </button>
        </div>
      </label>
      <label className="check">
        <input type="checkbox" checked={!!p.vision} onChange={(e) => set({ vision: e.target.checked })} />
        비전 모델 (스크린샷도 함께 보냄)
      </label>
      {p.kind === 'ollama' && (
        <>
          <label className="field">
            <span>컨텍스트 길이 (num_ctx) — 클수록 긴 페이지 처리, 메모리 더 사용</span>
            <input type="number" step={1024} min={2048} value={p.numCtx ?? 16384} onChange={(e) => set({ numCtx: Number(e.target.value) || 16384 })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={!!p.think} onChange={(e) => set({ think: e.target.checked })} />
            생각 모드 (qwen3 등 추론 모델: 단계당 느려지지만 판단이 정확해짐)
          </label>
        </>
      )}
      {status && (
        <div className={status.ok ? 'status ok' : 'status bad'} data-testid="provider-status">
          {status.text}
        </div>
      )}
      <div className="row">
        <button className="ghost" onClick={test} disabled={busy || !p.model} data-testid="test-conn">
          연결 테스트
        </button>
        <span className="spacer" />
        <button className="ghost" onClick={onCancel}>
          취소
        </button>
        <button onClick={() => onSave(p)} disabled={!p.model || !p.baseUrl} data-testid="save-provider">
          저장
        </button>
      </div>
    </div>
  );
}
