// Chrome's on-device Translator API (Chrome 138+), used first in 'auto' mode and
// when the user picks 'chrome'. Only language pairs whose model is already on
// the device are used (downloading one needs a user gesture in the page);
// unsupported pairs and mixed-language / low-confidence paragraphs (in 'auto' mode)
// return undefined so the caller routes them to the connected LLM.
import type { TranslateEngine } from '../lib/settings-store';

interface ChromeTranslator {
  translate(text: string): Promise<string>;
}
interface TranslatorStatic {
  availability(o: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
  create(o: { sourceLanguage: string; targetLanguage: string }): Promise<ChromeTranslator>;
}
interface ChromeLanguageDetector {
  detect(text: string): Promise<{ detectedLanguage?: string; confidence?: number }[]>;
}
interface LanguageDetectorStatic {
  availability(): Promise<string>;
  create(): Promise<ChromeLanguageDetector>;
}

const translators = new Map<string, Promise<ChromeTranslator | null>>();
let detectorPromise: Promise<ChromeLanguageDetector | null> | undefined;

function api(): TranslatorStatic | undefined {
  return (globalThis as unknown as { Translator?: TranslatorStatic }).Translator;
}

function detectorApi(): LanguageDetectorStatic | undefined {
  return (globalThis as unknown as { LanguageDetector?: LanguageDetectorStatic }).LanguageDetector;
}

/** For tests: drop cached Translator / LanguageDetector instances between runs. */
export function resetChromeTranslators() {
  translators.clear();
  detectorPromise = undefined;
}

/** Our language codes → the BCP 47 tags the Translator API uses. */
export function toApiLang(code: string): string {
  const c = code.toLowerCase();
  if (/^zh-(tw|hk|mo|hant)/.test(c)) return 'zh-Hant';
  if (c.startsWith('zh')) return 'zh';
  return c.split('-')[0];
}

/** Resolves the effective translation engine for a hostname (site override → global → 'auto'). */
export function resolveEngineForHost(
  globalEngine: TranslateEngine | undefined,
  siteEngines: Record<string, TranslateEngine> | undefined,
  host: string,
): TranslateEngine {
  return (host && siteEngines?.[host]) || globalEngine || 'auto';
}

export interface DetectedLang {
  lang?: string;
  mixed: boolean;
  confident: boolean;
}

/**
 * Pure check for whether `chrome.i18n.detectLanguage` indicates a mixed-language or
 * unreliable/low-share paragraph. Note that `percentage` is byte share, not probability,
 * so `!isReliable` is always treated as uncertain in strict 'auto' mode.
 */
export function isMixedOrUncertain(languages: { language: string; percentage: number }[] | undefined, isReliable: boolean): boolean {
  if (!isReliable || !languages?.length) return true;
  const valid = languages.filter((l) => l.language && l.language !== 'und');
  if (!valid.length) return true;
  const top = valid[0];
  const second = valid[1];
  // Top language covers less than 80% of bytes (e.g. 60/40 with 'und' or 3-way split).
  if (top.percentage < 80) return true;
  // Two distinct languages with significant share → mixed-language paragraph.
  if (second && toApiLang(second.language) !== toApiLang(top.language) && second.percentage >= 20) return true;
  return false;
}

/** Pure check for Chrome 138+ `LanguageDetector` probability scores (0–1). */
export function evaluateDetectorResults(results: { detectedLanguage?: string; confidence?: number }[] | undefined): DetectedLang {
  if (!results?.length) return { lang: undefined, mixed: true, confident: false };
  const valid = results.filter((r) => r.detectedLanguage && r.detectedLanguage !== 'und');
  if (!valid.length) return { lang: undefined, mixed: true, confident: false };
  const top = valid[0];
  const second = valid[1];
  const topConf = top.confidence ?? 0;
  const secConf = second?.confidence ?? 0;
  const mixed =
    topConf < 0.75 ||
    (!!second && toApiLang(second.detectedLanguage!) !== toApiLang(top.detectedLanguage!) && secConf >= 0.2);
  return {
    lang: topConf >= 0.5 ? top.detectedLanguage : undefined,
    mixed,
    confident: !mixed,
  };
}

function getLanguageDetector(): Promise<ChromeLanguageDetector | null> {
  if (!detectorPromise) {
    const created = (async () => {
      const D = detectorApi();
      if (!D) return null;
      try {
        const a = await D.availability();
        if (a !== 'available') return null;
        return await D.create();
      } catch {
        return null;
      }
    })();
    detectorPromise = created;
    void created.then((det) => {
      if (!det && detectorPromise === created) detectorPromise = undefined;
    });
  }
  return detectorPromise;
}

async function detectInfo(text: string): Promise<DetectedLang> {
  const det = await getLanguageDetector();
  if (det) {
    try {
      return evaluateDetectorResults(await det.detect(text));
    } catch {
      // fall through to chrome.i18n.detectLanguage
    }
  }
  return new Promise((resolve) => {
    try {
      chrome.i18n.detectLanguage(text, (r) => {
        if (chrome.runtime?.lastError) {
          resolve({ lang: undefined, mixed: true, confident: false });
          return;
        }
        const langs = r?.languages ?? [];
        const valid = langs.filter((l) => l.language && l.language !== 'und');
        const top = valid[0];
        const mixedOrUncertain = isMixedOrUncertain(langs, !!r?.isReliable);
        const usableLang = top && (!!r?.isReliable || top.percentage > 70) ? top.language : undefined;
        resolve({
          lang: usableLang,
          mixed: mixedOrUncertain,
          confident: !!top && !mixedOrUncertain,
        });
      });
    } catch {
      resolve({ lang: undefined, mixed: true, confident: false });
    }
  });
}

function translatorFor(source: string, target: string): Promise<ChromeTranslator | null> {
  const key = `${source}>${target}`;
  let p = translators.get(key);
  if (!p) {
    const created = (async () => {
      const T = api();
      if (!T) return null;
      try {
        const a = await T.availability({ sourceLanguage: source, targetLanguage: target });
        if (a !== 'available') return null;
        return await T.create({ sourceLanguage: source, targetLanguage: target });
      } catch {
        return null;
      }
    })();
    p = created;
    translators.set(key, p);
    void created.then((tr) => {
      if (!tr && translators.get(key) === created) translators.delete(key);
    });
  }
  return p;
}

/**
 * Translates what the on-device models can; undefined entries are left for the
 * connected LLM. Text detected as the target language comes back unchanged.
 * When `strictMixed` is true (used in 'auto' mode), mixed-language or uncertain
 * paragraphs return undefined so they are routed to the LLM.
 */
export async function chromeTranslate(
  texts: string[],
  target: string,
  opts: { strictMixed?: boolean } = {},
): Promise<(string | undefined)[]> {
  if (!api()) return texts.map(() => undefined);
  const to = toApiLang(target);
  const pageLang = typeof document !== 'undefined' && document.documentElement.lang ? toApiLang(document.documentElement.lang) : undefined;
  const unavailableInBatch = new Set<string>();
  const out: (string | undefined)[] = [];
  for (const text of texts) {
    const info = await detectInfo(text);
    if (opts.strictMixed && info.mixed) {
      out.push(undefined);
      continue;
    }
    const from = info.lang ? toApiLang(info.lang) : opts.strictMixed ? undefined : pageLang;
    if (!from) {
      out.push(undefined);
      continue;
    }
    if (from === to) {
      out.push(text);
      continue;
    }
    const pairKey = `${from}>${to}`;
    if (unavailableInBatch.has(pairKey)) {
      out.push(undefined);
      continue;
    }
    const tr = await translatorFor(from, to);
    if (!tr) {
      unavailableInBatch.add(pairKey);
      out.push(undefined);
      continue;
    }
    try {
      out.push(await tr.translate(text));
    } catch {
      out.push(undefined);
    }
  }
  return out;
}
