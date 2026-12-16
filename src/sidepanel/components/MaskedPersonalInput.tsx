import { useState, type ComponentPropsWithoutRef } from 'react';
import { t } from '../../lib/i18n';

type Props = Pick<ComponentPropsWithoutRef<'input'>, 'id' | 'value' | 'onChange' | 'placeholder' | 'aria-label'> & {
  'data-testid': string;
};

export function MaskedPersonalInput(props: Props) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="row tight">
      <input
        {...props}
        type="text"
        className={visible ? 'grow' : 'grow personal-value-hidden'}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
      />
      <button type="button" className="ghost small-btn" aria-controls={props.id} onClick={() => setVisible(!visible)}>
        {visible ? t('가리기', 'Hide') : t('보기', 'Show')}
      </button>
    </div>
  );
}
