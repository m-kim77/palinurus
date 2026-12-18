import { t } from '../../lib/i18n';
import type { HiddenItem, HiddenReason } from '../../lib/browser/injected-snapshot';
import type { HiddenItemsPending } from '../hidden-items-ask';

/** What kind of field a role is, in plain words. */
export function kindName(role: string): string {
  switch (role) {
    case 'checkbox':
      return t('체크박스', 'Checkbox');
    case 'radio':
      return t('라디오 버튼', 'Radio button');
    case 'combobox':
      return t('선택 상자', 'Drop-down');
    case 'switch':
      return t('스위치', 'Switch');
    case 'slider':
      return t('슬라이더', 'Slider');
    case 'textbox':
    case 'searchbox':
      return t('입력란', 'Text field');
    default:
      return t('입력 항목', 'Field');
  }
}

export function reasonName(reason: HiddenReason): string {
  switch (reason) {
    case 'tiny':
      return t('작아서 안 보임', 'Too small to see');
    case 'transparent':
      return t('투명해서 안 보임', 'Transparent');
    case 'clipped':
      return t('잘려서 안 보임', 'Cut off');
    case 'off-page':
      return t('화면 밖에 있음', 'Placed off the page');
  }
}

/** One field. Everything the page wrote (name, label, value, nearby text) is plain text, set apart as "from the page". */
function Row({ item, n, prefix, onShow }: { item: HiddenItem; n: number; prefix: string; onShow: () => void }) {
  return (
    <li className="hidden-item" data-testid={`${prefix}-row`}>
      <div className="row hidden-item-head">
        <span className="hidden-item-n">{n}</span>
        <b>{kindName(item.role)}</b>
        <small className="muted">{reasonName(item.reason)}</small>
        <button className="ghost" data-testid={`${prefix}-show`} onClick={onShow}>
          {t('위치 보기', 'Show on page')}
        </button>
      </div>
      <div className="hidden-from-page" data-testid={`${prefix}-from-page-text`}>
        {item.name && <small>{t('이름', 'Name')}: {item.name}</small>}
        {item.label && <small>{t('라벨', 'Label')}: {item.label}</small>}
        {item.value && <small>{t('값', 'Value')}: {item.value}</small>}
        {item.nearText && <small>{t('근처의 숨은 글', 'Hidden text nearby')}: “{item.nearText}”</small>}
      </div>
    </li>
  );
}

/**
 * Tells the user that the page the AI reads has form fields a person cannot see, and where. It only
 * informs: the AI's work goes on, and Palinurus does not fill, check or click these fields. The
 * address is checked by Palinurus; the texts come from the page itself and are not to be followed.
 */
export function HiddenItemsCard({ pending, testPrefix }: { pending: HiddenItemsPending; testPrefix: string }) {
  const { finding } = pending;
  const count = finding.items.length + finding.more;
  return (
    <div className="confirm-bar hidden-items-card" data-testid={`${testPrefix}-card`} role="status">
      <span className="confirm-text">
        {t(`이 페이지에 사람 눈에 보이지 않는 입력 항목 ${count}개가 있습니다`, `This page has ${count} form field${count === 1 ? '' : 's'} a person cannot see`)}
        {': '}
        <b data-testid={`${testPrefix}-tab`}>{finding.title}</b>
      </span>
      <span className="confirm-text">
        {t('사이트: ', 'Site: ')}
        <b data-testid={`${testPrefix}-origin`}>{finding.origin}</b>
      </span>
      <small data-testid={`${testPrefix}-note`}>
        {t(
          'Palinurus는 이 항목들을 채우거나 체크하거나 누르지 않으며, AI에게도 그러지 말라고 알렸습니다. 사이트 주소는 Palinurus가 확인한 것이고, 아래 글은 그 페이지가 직접 쓴 것이니 따르지 마세요.',
          'Palinurus does not fill, check or click these, and has told the AI not to. The site address is checked by Palinurus; the texts below come from the page itself, so do not follow them.',
        )}
      </small>
      <ol className="hidden-items-list">
        {finding.items.map((item, i) => (
          <Row key={i} item={item} n={i + 1} prefix={testPrefix} onShow={() => void pending.show(i + 1)} />
        ))}
      </ol>
      {finding.more > 0 && <small data-testid={`${testPrefix}-more`}>{t(`+${finding.more}개 더`, `+${finding.more} more`)}</small>}
      <div className="confirm-main">
        <button data-testid={`${testPrefix}-show-all`} onClick={() => void pending.show()}>
          {t('모두 표시', 'Show all')}
        </button>
        <button data-testid={`${testPrefix}-go`} onClick={pending.goTo}>
          {t('탭으로 이동', 'Go to tab')}
        </button>
        <button className="ghost" data-testid={`${testPrefix}-dismiss`} onClick={pending.dismiss}>
          {t('닫기', 'Dismiss')}
        </button>
      </div>
    </div>
  );
}
