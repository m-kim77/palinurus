// Service-worker side of translation: answers the content scripts' requests
// with model calls (queued, cached), image downloads and screen captures.
import { t } from '../i18n';
import { createClient, type ChatMessage, type LLMClient, type ProviderConfig } from '../providers';
import { activeProvider, loadSettings, type Settings } from '../settings-store';
import { syncServedModel } from '../providers/served';
import { cacheGetMany, cacheSetMany, hashKey } from './cache';
import { captureRect, cropRegion, fetchBitmap, pieceFromDataUrl, TabNotShownError, type Piece } from './pixels';
import { imageSystemPrompt, imageUserPrompt, normalizeBoxes, parseImageItems, parseTextBatch, textSystemPrompt, textUserPrompt, type ImageItem } from './prompt';
import { PORT_NAME, type PortRequest, type PortResponse } from './protocol';
import { boxStyle } from './tiles';

/** Runs at most n jobs at a time; waiting jobs give up when their signal aborts. */
export class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private n: number) {}
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.n) {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          this.waiting = this.waiting.filter((w) => w !== go);
          reject(new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.push(go);
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

// One local GPU serves everything: two text batches and one image at a time.
const textLimiter = new Limiter(2);
const imageLimiter = new Limiter(1);

export function pickProvider(s: Settings, kind: 'text' | 'image'): ProviderConfig | undefined {
  const tr = s.translate ?? {};
  if (kind === 'text') return s.providers.find((p) => p.id === tr.textProviderId) ?? activeProvider(s);
  return s.providers.find((p) => p.id === tr.imageProviderId) ?? s.providers.find((p) => p.vision) ?? activeProvider(s);
}

/** Translation wants a quick, literal answer: no thinking, low temperature. */
function clientFor(cfg: ProviderConfig): LLMClient {
  return createClient({ ...cfg, thinking: 'off', temperature: 0.3 });
}

function noModel(): Error {
  return new Error(t('번역할 모델이 없습니다. 설정 탭에서 모델을 연결하세요.', 'No model to translate with. Connect one in the Settings tab.'));
}

/** Translates a batch; when the reply doesn't line up, splits the batch and tries the halves. */
async function translateBatch(client: LLMClient, system: string, texts: string[], context: string | undefined, signal: AbortSignal): Promise<string[]> {
  const res = await client.chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: textUserPrompt(texts, context) },
    ],
    [],
    signal,
  );
  const parsed = parseTextBatch(res.content, texts.length);
  if (parsed) return parsed;
  if (texts.length === 1) return [res.content.trim() || texts[0]];
  const mid = Math.ceil(texts.length / 2);
  const a = await translateBatch(client, system, texts.slice(0, mid), context, signal);
  const b = await translateBatch(client, system, texts.slice(mid), context, signal);
  return [...a, ...b];
}

async function handleText(req: Extract<PortRequest, { kind: 'text' }>, signal: AbortSignal): Promise<PortResponse> {
  const s = await loadSettings();
  const picked = pickProvider(s, 'text');
  if (!picked) throw noModel();
  const cfg = (await syncServedModel(picked)).provider;
  const glossary = s.translate?.glossary ?? '';
  const keys = await Promise.all(req.texts.map((text) => hashKey(['t1', cfg.baseUrl, cfg.model, req.target, req.markers, glossary, text])));
  const hits: (string | undefined)[] = req.bypassCache ? keys.map(() => undefined) : await cacheGetMany<string>('text', keys);
  const missing = hits.flatMap((h, i) => (h === undefined ? [i] : []));
  if (!missing.length) return { id: req.id, ok: true, texts: hits as string[], cached: true };
  const system = textSystemPrompt({ target: req.target, glossary, markers: req.markers });
  const translated = await textLimiter.run(
    () =>
      translateBatch(
        clientFor(cfg),
        system,
        missing.map((i) => req.texts[i]),
        req.context,
        signal,
      ),
    signal,
  );
  const out = [...hits] as string[];
  missing.forEach((i, j) => (out[i] = translated[j]));
  await cacheSetMany(
    'text',
    missing.map((i, j) => [keys[i], translated[j]] as [string, string]),
  );
  return { id: req.id, ok: true, texts: out };
}

async function readImage(client: LLMClient, piece: Piece, target: string, glossary: string, signal: AbortSignal) {
  const messages: ChatMessage[] = [
    { role: 'system', content: imageSystemPrompt({ target, glossary }) },
    { role: 'user', content: imageUserPrompt(piece.width, piece.height), images: [piece.dataUrl], keepImages: true },
  ];
  const res = await client.chat(messages, [], signal);
  let raw = parseImageItems(res.content);
  if (raw === null) {
    // One nudge: small models sometimes describe the picture instead of answering in JSON.
    const again = await client.chat(
      [...messages, { role: 'assistant', content: res.content }, { role: 'user', content: 'Reply with only the JSON object described, nothing else.' }],
      [],
      signal,
    );
    raw = parseImageItems(again.content);
    if (raw === null) {
      throw new Error(
        t(`모델 답에서 글자 위치를 읽지 못했습니다: ${again.content.slice(0, 160)}`, `Could not read text boxes from the model's reply: ${again.content.slice(0, 160)}`),
      );
    }
  }
  return raw;
}

