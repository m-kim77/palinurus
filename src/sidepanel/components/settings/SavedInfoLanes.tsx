import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import type { Lane, LaneId } from '../../../lib/lane';
import type { PanelLanes } from '../../lanes';

/** The lanes a user locks on their own: delegated runs follow their parent, an automation has no vault. */
const LOCKABLE_KINDS: ReadonlySet<Lane['owner']['kind']> = new Set(['chat', 'mcp']);

/**
 * Settings → 비밀번호와 개인정보: the saved-info lock of every open workspace (workspaces §3.3), the same lock as the
 * button in a session's work-target row. It only narrows what the vault allows; it never opens the vault.
 */
export function SavedInfoLanes({ lanes }: { lanes: PanelLanes }) {
  const { store, changed } = lanes;
  const [, bump] = useState(0);
  useEffect(() => store.onSavedInfoChange(() => bump((n) => n + 1)), [store]);

  const live = store.list({ live: true }).filter((l) => LOCKABLE_KINDS.has(l.owner.kind));
  const toggle = (id: LaneId) => {
    if (store.setSavedInfoLocked(id, !store.savedInfoLocked(id))) changed();
  };

  return (
    <div data-testid="saved-info-lanes">
      <h4>{t('작업 공간별 저장 정보', 'Saved info per workspace')}</h4>
      <p className="hint small">
        {t(
          '잠근 작업 공간은 저장한 로그인·본인정보·개인 정보를 쓰지 못하고, 그 도구도 AI에게 보이지 않습니다. 잠근 공간이 맡기는 위임도 잠긴 채 시작합니다. 새 공간은 보관함이 열려 있으면 쓸 수 있습니다. 여기서 허용해도 보관함이 닫혀 있으면 쓸 수 없습니다.',
          'A locked workspace cannot use saved logins, identity or personal info, and the AI is not offered those tools. Runs it delegates start locked too. A new workspace can use them while the vault is open. Allowing one here does not open a closed vault.',
        )}
      </p>
      {live.length === 0 ? (
        <p className="hint small" data-testid="saved-info-lanes-empty">{t('열린 작업 공간이 없습니다.', 'No workspace is open.')}</p>
      ) : (
        live.map((lane) => {
          const locked = store.savedInfoLocked(lane.id);
          return (
            <div key={lane.id} className="row" data-testid="saved-info-lane" data-lane={lane.id}>
              <span className="grow">{lane.name}</span>
              <button
                type="button"
                data-testid="saved-info-lane-toggle"
                data-locked={locked}
                aria-pressed={locked}
                onClick={() => toggle(lane.id)}
              >
                {locked ? t('잠김 · 허용하기', 'Locked · Allow') : t('허용 · 잠그기', 'Allowed · Lock')}
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}
