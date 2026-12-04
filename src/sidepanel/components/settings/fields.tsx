import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';

/** A number input that lets the user clear and retype without the value snapping back mid-edit. */
export function NumberField({ value, min, max, onCommit, ...rest }: { value: number; min: number; max: number; onCommit: (n: number) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min' | 'max'>) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    const next = Number.isFinite(n) && text.trim() !== '' ? Math.min(max, Math.max(min, n)) : value;
    setText(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
}

/** A text field (or textarea) that saves when it loses focus, not on every keystroke. */
export function CommitText({
  value,
  onCommit,
  multiline,
  testId,
  ...rest
}: { value: string; onCommit: (v: string) => void; multiline?: boolean; testId?: string; placeholder?: string; type?: string; autoComplete?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (text.trim() !== value.trim()) onCommit(text.trim());
  };
  if (multiline) return <textarea rows={3} data-testid={testId} placeholder={rest.placeholder} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
  return (
    <input
      {...rest}
      data-testid={testId}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
}

/** A checkbox with a short label and, under it, the fine print. */
export function Check({ label, desc, testId, checked, onChange }: { label: string; desc?: string; testId?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" data-testid={testId} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="check-text">
        {label}
        {desc && <small>{desc}</small>}
      </span>
    </label>
  );
}

/** Background a setting needs once, folded away until asked for. */
export function More({ children }: { children: React.ReactNode }) {
  return (
    <details className="more">
      <summary>{t('자세히', 'Details')}</summary>
      <p className="hint small">{children}</p>
    </details>
  );
}
