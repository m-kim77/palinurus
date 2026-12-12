import { useId, useLayoutEffect, useRef } from 'react';
import { SHOWN_KINDS, kindName, type AllowKind } from '../../../lib/autoallow/rules';
import { t } from '../../../lib/i18n';

const RIGHT_AWAY = () => t('바로 실행', 'Runs right away');
const ASKS_FIRST = () => t('확인 후 실행', 'Asks first');

interface ChipProps {
  kind: AllowKind;
  on: boolean;
  disabled?: boolean;
  onToggle: (kind: AllowKind) => void;
  chipRef: (kind: AllowKind, el: HTMLButtonElement | null) => void;
}

/** One kind of action: a toggle button whose pressed state means "runs right away". */
function Chip({ kind, on, disabled, onToggle, chipRef }: ChipProps) {
  const hint = on ? t('누르면 "확인 후 실행"으로 옮깁니다', 'Press to move it to "Asks first"') : t('누르면 "바로 실행"으로 옮깁니다', 'Press to move it to "Runs right away"');
  return (
    <button
      ref={(el) => chipRef(kind, el)}
      type="button"
      className={`pill lvl-chip ${on ? 'warn' : 'ok'}`}
      data-testid={`autonomy-chip-${kind}`}
      aria-pressed={on}
      aria-label={kindName(kind)}
      title={`${on ? RIGHT_AWAY() : ASKS_FIRST()}. ${hint}`}
      disabled={disabled}
      onClick={() => onToggle(kind)}
    >
      {kindName(kind)}
    </button>
  );
}

interface LevelChipsProps {
  /** The kinds that run right away now. */
  kinds: readonly AllowKind[];
  onToggle: (kind: AllowKind) => void;
  disabled?: boolean;
}

/** What the level does with each kind of action; a press on a chip moves it to the other side. */
export function LevelChips({ kinds, onToggle, disabled }: LevelChipsProps) {
  const id = useId();
  const chips = useRef(new Map<AllowKind, HTMLButtonElement>());
  /** The chip last pressed while it had focus: it moves to the other side, and focus follows it. */
  const follow = useRef<AllowKind | null>(null);
  const chipRef = (kind: AllowKind, el: HTMLButtonElement | null) => {
    if (el) chips.current.set(kind, el);
    else chips.current.delete(kind);
  };
  const toggle = (kind: AllowKind) => {
    follow.current = document.activeElement === chips.current.get(kind) ? kind : null;
    onToggle(kind);
  };
  // A disabled chip cannot take focus: it follows once the change is saved and the chips are enabled again.
  useLayoutEffect(() => {
    const kind = follow.current;
    const el = kind ? chips.current.get(kind) : undefined;
    if (!el || disabled) return;
    if (document.activeElement !== el) el.focus();
    follow.current = null;
  }, [kinds, disabled]);
  const rightAway = SHOWN_KINDS.filter((k) => kinds.includes(k));
  const asksFirst = SHOWN_KINDS.filter((k) => !kinds.includes(k));
  const side = (list: readonly AllowKind[], on: boolean) =>
    list.length ? list.map((k) => <Chip key={k} kind={k} on={on} disabled={disabled} onToggle={toggle} chipRef={chipRef} />) : <span className="muted">{t('없음', 'Nothing')}</span>;
  return (
    <div className="lvl-sum" data-testid="autonomy-summary">
      <span className="lvl-sum-key" id={`${id}-right`}>
        {RIGHT_AWAY()}
      </span>
      <span className="lvl-sum-chips" data-testid="autonomy-unasked" role="group" aria-labelledby={`${id}-right`}>
        {side(rightAway, true)}
      </span>
      <span className="lvl-sum-key" id={`${id}-ask`}>
        {ASKS_FIRST()}
      </span>
      <span className="lvl-sum-chips" data-testid="autonomy-asked" role="group" aria-labelledby={`${id}-ask`}>
        {side(asksFirst, false)}
      </span>
    </div>
  );
}
