// The session screen's composer pieces (session-screen §4): the thinking depth next to the model,
// and the icons of the attach, send and stop buttons.
import { t } from '../../lib/i18n';
import { THINKING, thinkingOf, type ProviderConfig, type Thinking } from '../../lib/providers';
import type { Settings } from '../../lib/settings';

/** Short names: the composer row is narrow (the settings form keeps the long ones). */
const SHORT_LABEL: Record<Thinking, () => string> = {
  off: () => t('끔', 'off'),
  on: () => t('켬', 'on'),
  low: () => 'low',
  medium: () => 'medium',
  high: () => 'high',
  xhigh: () => 'xhigh',
  max: () => 'max',
};

/** The settings with the thinking depth of connection `id` changed; the other connections are kept as they are. */
export function withThinking(settings: Settings, id: string, level: Thinking | undefined): Settings {
  return {
    ...settings,
    providers: settings.providers.map((p): ProviderConfig => (p.id === id ? { ...p, thinking: level, think: undefined } : p)),
  };
}

export interface ThinkingSelectProps {
  provider: ProviderConfig | undefined;
  settings: Settings;
  saveSettings: (s: Settings) => Promise<void>;
  disabled?: boolean;
}

/** `생각 [단계]`: the depth of the chat's connection, the same value as in Settings → Models. Applies from the next request. */
export function ThinkingSelect({ provider, settings, saveSettings, disabled }: ThinkingSelectProps) {
  if (!provider) return null;
  return (
    <label className="chat-eff" title={t('생각 깊이 — 다음 요청부터 적용', 'Thinking depth — from the next request')}>
      <span className="muted">{t('생각', 'Think')}</span>
      <select
        data-testid="chat-thinking"
        aria-label={t('생각 깊이', 'Thinking depth')}
        value={thinkingOf(provider) ?? ''}
        disabled={disabled}
        onChange={(e) => void saveSettings(withThinking(settings, provider.id, (e.target.value || undefined) as Thinking | undefined))}
      >
        <option value="">{t('기본', 'default')}</option>
        {THINKING.map((x) => (
          <option key={x} value={x}>
            {SHORT_LABEL[x]()}
          </option>
        ))}
      </select>
    </label>
  );
}

const ICON_PATH = {
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9.5a1.5 1.5 0 1 0 0-.01',
  up: 'M12 20V4m-7 7 7-7 7 7',
} as const;

/** A line icon of the mock-up (24×24, stroke). Decorative: the button carries the label. */
export function Icon({ name }: { name: keyof typeof ICON_PATH }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={ICON_PATH[name]} />
    </svg>
  );
}
