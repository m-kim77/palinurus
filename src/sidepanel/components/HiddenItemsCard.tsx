import { useEffect, useRef, useState } from 'react';
import { t } from '../../lib/i18n';
import type { HiddenItem } from '../../lib/browser/injected-snapshot';
import type { SummaryPicture } from '../../lib/browser/hidden-summary';
import { kindName, reasonName } from '../../lib/browser/hidden-words';
import type { HiddenItemsPending } from '../hidden-items-ask';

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

type Together = { state: 'idle' } | { state: 'busy' } | { state: 'error' } | { state: 'ready'; picture: SummaryPicture; zoomed: boolean };

/** "View together": the one picture of all the fields, built on demand and kept only while this card is shown. */
function useTogether(pending: HiddenItemsPending) {
  const [together, setTogether] = useState<Together>({ state: 'idle' });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const build = () => {
    setTogether({ state: 'busy' });
    pending
      .view()
      .then((picture) => alive.current && setTogether({ state: 'ready', picture, zoomed: false }))
      .catch(() => alive.current && setTogether({ state: 'error' }));
  };
  const zoom = (zoomed: boolean) => setTogether((cur) => (cur.state === 'ready' ? { ...cur, zoomed } : cur));
  return { together, build, zoom };
}

function TogetherPicture({ together, zoom, pending, testPrefix }: { together: Together; zoom: (z: boolean) => void; pending: HiddenItemsPending; testPrefix: string }) {
  if (together.state === 'busy') return <small data-testid={`${testPrefix}-busy`}>{t('그림을 만드는 중…', 'Building the picture…')}</small>;
  if (together.state === 'error') return <small data-testid={`${testPrefix}-error`}>{t('그림을 만들지 못했습니다. 다시 눌러 보세요.', 'The picture could not be made. Try again.')}</small>;
  if (together.state !== 'ready') return null;
  const alt = t('사람 눈에 보이지 않는 입력 항목을 한 장에 모은 그림', 'One picture of the form fields a person cannot see');
  return (
    <div className="hidden-together">
      <img className="hidden-together-thumb" data-testid={`${testPrefix}-picture`} src={together.picture.dataUrl} alt={alt} title={t('눌러서 크게 보기', 'Click to see it full size')} onClick={() => zoom(true)} />
      <div className="row">
        <button data-testid={`${testPrefix}-save`} onClick={() => pending.save(together.picture)}>
          {t('저장', 'Save')}
        </button>
      </div>
      {together.zoomed && (
        <div className="hidden-together-full" data-testid={`${testPrefix}-full`} role="dialog" aria-label={alt}>
          <button className="ghost" data-testid={`${testPrefix}-full-close`} onClick={() => zoom(false)}>
            {t('닫기', 'Close')}
          </button>
          <img src={together.picture.dataUrl} alt={alt} style={{ width: together.picture.width }} />
        </div>
      )}
    </div>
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
  const { together, build, zoom } = useTogether(pending);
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
      <TogetherPicture together={together} zoom={zoom} pending={pending} testPrefix={testPrefix} />
      <div className="confirm-main">
        <button data-testid={`${testPrefix}-together`} disabled={together.state === 'busy'} onClick={build}>
          {t('모아 보기', 'View together')}
        </button>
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
