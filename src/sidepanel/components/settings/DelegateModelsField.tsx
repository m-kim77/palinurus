import { t } from '../../../lib/i18n';
import { isLocalUrl } from '../../../lib/providers/util';
import type { ProviderConfig } from '../../../lib/providers/types';
import type { Settings } from '../../../lib/settings';
import { Check } from './fields';
import { Info } from './Info';

interface Props {
  settings: Settings;
  save: (s: Settings) => void;
}

const label = (p: ProviderConfig) => `${p.name}${p.model ? ` · ${p.model}` : ''}`;

/** Which saved connections MCP clients may hand a task to (delegate_task). None by default. */
export function DelegateModelsField({ settings, save }: Props) {
  const chosen = settings.delegateModels ?? [];
  const removed = chosen.filter((id) => !settings.providers.some((p) => p.id === id));
  if (!settings.providers.length && !removed.length) return null;
  const toggle = (id: string, on: boolean) => save({ ...settings, delegateModels: on ? [...chosen, id] : chosen.filter((x) => x !== id) });
  return (
    <div className="field" data-testid="delegate-models">
      <span>
        {t('작업을 맡길 수 있는 모델', 'Models that can take delegated work')}
        <Info>
          {t(
            'MCP 클라이언트가 작업 하나를 여기서 고른 연결에게 맡기고 결과와 과정 기록을 받습니다. 클라이언트에는 연결의 표시 이름만 보이고 키와 주소는 보이지 않습니다.',
            'An MCP client can hand one task to a connection chosen here and get back the result and a record of the steps. Clients see only the connection’s display name, never its key or address.',
          )}
        </Info>
      </span>
      {settings.providers.map((p) => (
        <Check
          key={p.id}
          testId={`delegate-model-${p.id}`}
          checked={chosen.includes(p.id)}
          onChange={(on) => toggle(p.id, on)}
          label={label(p)}
          desc={isLocalUrl(p.baseUrl) ? undefined : t('클라우드 API: 맡긴 작업만큼 요금이 듭니다.', 'Cloud API: delegated work is billed to this key.')}
        />
      ))}
      {removed.map((id) => (
        <Check key={id} testId={`delegate-model-${id}`} checked onChange={() => toggle(id, false)} label={t('(삭제된 연결)', '(removed connection)')} desc={t('끄고 다시 고르세요.', 'Turn it off and choose again.')} />
      ))}
    </div>
  );
}
