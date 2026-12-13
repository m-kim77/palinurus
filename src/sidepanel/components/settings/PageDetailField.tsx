import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';
import { InfoField } from './fields';
import { DEFAULT_PAGE_DETAIL, parsePageDetail, type PageDetail } from '../../../lib/read/detail';

interface Props {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
}

/** The name and one-line explanation of each level, in the order of the select. */
function levels(): { value: PageDetail; label: string; desc: string }[] {
  return [
    {
      value: 'compact',
      label: t('간단히', 'Compact'),
      desc: t('요소 80개, 글자 1,000자까지. 작은 로컬 모델에 알맞습니다.', 'Up to 80 elements and 1,000 characters of text. Suits small local models.'),
    },
    {
      value: 'standard',
      label: t('보통', 'Standard'),
      desc: t('요소 150개, 글자 2,500자까지. 지금까지의 기본값입니다.', 'Up to 150 elements and 2,500 characters of text. The usual default.'),
    },
    {
      value: 'full',
      label: t('자세히', 'Full'),
      desc: t(
        '요소 400개, 글자 8,000자까지, 그리고 제목 구조·표·폼의 숨은 입력·요소의 id/name/data-* 속성. 큰 모델과 보안 점검에 알맞습니다.',
        'Up to 400 elements and 8,000 characters, plus the heading outline, tables, hidden form inputs and id/name/data-* attributes. Suits large models and security testing.',
      ),
    },
  ];
}

/** How much a page snapshot shows the AI and MCP clients. */
export function PageDetailField({ settings, save }: Props) {
  const current = settings.pageDetail ?? DEFAULT_PAGE_DETAIL;
  const all = levels();
  const about = t(
    'MCP 클라이언트에도 적용됩니다. 숨은 입력과 토큰처럼 보이는 값은 개발자 설정의 "AI에게 요청을 원본 그대로 보여 줄 사이트"에 넣은 사이트에서만 보입니다.',
    'Applies to MCP clients too. Hidden inputs and token-like values are shown only on the sites listed in Developer → "Sites whose requests the AI sees unmasked".',
  );
  return (
    <>
      <InfoField label={t('페이지를 얼마나 자세히 읽을지', 'Page detail')} info={about}>
        {(id) => (
          <select
            id={id}
            data-testid="page-detail"
            value={current}
            onChange={(e) => {
              const level = parsePageDetail(e.target.value);
              if (level) save({ ...settings, pageDetail: level });
            }}
          >
            {all.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        )}
      </InfoField>
      <ul className="hint small" data-testid="page-detail-help">
        {all.map((l) => (
          <li key={l.value} className={l.value === current ? 'selected' : undefined}>
            <b>{l.label}</b>: {l.desc}
          </li>
        ))}
      </ul>
    </>
  );
}
