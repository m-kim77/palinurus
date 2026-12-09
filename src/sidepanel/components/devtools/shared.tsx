import { useEffect, useState } from 'react';
import { consoleLog } from '../../../lib/browser/console';
import { networkLog } from '../../../lib/browser/network';
import { t } from '../../../lib/i18n';

/** How long "copied" stays on screen. */
const COPIED_MS = 1800;

/** Re-renders whenever a request or console message is recorded (entries change in place as responses arrive). */
export function useLogs(): void {
  const [, force] = useState(0);
  useEffect(() => networkLog.subscribe(() => force((n) => n + 1)), []);
  useEffect(() => consoleLog.subscribe(() => force((n) => n + 1)), []);
}

export interface CopyState {
  /** What to tell the user about the last copy; empty when there is nothing to say. */
  note: string;
  failed: boolean;
  copy: (text: string, done: string) => Promise<void>;
}

/** Writes to the clipboard and says so for a moment; a refusal is reported instead of dropped. */
export function useCopy(): CopyState {
  const [state, setState] = useState({ note: '', failed: false });
  useEffect(() => {
    if (!state.note || state.failed) return;
    const timer = setTimeout(() => setState({ note: '', failed: false }), COPIED_MS);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setState({ note: done, failed: false });
    } catch (e) {
      setState({ note: t(`복사하지 못했습니다: ${(e as Error).message}`, `Could not copy: ${(e as Error).message}`), failed: true });
    }
  };
  return { ...state, copy };
}

interface MaskToggleProps {
  mask: boolean;
  onChange: (mask: boolean) => void;
  testId?: string;
}

/** Whether copies and saved files hide cookies, tokens and passwords. On unless the user turns it off. */
export function MaskToggle({ mask, onChange, testId }: MaskToggleProps) {
  return (
    <label className="mask-toggle small" title={t(
        '쿠키, Authorization, 주소와 폼·JSON 안의 토큰·비밀번호 값을 가린 채 복사·저장합니다. 화면에는 그대로 보입니다. 본문 속 자유로운 글에 섞인 값은 가리지 못하니 붙여 넣기 전에 확인하세요.',
        'Copies and saves with cookies, Authorization, and token/password values in URLs, forms and JSON hidden. The screen still shows them. A value mixed into free text in a body is not caught, so check before you paste.',
      )}>
      <input type="checkbox" checked={mask} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      {t('비밀값 가리기', 'Hide secrets')}
    </label>
  );
}

export function saveFile(name: string, text: string, mime: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
