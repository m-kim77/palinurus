import { useEffect, useState } from 'react';
import { getLang, t } from '../../../lib/i18n';
import { QUICK_PROMPTS } from '../../../lib/settings';

export function QuickPromptsEditor({ value, onCommit }: { value: string[]; onCommit: (v: string[]) => void }) {
  const [confirmReset, setConfirmReset] = useState(false);
  const [text, setText] = useState(value.join('\n'));
  useEffect(() => setText(value.join('\n')), [value]);
  const commit = () => {
    const list = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (list.join('\n') !== value.join('\n')) onCommit(list);
  };
  return (
    <>
      <textarea data-testid="quick-prompts" rows={5} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />
      <div className="row">
        <button
          className="ghost"
          data-testid="quick-prompts-reset"
          onBlur={() => setConfirmReset(false)}
          onClick={() => {
            if (confirmReset) onCommit(QUICK_PROMPTS[getLang()]);
            setConfirmReset(!confirmReset);
          }}
        >
          {confirmReset ? t('한 번 더 눌러 초기화', 'Press again to reset') : t('기본값으로', 'Reset to defaults')}
        </button>
      </div>
    </>
  );
}
