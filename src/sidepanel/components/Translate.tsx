import { useCallback, useEffect, useState } from 'react';
import { isControllableUrl } from '../../lib/browser/actions';
import { getLang, t } from '../../lib/i18n';
import { activeProvider, type Settings, type TranslateSettings } from '../../lib/settings';
import { cacheClear, cacheStats } from '../../lib/translate/cache';
import { sendTranslate, translateStatus } from '../../lib/translate/control';
import { defaultTarget, LANGUAGES } from '../../lib/translate/languages';
import { STATUS, type Command, type StatusMessage, type TranslateStatus } from '../../lib/translate/protocol';
import type { ViewTarget } from '../hooks';

function hostOf(url?: string) {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

/** Glossary editor that saves on blur, so typing doesn't restart translations on every key. */
function Glossary({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <textarea
      data-testid="tr-glossary"
      rows={3}
      placeholder={t('예) Luffy = 루피\nNakama = 동료', 'e.g. Luffy = Luffy\nNakama = crewmates')}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
    />
  );
}

export function Translate({ settings, save, target }: { settings: Settings; save: (s: Settings) => Promise<void>; target: ViewTarget }) {
  const tab = target.tab;
  const tabId = tab?.id;
  const tr = settings.translate ?? {};
  const lang = tr.target || defaultTarget(getLang(), navigator.language);
  const [status, setStatus] = useState<TranslateStatus | undefined>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [cache, setCache] = useState<{ text: number; image: number } | null>(null);
  const controllable = isControllableUrl(tab?.url);
  const host = hostOf(tab?.url);

  const set = (patch: Partial<TranslateSettings>) => save({ ...settings, translate: { ...tr, ...patch } });

  useEffect(() => {
    setStatus(undefined);
    if (tabId == null) return;
    let live = true;
    translateStatus(tabId).then((s) => live && setStatus(s));
    const onMsg = (msg: StatusMessage, sender: chrome.runtime.MessageSender) => {
      if (msg?.type === STATUS && sender.tab?.id === tabId && sender.frameId === 0) setStatus(msg.status);
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => {
      live = false;
      chrome.runtime.onMessage.removeListener(onMsg);
    };
  }, [tabId, tab?.url]);

  const refreshCache = useCallback(() => {
    cacheStats().then(setCache);
  }, []);
  useEffect(refreshCache, [refreshCache]);

  const run = async (cmd: Command) => {
    if (tabId == null) return;
    setBusy(true);
    setErr('');
    try {
      const s = (await sendTranslate(tabId, cmd)) as TranslateStatus | undefined;
      if (s) setStatus(s);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const textOn = !!status?.text.on;
  const imagesOn = !!status?.images.on;
  const textModel = settings.providers.find((p) => p.id === tr.textProviderId) ?? activeProvider(settings);
  const imageModel = settings.providers.find((p) => p.id === tr.imageProviderId) ?? settings.providers.find((p) => p.vision) ?? activeProvider(settings);
  const site = tr.sites?.[host] ?? {};
  const setSite = (patch: { text?: boolean; images?: boolean; engine?: TranslateSettings['engine'] }) => {
    const sites = { ...(tr.sites ?? {}) };
    const next = { ...site, ...patch };
    if (!next.engine) delete next.engine;
    if (!next.text && !next.images && !next.engine) delete sites[host];
    else sites[host] = next;
    set({ sites });
  };
  const langLabel = (l: (typeof LANGUAGES)[number]) => (getLang() === 'ko' && l.code !== 'ko' ? `${l.native} · ${l.ko}` : l.native);

  return (
    <div className="translate">
      <label className="field">
        <span>{t('번역할 언어', 'Translate into')}</span>
        <select data-testid="tr-target" value={lang} onChange={(e) => set({ target: e.target.value })}>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {langLabel(l)}
            </option>
          ))}
        </select>
      </label>

      {!settings.providers.length && (site.engine ?? tr.engine ?? 'auto') === 'llm' && (
        <div className="status bad">{t('먼저 위 "모델 연결"에서 모델을 연결하세요.', 'Connect a model under "Model connections" above first.')}</div>
      )}
      {!settings.providers.length && (site.engine ?? tr.engine ?? 'auto') === 'auto' && (
        <div className="hint small">
          {t(
            '모델이 연결되어 있지 않아 Chrome 내장 번역만 동작합니다. 미지원 언어·혼합 언어·이미지 번역에는 위에서 모델을 연결하세요.',
            'No model connected: only Chrome built-in pairs will translate. Connect a model above for unsupported languages, mixed text, and images.',
          )}
        </div>
      )}
      {!controllable && <div className="hint">{t('이 페이지(chrome://, 웹스토어, PDF 뷰어 등)는 번역할 수 없습니다.', 'This page (chrome://, the Web Store, the PDF viewer, …) cannot be translated.')}</div>}

      <div className="tr-actions">
        <button data-testid="tr-text" className={textOn ? 'on' : 'ghost'} disabled={!controllable || busy} onClick={() => run(textOn ? 'text-off' : 'text-on')}>
          {textOn ? t('📄 페이지 번역 끄기', '📄 Stop page translation') : t('📄 페이지 번역', '📄 Translate page')}
        </button>
        <button data-testid="tr-images" className={imagesOn ? 'on' : 'ghost'} disabled={!controllable || busy} onClick={() => run(imagesOn ? 'images-off' : 'images-on')}>
          {imagesOn ? t('🖼 이미지 번역 끄기', '🖼 Stop image translation') : t('🖼 이미지 번역', '🖼 Translate images')}
        </button>
      </div>

      {status && (status.text.on || status.images.on || status.images.found > 0) && (
        <div className="tr-status" data-testid="tr-status">
          {status.text.on && (
            <div>
              {t('문단', 'Paragraphs')}: {status.text.done}/{status.text.found}
              {status.text.pending > 0 && <span className="muted"> · {t(`대기 ${status.text.pending} (화면에 가까운 것부터)`, `${status.text.pending} waiting (nearest first)`)}</span>}
              {status.text.failed > 0 && <span className="fail"> · {t(`실패 ${status.text.failed}`, `${status.text.failed} failed`)}</span>}
            </div>
          )}
          {(status.images.on || status.images.found > 0) && (
            <div>
              {t('이미지', 'Images')}: {status.images.done}/{status.images.found}
              {status.images.working > 0 && (
                <span className="muted">
                  {' '}
                  · <span className="spinner" /> {t(`${status.images.working}장 읽는 중`, `reading ${status.images.working}`)}
                </span>
              )}
              {status.images.failed > 0 && <span className="fail"> · {t(`실패 ${status.images.failed}`, `${status.images.failed} failed`)}</span>}
            </div>
          )}
          {status.error && (
            <div className="status bad" data-testid="tr-error">
              {status.error}{' '}
              <button className="ghost small-btn" onClick={() => run('retry')}>
                {t('다시 시도', 'Retry')}
              </button>
            </div>
          )}
          {(status.text.on || status.images.on) && (
            <button className="ghost small-btn" data-testid="tr-off" onClick={() => run('off')}>
              {t('원래대로', 'Show original')}
            </button>
          )}
        </div>
      )}
      {err && <div className="status bad">{err}</div>}

      <p className="hint small">
        {t(
          '화면에 보이는 부분부터 번역하고, 스크롤하면 이어서 번역합니다. 번역한 결과는 저장해 두어 다시 열면 바로 보입니다. 단축키 Alt+Shift+T, 또는 페이지에서 우클릭 → "선택한 글 번역" / "이 이미지 번역".',
          'What is on screen is translated first; the rest follows as you scroll. Results are cached, so pages you reopen show at once. Shortcut Alt+Shift+T, or right-click → "Translate selection" / "Translate this image".',
        )}
      </p>

      {host && controllable && (
        <div className="card">
          <div className="small muted">{t(`${host}에서 항상`, `Always on ${host}`)}</div>
          <label className="check">
            <input type="checkbox" data-testid="tr-site-text" checked={!!site.text} onChange={(e) => setSite({ text: e.target.checked })} />
            {t('페이지 번역', 'Translate page')}
          </label>
          <label className="check">
            <input type="checkbox" data-testid="tr-site-images" checked={!!site.images} onChange={(e) => setSite({ images: e.target.checked })} />
            {t('이미지 번역 (만화·웹툰 사이트에 좋습니다)', 'Translate images (good for comic sites)')}
          </label>
          <label className="check">
            <input
              type="checkbox"
              data-testid="tr-site-llm"
              checked={site.engine === 'llm'}
              onChange={(e) => setSite({ engine: e.target.checked ? 'llm' : undefined })}
            />
            {t('이 사이트는 계속 LLM으로 번역 (Chrome 내장 건너뜀)', 'Always use LLM on this site (skip Chrome built-in)')}
          </label>
        </div>
      )}

      <h3>{t('페이지 글', 'Page text')}</h3>
      <div className="row">
        <label className="check">
          <input type="radio" name="tr-mode" data-testid="tr-mode-dual" checked={(tr.mode ?? 'dual') === 'dual'} onChange={() => set({ mode: 'dual' })} />
          {t('원문 + 번역', 'Original + translation')}
        </label>
        <label className="check">
          <input type="radio" name="tr-mode" data-testid="tr-mode-replace" checked={tr.mode === 'replace'} onChange={() => set({ mode: 'replace' })} />
          {t('번역만', 'Translation only')}
        </label>
      </div>
      <label className="field">
        <span>{t('번역문 모양', 'Translation look')}</span>
        <select value={tr.style ?? 'plain'} onChange={(e) => set({ style: e.target.value as TranslateSettings['style'] })}>
          <option value="plain">{t('기본', 'Plain')}</option>
          <option value="dim">{t('흐리게', 'Dimmed')}</option>
          <option value="underline">{t('점선 밑줄', 'Dashed underline')}</option>
          <option value="highlight">{t('형광펜', 'Highlighter')}</option>
        </select>
      </label>
      <label className="field">
        <span>{t('번역 엔진', 'Engine')}</span>
        <select data-testid="tr-engine" value={tr.engine ?? 'auto'} onChange={(e) => set({ engine: e.target.value as TranslateSettings['engine'] })}>
          <option value="auto">{t('자동 (Chrome 내장 우선, 미지원·혼합 언어·이미지는 LLM)', 'Auto (Chrome built-in first; LLM for unsupported/mixed/images)')}</option>
          <option value="llm">{t('연결한 모델 (문맥을 살린 번역)', 'Connected model (context-aware)')}</option>
          <option value="chrome">{t('Chrome 내장 번역 (아주 빠름, 기기 안에서 동작)', 'Chrome built-in (very fast, on device)')}</option>
        </select>
      </label>
      {(tr.engine ?? 'auto') === 'auto' && (
        <p className="hint small">
          {t(
            'Chrome 138 이상에서 이미 내려받은 언어 쌍을 먼저 씁니다. 미지원 언어·여러 언어가 섞인 문단·이미지는 연결한 LLM으로 자동 번역되며, Chrome이 번역한 문단은 "↻ LLM" 버튼으로 다시 번역할 수 있습니다. "번역만" 모드에서는 Chrome 번역 시 링크 안 글자를 따로 맞추지 않습니다.',
            'Uses downloaded Chrome 138+ language pairs first. Unsupported pairs, mixed-language paragraphs and images fall back to the connected LLM, and any Chrome-translated paragraph has a "↻ LLM" re-translate button. In translation-only mode Chrome translation does not preserve separate link segments.',
          )}
        </p>
      )}
      {tr.engine === 'chrome' && (
        <p className="hint small">
          {t(
            'Chrome 138 이상에서 기기 안에 내려받은 언어 팩만 사용하며, 연결한 모델로 글이나 페이지 제목을 보내지 않습니다. 지원하지 않거나 내려받지 않은 언어의 문단은 원문 그대로 남습니다. "번역만" 모드에서는 링크 안 글자를 따로 맞추지 않습니다.',
            'Uses only on-device Chrome 138+ language packs and never sends page text or titles to the connected model. Paragraphs in unsupported or not-yet-downloaded languages stay untranslated. In translation-only mode, separate link segments are not preserved.',
          )}
        </p>
      )}
      <label className="field">
        <span>{t('글 번역 모델', 'Text model')}</span>
        <select value={tr.textProviderId ?? ''} onChange={(e) => set({ textProviderId: e.target.value || undefined })}>
          <option value="">
            {t('채팅과 같은 모델', 'Same as chat')}
            {activeProvider(settings) ? ` (${activeProvider(settings)!.model})` : ''}
          </option>
          {settings.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.model}
            </option>
          ))}
        </select>
      </label>

      <h3>{t('이미지 속 글자 (만화·사진)', 'Text in images (comics, photos)')}</h3>
      <label className="field">
        <span>{t('이미지 번역 모델 (비전 모델)', 'Image model (vision)')}</span>
        <select value={tr.imageProviderId ?? ''} onChange={(e) => set({ imageProviderId: e.target.value || undefined })}>
          <option value="">
            {t('자동 (비전 모델 우선)', 'Auto (vision model first)')}
            {imageModel ? ` (${imageModel.model})` : ''}
          </option>
          {settings.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.model}
              {p.vision ? ` · ${t('비전', 'vision')}` : ''}
            </option>
          ))}
        </select>
      </label>
      {imageModel && !imageModel.vision && (
        <div className="hint small warn">
          {t(
            `${imageModel.model}은(는) 비전 모델로 표시되어 있지 않습니다. 이미지 번역에는 Qwen-VL 같은 비전 모델이 필요합니다 (설정 → 모델 → "비전 모델").`,
            `${imageModel.model} is not marked as a vision model. Image translation needs one such as Qwen-VL (Settings → model → "Vision model").`,
          )}
        </div>
      )}
      <p className="hint small">
        {t(
          '긴 웹툰은 조각으로 나눠 화면에 보이는 조각만 읽습니다. 번역 위에 마우스를 올리면 원문이 보이고, 이미지 오른쪽 위 배지를 누르면 원문/번역을 바꿉니다.',
          'Long webtoons are cut into pieces and only the pieces on screen are read. Hover a translation to see the original; the badge at the top right switches original/translation.',
        )}
      </p>
      <div className="row">
        <label className="field grow">
          <span>{t('해상도 (긴 변)', 'Resolution (long side)')}</span>
          <select value={tr.imageMaxSide ?? 1280} onChange={(e) => set({ imageMaxSide: Number(e.target.value) })}>
            <option value={1024}>1024px · {t('빠름', 'fast')}</option>
            <option value={1280}>1280px · {t('기본', 'default')}</option>
            <option value={1600}>1600px</option>
            <option value={2048}>2048px · {t('작은 글씨', 'small text')}</option>
          </select>
        </label>
        <label className="field grow">
          <span>{t('최소 크기', 'Min size')}</span>
          <select value={tr.imageMinSize ?? 150} onChange={(e) => set({ imageMinSize: Number(e.target.value) })}>
            <option value={80}>80px</option>
            <option value={150}>150px</option>
            <option value={250}>250px</option>
            <option value={400}>400px</option>
          </select>
        </label>
      </div>
      <label className="field">
        <span>{t('글자 위치 형식 (모델에 따라)', 'Box coordinates (depends on the model)')}</span>
        <select value={tr.boxFormat ?? 'auto'} onChange={(e) => set({ boxFormat: e.target.value as TranslateSettings['boxFormat'] })}>
          <option value="auto">{t('자동', 'Auto')}</option>
          <option value="norm1000">{t('0–1000 비율 (Qwen-VL 등)', '0–1000 scale (Qwen-VL, …)')}</option>
          <option value="pixel">{t('픽셀', 'Pixels')}</option>
        </select>
      </label>

      <h3>{t('용어집', 'Glossary')}</h3>
      <p className="hint small">{t('한 줄에 하나씩 "원문 = 번역". 인물 이름을 맞출 때 좋습니다.', 'One "source = translation" per line. Keeps character names consistent.')}</p>
      <Glossary value={tr.glossary ?? ''} onCommit={(glossary) => set({ glossary })} />

      <div className="row">
        <span className="small muted" data-testid="tr-cache">
          {cache ? t(`저장된 번역: 문단 ${cache.text}개 · 이미지 조각 ${cache.image}개`, `Cached: ${cache.text} paragraphs · ${cache.image} image pieces`) : ''}
        </span>
        <span className="spacer" />
        <button
          className="ghost small-btn"
          onClick={async () => {
            await cacheClear();
            refreshCache();
          }}
        >
          {t('비우기', 'Clear')}
        </button>
      </div>
      <p className="hint small muted">
        {t('글 번역', 'Text')}: {textModel?.model ?? '—'} · {t('이미지', 'Images')}: {imageModel?.model ?? '—'}
      </p>
    </div>
  );
}
