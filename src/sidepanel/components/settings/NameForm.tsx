import { useState } from 'react';
import { t } from '../../../lib/i18n';
import { describeProjectError } from './projectErrors';

interface Props {
  initial?: string;
  submitLabel: string;
  placeholder?: string;
  testId: string;
  /** Throws to show a message under the field; the form stays open. */
  onSubmit: (name: string) => Promise<void>;
  onCancel?: () => void;
}

export function NameForm({ initial = '', submitLabel, placeholder, testId, onSubmit, onCancel }: Props) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit(name);
      if (!initial) setName('');
    } catch (err) {
      setError(describeProjectError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="proj-name-form" onSubmit={submit} data-testid={`${testId}-form`}>
      <div className="row">
        <input
          type="text"
          value={name}
          placeholder={placeholder}
          aria-label={placeholder ?? submitLabel}
          data-testid={`${testId}-input`}
          onChange={(e) => setName(e.target.value)}
          autoFocus={!!initial}
        />
        <button type="submit" disabled={busy} data-testid={`${testId}-submit`}>
          {submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="ghost" onClick={onCancel}>
            {t('취소', 'Cancel')}
          </button>
        )}
      </div>
      {error && (
        <div className="attach-error" role="alert" data-testid={`${testId}-error`}>
          {error}
        </div>
      )}
    </form>
  );
}
