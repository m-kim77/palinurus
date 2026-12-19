import { t } from '../../../lib/i18n';
import kakaoPayQr from '../../../../docs/images/kakaopay-qr.png';

/** Where the project takes donations; the same places README lists under "Sponsor". */
export const GITHUB_SPONSORS_URL = 'https://github.com/sponsors/m-kim77';
export const KOFI_URL = 'https://ko-fi.com/palinurusdev';
export const KAKAOPAY_URL = 'https://qr.kakaopay.com/Ej7nODCVe';

/** The bottom of the settings home: links to support the project, and the KakaoPay QR for a phone to scan. */
export function SupportSection() {
  return (
    <section className="support" data-testid="settings-support">
      <div className="support-text">
        <b>{t('Palinurus 후원하기', 'Support Palinurus')}</b>
        <p className="hint small">{t('무료 오픈소스입니다. 도움이 되었다면 개발을 후원해 주세요.', 'Palinurus is free and open source. If it helps you, you can support its development.')}</p>
        <div className="support-links">
          <a href={GITHUB_SPONSORS_URL} target="_blank" rel="noreferrer" data-testid="support-github">GitHub Sponsors</a>
          <a href={KOFI_URL} target="_blank" rel="noreferrer" data-testid="support-kofi">Ko-fi</a>
          <a href={KAKAOPAY_URL} target="_blank" rel="noreferrer" data-testid="support-kakaopay">
            {t('카카오페이', 'KakaoPay')}
          </a>
        </div>
        <p className="hint small">{t('카카오페이 링크는 휴대폰에서만 열립니다. PC에서는 QR을 휴대폰으로 스캔하세요.', 'The KakaoPay link opens on a phone only; on a computer, scan the QR with your phone.')}</p>
      </div>
      <img className="support-qr" src={kakaoPayQr} alt={t('카카오페이 송금 QR 코드', 'KakaoPay transfer QR code')} width={88} height={88} />
    </section>
  );
}
