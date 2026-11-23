// Languages the translator offers as targets, and a cheap script check used to
// skip text that is obviously already in the target language.

export interface Language {
  code: string;
  /** Name in the language itself (shown in the picker). */
  native: string;
  /** English name, used in prompts: models follow English language names best. */
  english: string;
  ko: string;
}

export const LANGUAGES: Language[] = [
  { code: 'ko', native: '한국어', english: 'Korean', ko: '한국어' },
  { code: 'en', native: 'English', english: 'English', ko: '영어' },
  { code: 'ja', native: '日本語', english: 'Japanese', ko: '일본어' },
  { code: 'zh-CN', native: '简体中文', english: 'Simplified Chinese', ko: '중국어(간체)' },
  { code: 'zh-TW', native: '繁體中文', english: 'Traditional Chinese', ko: '중국어(번체)' },
  { code: 'es', native: 'Español', english: 'Spanish', ko: '스페인어' },
  { code: 'fr', native: 'Français', english: 'French', ko: '프랑스어' },
  { code: 'de', native: 'Deutsch', english: 'German', ko: '독일어' },
  { code: 'it', native: 'Italiano', english: 'Italian', ko: '이탈리아어' },
  { code: 'pt', native: 'Português', english: 'Portuguese', ko: '포르투갈어' },
  { code: 'ru', native: 'Русский', english: 'Russian', ko: '러시아어' },
  { code: 'uk', native: 'Українська', english: 'Ukrainian', ko: '우크라이나어' },
  { code: 'pl', native: 'Polski', english: 'Polish', ko: '폴란드어' },
  { code: 'nl', native: 'Nederlands', english: 'Dutch', ko: '네덜란드어' },
  { code: 'sv', native: 'Svenska', english: 'Swedish', ko: '스웨덴어' },
  { code: 'tr', native: 'Türkçe', english: 'Turkish', ko: '튀르키예어' },
  { code: 'ar', native: 'العربية', english: 'Arabic', ko: '아랍어' },
  { code: 'he', native: 'עברית', english: 'Hebrew', ko: '히브리어' },
  { code: 'hi', native: 'हिन्दी', english: 'Hindi', ko: '힌디어' },
  { code: 'th', native: 'ไทย', english: 'Thai', ko: '태국어' },
  { code: 'vi', native: 'Tiếng Việt', english: 'Vietnamese', ko: '베트남어' },
  { code: 'id', native: 'Bahasa Indonesia', english: 'Indonesian', ko: '인도네시아어' },
  { code: 'ms', native: 'Bahasa Melayu', english: 'Malay', ko: '말레이어' },
  { code: 'fil', native: 'Filipino', english: 'Filipino', ko: '필리핀어' },
];

export function findLanguage(code?: string): Language | undefined {
  if (!code) return undefined;
  const c = code.toLowerCase();
  return (
    LANGUAGES.find((l) => l.code.toLowerCase() === c) ??
    // zh-hans / zh-sg → simplified, zh-hant / zh-hk / zh-mo → traditional, en-US → en …
    (/^zh-(hant|hk|mo|tw)/.test(c) ? LANGUAGES.find((l) => l.code === 'zh-TW') : undefined) ??
    (/^zh/.test(c) ? LANGUAGES.find((l) => l.code === 'zh-CN') : undefined) ??
    LANGUAGES.find((l) => l.code.toLowerCase() === c.split('-')[0])
  );
}

/** The target to use when the user picked none: Korean for the Korean UI, else the browser's language. */
export function defaultTarget(uiLang: string, browserLang?: string): string {
  if (uiLang === 'ko') return 'ko';
  return findLanguage(browserLang)?.code ?? 'en';
}

const SCRIPTS: Record<string, RegExp> = {
  hangul: /[ᄀ-ᇿ㄰-㆏가-힯]/g,
  kana: /[぀-ヿㇰ-ㇿ]/g,
  han: /[㐀-䶿一-鿿豈-﫿]/g,
  cyrillic: /[Ѐ-ӿ]/g,
  arabic: /[؀-ۿݐ-ݿ]/g,
  hebrew: /[֐-׿]/g,
  devanagari: /[ऀ-ॿ]/g,
  thai: /[฀-๿]/g,
  latin: /[A-Za-zÀ-ɏ]/g,
};

function count(text: string, re: RegExp) {
  return text.match(re)?.length ?? 0;
}

/**
 * True when the text is clearly written in the target language already, judged
 * by its letters' scripts. Latin-script targets can't be told apart this way
 * (English vs Spanish), so they return false and the model decides.
 */
export function looksLikeTarget(text: string, target: string): boolean {
  const letters = count(text, /\p{L}/gu);
  if (!letters) return true; // numbers, symbols: nothing to translate
  const share = (re: RegExp) => count(text, re) / letters;
  switch (target.split('-')[0]) {
    case 'ko':
      return share(SCRIPTS.hangul) > 0.6;
    case 'ja':
      // Japanese mixes kana and kanji; any real amount of kana means Japanese.
      return share(SCRIPTS.kana) > 0.15 && share(SCRIPTS.kana) + share(SCRIPTS.han) > 0.7;
    case 'zh':
      return share(SCRIPTS.han) > 0.7 && share(SCRIPTS.kana) < 0.02;
    case 'ru':
    case 'uk':
      return share(SCRIPTS.cyrillic) > 0.7;
    case 'ar':
      return share(SCRIPTS.arabic) > 0.7;
    case 'he':
      return share(SCRIPTS.hebrew) > 0.7;
    case 'hi':
      return share(SCRIPTS.devanagari) > 0.7;
    case 'th':
      return share(SCRIPTS.thai) > 0.7;
    default:
      return false;
  }
}

/** True for a Latin-script target and text with (almost) no Latin letters, i.e. surely foreign. */
export function surelyForeign(text: string, target: string): boolean {
  const latinTarget = !['ko', 'ja', 'zh', 'ru', 'uk', 'ar', 'he', 'hi', 'th'].includes(target.split('-')[0]);
  const letters = count(text, /\p{L}/gu);
  return latinTarget && letters > 0 && count(text, SCRIPTS.latin) / letters < 0.2;
}