async function handleImage(req: Extract<PortRequest, { kind: 'image' }>, signal: AbortSignal): Promise<PortResponse> {
  const s = await loadSettings();
  const picked = pickProvider(s, 'image');
  if (!picked) throw noModel();
  const cfg = (await syncServedModel(picked)).provider;
  const tr = s.translate ?? {};
  const maxSide = tr.imageMaxSide ?? 1280;
  const format = tr.boxFormat ?? 'auto';
  const glossary = tr.glossary ?? '';
  let piece: Piece;
  if (req.source.type === 'url') {
    let bmp: ImageBitmap;
    try {
      // The address is whatever the page put in its <img>: web addresses only.
      if (!/^https?:\/\//i.test(req.source.url)) throw new Error('not a web address');
      bmp = await fetchBitmap(req.source.url, req.source.pageUrl, req.source.size, req.source.imageId);
    } catch (e) {
      return { id: req.id, ok: false, fetchFailed: true, error: t(`이미지를 내려받지 못했습니다 (${(e as Error).message})`, `Could not download the image (${(e as Error).message})`) };
    }
    piece = await cropRegion(bmp, req.region, maxSide);
  } else {
    piece = await pieceFromDataUrl(req.source.dataUrl, maxSide);
  }
  // Keyed by the pixels sent, not only the address: an image replaced under the same URL is read again.
  let key: string | undefined;
  if (req.cacheKey) {
    key = await hashKey(['i2', cfg.baseUrl, cfg.model, req.target, glossary, format, maxSide, req.cacheKey, piece.dataUrl]);
    const [hit] = await cacheGetMany<ImageItem[]>('image', [key]);
    if (hit) return { id: req.id, ok: true, items: hit, cached: true };
  }
  let raw;
  try {
    raw = await imageLimiter.run(() => readImage(clientFor(cfg), piece, req.target, glossary, signal), signal);
  } catch (e) {
    const msg = (e as Error).message;
    // Text-only models reject images in many different words; say what to do.
    if (!cfg.vision && !/aborted|중단/i.test(msg)) {
      throw new Error(
        `${msg}\n${t(`이미지 번역에는 비전 모델이 필요합니다. 설정에서 비전 모델을 연결하고 "비전 모델"을 켜세요 (지금: ${cfg.model}).`, `Image translation needs a vision model. Connect one in Settings and turn on "Vision model" (now: ${cfg.model}).`)}`,
      );
    }
    throw e;
  }
  const items = normalizeBoxes(raw, piece.width, piece.height, format).map((it) => ({ ...it, ...boxStyle(piece.rgba, piece.width, piece.height, it.box) }));
  if (key) await cacheSetMany('image', [[key, items]]);
  return { id: req.id, ok: true, items };
}

async function handleCapture(req: Extract<PortRequest, { kind: 'capture' }>, port: chrome.runtime.Port): Promise<PortResponse> {
  const tabId = port.sender?.tab?.id;
  if (tabId == null) throw new Error('no tab');
  if (port.sender?.frameId) throw new Error(t('프레임 안의 이미지는 화면 캡처로 번역할 수 없습니다.', 'Images inside frames cannot be translated from a screen capture.'));
  const notShown = t('이 이미지는 탭이 화면에 보일 때만 번역할 수 있습니다.', 'This image can only be translated while its tab is on screen.');
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error(notShown);
  const s = await loadSettings();
  const stillShown = async () => {
    const now = await chrome.tabs.get(tabId).catch(() => null);
    return !!now?.active && now.windowId === tab.windowId;
  };
  try {
    const piece = await captureRect(tab.windowId, req.rect, req.viewportWidth, s.translate?.imageMaxSide ?? 1280, stillShown);
    return { id: req.id, ok: true, dataUrl: piece.dataUrl };
  } catch (e) {
    if (e instanceof TabNotShownError) throw new Error(notShown);
    throw e;
  }
}

// Model calls can take a minute; keep the service worker alive while any job runs.
let running = 0;
let keepAlive: ReturnType<typeof setInterval> | undefined;
function track(delta: number) {
  running += delta;
  if (running > 0 && !keepAlive) keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20_000);
  if (running <= 0 && keepAlive) {
    clearInterval(keepAlive);
    keepAlive = undefined;
  }
}

export function startTranslateService() {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME) return;
    const jobs = new Map<number, AbortController>();
    let open = true;
    port.onDisconnect.addListener(() => {
      open = false;
      for (const c of jobs.values()) c.abort();
      jobs.clear();
    });
    const reply = (r: PortResponse) => {
      if (open) port.postMessage(r);
    };
    port.onMessage.addListener(async (req: PortRequest) => {
      if (req.kind === 'ping') return;
      if (req.kind === 'cancel') {
        jobs.get(req.id)?.abort();
        jobs.delete(req.id);
        return;
      }
      const ctrl = new AbortController();
      jobs.set(req.id, ctrl);
      track(1);
      try {
        const res =
          req.kind === 'text' ? await handleText(req, ctrl.signal) : req.kind === 'image' ? await handleImage(req, ctrl.signal) : await handleCapture(req, port);
        if (!ctrl.signal.aborted) reply(res);
      } catch (e) {
        if (!ctrl.signal.aborted) reply({ id: req.id, ok: false, error: (e as Error).message || String(e) });
      } finally {
        jobs.delete(req.id);
        track(-1);
      }
    });
  });
}
