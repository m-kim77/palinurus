import { t } from '../../../lib/i18n';
import { READER_SAME, type Settings } from '../../../lib/settings';
import { InfoField } from './fields';

interface Props {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
}

/** Which connection ask_page's reader model uses: the chat's, or another saved one. */
export function ReaderModelField({ settings, save }: Props) {
  if (!settings.providers.length) return null;
  const chosen = settings.readerModel ?? READER_SAME;
  // A chosen connection that was removed still shows, so the user sees why ask_page fails.
  const missing = chosen !== READER_SAME && !settings.providers.some((p) => p.id === chosen);
  const about = t(
    'ask_page는 페이지 글을 이 모델에게 따로 보내 질문의 답만 받아 옵니다. 이 모델에는 도구가 없고, 답의 인용문은 페이지 글과 대조해 지어낸 것은 버립니다. 긴 페이지를 큰 모델 대신 작은 로컬 모델로 읽게 할 때 쓰세요. MCP 클라이언트에도 적용됩니다.',
    'ask_page sends the page text to this model separately and brings back only the answer. The reader has no tools, and quotes in its answer are checked against the page text; made-up ones are dropped. Use it to have a small local model read long pages instead of a large one. Applies to MCP clients too.',
  );
  return (
    <>
      <InfoField label={t('페이지 읽기 모델 (ask_page)', 'Reader model (ask_page)')} info={about}>
        {(id) => (
          <select id={id} data-testid="reader-model" value={chosen} onChange={(e) => save({ ...settings, readerModel: e.target.value })}>
            <option value={READER_SAME}>{t('채팅과 같은 모델', 'Same as the chat')}</option>
            {settings.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.model ? ` · ${p.model}` : ''}
              </option>
            ))}
            {missing && <option value={chosen}>{t('(삭제된 연결)', '(removed connection)')}</option>}
          </select>
        )}
      </InfoField>
    </>
  );
}
