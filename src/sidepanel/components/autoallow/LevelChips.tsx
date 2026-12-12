import { SHOWN_KINDS, kindName, type AllowKind } from '../../../lib/autoallow/rules';
import { t } from '../../../lib/i18n';

const RIGHT_AWAY = () => t('바로 실행', 'Runs right away');
const ASKS_FIRST = () => t('확인 후 실행', 'Asks first');

interface ChipProps {
  kind: AllowKind;
  on: boolean;
  disabled?: boolean;
  onToggle: (kind: AllowKind) => void;
}

/** One kind of action: a toggle button whose pressed state means "runs right away". */
function Chip({ kind, on, disabled, onToggle }: ChipProps) {
  const name = kindName(kind);
  const label = on
    ? t(`${name}: ${RIGHT_AWAY()}. 누르면 ${ASKS_FIRST()}으로 옮깁니다`, `${name}: ${RIGHT_AWAY()}. Press to move it to ${ASKS_FIRST()}`)
    : t(`${name}: ${ASKS_FIRST()}. 누르면 ${RIGHT_AWAY()}으로 옮깁니다`, `${name}: ${ASKS_FIRST()}. Press to move it to ${RIGHT_AWAY()}`);
  return (
    <button type="button" className={`pill lvl-chip ${on ? 'warn' : 'ok'}`} data-testid={`autonomy-chip-${kind}`} aria-pressed={on} aria-label={label} title={label} disabled={disabled} onClick={() => onToggle(kind)}>
      {name}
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
  const rightAway = SHOWN_KINDS.filter((k) => kinds.includes(k));
  const asksFirst = SHOWN_KINDS.filter((k) => !kinds.includes(k));
  return (
    <div className="lvl-sum" data-testid="autonomy-summary">
      <span className="lvl-sum-key" id="lvl-right-away">
        {RIGHT_AWAY()}
      </span>
      <span className="lvl-sum-chips" data-testid="autonomy-unasked" role="group" aria-labelledby="lvl-right-away">
        {rightAway.length ? rightAway.map((k) => <Chip key={k} kind={k} on disabled={disabled} onToggle={onToggle} />) : <span className="muted">{t('없음', 'Nothing')}</span>}
      </span>
      <span className="lvl-sum-key" id="lvl-asks-first">
        {ASKS_FIRST()}
      </span>
      <span className="lvl-sum-chips" data-testid="autonomy-asked" role="group" aria-labelledby="lvl-asks-first">
        {asksFirst.length ? asksFirst.map((k) => <Chip key={k} kind={k} on={false} disabled={disabled} onToggle={onToggle} />) : <span className="muted">{t('없음', 'Nothing')}</span>}
      </span>
    </div>
  );
}
