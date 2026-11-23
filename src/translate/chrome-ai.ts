// Chrome's on-device Translator API (Chrome 138+), used when the user picks the
// "Chrome built-in" engine. Only language pairs whose model is already on the
// device are used (downloading one needs a click in the page); anything else
// falls back to the connected model.

interface ChromeTranslator {
  translate(text: string): Promise<string>;
}
interface TranslatorStatic {
  availability(o: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
  create(o: { sourceLanguage: string; targetLanguage: string }): Promise<ChromeTranslator>;
}

const translators = new Map<string, Promise<ChromeTranslator | null>>();

function api(): TranslatorStatic | undefined {
  return (globalThis as unknown as { Translator?: TranslatorStatic }).Translator;
}

export function chromeTranslatorExists(): boolean {
  return !!api();
}

/** Our language codes → the BCP 47 tags the Translator API uses. */
export function toApiLang(code: string): string {
  const c = code.toLowerCase();
  if (/^zh-(tw|hk|mo|hant)/.test(c)) return 'zh-Hant';
  if (c.startsWith('zh')) return 'zh';
  return c.split('-')[0];
}

function detect(text: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.i18n.detectLanguage(text, (r) => {
        const top = r?.languages?.[0];
        resolve(top && top.language !== 'und' && (r.isReliable || top.percentage > 70) ? top.language : undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}

function translatorFor(source: string, target: string): Promise<ChromeTranslator | null> {
  const key = `${source}>${target}`;
  let p = translators.get(key);
  if (!p) {
    p = (async () => {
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
    translators.set(key, p);
  }
  return p;
}

/**
 * Translates what the on-device models can; undefined entries are left for the
 * model. Text detected as the target language comes back unchanged.
 */
export async function chromeTranslate(texts: string[], target: string): Promise<(string | undefined)[]> {
  if (!api()) return texts.map(() => undefined);
  const to = toApiLang(target);
  const pageLang = document.documentElement.lang ? toApiLang(document.documentElement.lang) : undefined;
  const out: (string | undefined)[] = [];
  for (const text of texts) {
    const detected = await detect(text);
    const from = detected ? toApiLang(detected) : pageLang;
    if (!from) {
      out.push(undefined);
      continue;
    }
    if (from === to) {
      out.push(text);
      continue;
    }
    const tr = await translatorFor(from, to);
    try {
      out.push(tr ? await tr.translate(text) : undefined);
    } catch {
      out.push(undefined);
    }
  }
  return out;
}
