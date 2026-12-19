/**
 * Who is working, as the activity indicators show it: a short model or client name, and the
 * colour of its maker (only the big ones; every other maker and local model gets the default).
 * Colours only, never logos: the shrimp is Palinurus's own.
 */
import { t } from '../i18n';

/** Chrome's tab group colours. */
export type GroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';

export interface Brand {
  key: 'default' | 'anthropic' | 'openai' | 'google';
  /** The shrimp, border and cursor colour. */
  color: string;
  /** The nearest tab group colour. */
  group: GroupColor;
}

export const DEFAULT_BRAND: Brand = { key: 'default', color: '#187E80', group: 'cyan' };
const BRANDS: readonly { test: RegExp; brand: Brand }[] = [
  { test: /claude|anthropic|sonnet|opus|haiku|fable/i, brand: { key: 'anthropic', color: '#D97757', group: 'orange' } },
  { test: /\bgpt|openai|codex|\bo[1-9](-|$)|chatgpt/i, brand: { key: 'openai', color: '#1A1A1A', group: 'grey' } },
  { test: /gemini|google|antigravity/i, brand: { key: 'google', color: '#4285F4', group: 'blue' } },
];

/**
 * The maker of a model or MCP client, read from its name. A local server's model (Ollama, LM
 * Studio) keeps the default even when it runs a big maker's open model: it is not that company's service.
 */
export function brandOf(name: string, local = false): Brand {
  if (local) return DEFAULT_BRAND;
  return BRANDS.find((b) => b.test.test(name))?.brand ?? DEFAULT_BRAND;
}

const MAX_NAME = 24;

/**
 * A model id as people say it: "claude-sonnet-5-5" → "Sonnet 5.5", "models/gemini-3-pro" →
 * "gemini-3-pro"; a path or tag before the name and a date after it are dropped.
 */
export function shortModelName(model: string): string {
  let m = model.trim().split('/').pop() ?? '';
  m = m.replace(/[-_@]?(20\d{6}|20\d\d-\d\d-\d\d)$/, '').replace(/:latest$/, '');
  const claude = /^claude-(?:(\d+)(?:-(\d+))?-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d)(?!\d))?)?/i.exec(m);
  if (claude) {
    const family = claude[3][0].toUpperCase() + claude[3].slice(1).toLowerCase();
    const major = claude[4] ?? claude[1];
    const minor = claude[4] ? claude[5] : claude[2];
    return major ? `${family} ${major}${minor ? `.${minor}` : ''}` : family;
  }
  return m.length > MAX_NAME ? `${m.slice(0, MAX_NAME - 1)}…` : m || 'AI';
}

const VERBS: Record<string, [ko: string, en: string]> = {
  click: ['클릭 중', 'clicking'],
  type: ['입력 중', 'typing'],
  fill_form: ['입력 중', 'filling in'],
  fill_saved: ['입력 중', 'filling in'],
  fill_identity: ['입력 중', 'filling in'],
  select_option: ['고르는 중', 'choosing'],
  press_key: ['키 누르는 중', 'pressing a key'],
  hover: ['가리키는 중', 'pointing'],
  drag: ['끄는 중', 'dragging'],
  scroll: ['스크롤 중', 'scrolling'],
  load_all: ['스크롤 중', 'scrolling'],
  run_steps: ['여러 동작 중', 'acting'],
  navigate: ['이동 중', 'opening a page'],
  go_back: ['이동 중', 'going back'],
  go_forward: ['이동 중', 'going forward'],
  reload: ['새로고침 중', 'reloading'],
  open_tab: ['탭 여는 중', 'opening a tab'],
  switch_tab: ['탭 옮기는 중', 'switching tabs'],
  screenshot: ['화면 보는 중', 'looking'],
  view_images: ['이미지 보는 중', 'looking at images'],
  view_hidden: ['숨은 항목 보는 중', 'looking at hidden fields'],
  upload_file: ['파일 올리는 중', 'uploading'],
  wait: ['기다리는 중', 'waiting'],
};

/** What a tool call is doing, in a few words: "클릭 중"; reading tools are "읽는 중". */
export function activityVerb(tool: string): string {
  const v = VERBS[tool];
  return v ? t(...v) : t('읽는 중', 'reading');
}

/** A chat model connection as the indicators name it: model name, and its maker's colour unless it runs on this machine. */
export function connectionWorker(p: { kind: string; baseUrl: string; model: string; name: string }, isLocal: (url: string) => boolean): { who: string; brand: Brand } {
  const model = p.model || p.name;
  return { who: shortModelName(model), brand: brandOf(model, p.kind === 'ollama' || isLocal(p.baseUrl)) };
}
