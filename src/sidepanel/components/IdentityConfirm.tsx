import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { IdentityPending } from '../identity-ask';
import { blockEnter, useClickGuard } from './ConfirmButtons';

interface IdentityConfirmProps {
  pending: IdentityPending;
  testPrefix: string;
}

/**
 * Asks before an identity profile is written into a verification form. Values show only as hints.
 * "Always allow" also agrees to the required consents and sends the request, so it says exactly that.
 */
export function IdentityConfirm({ pending, testPrefix }: IdentityConfirmProps) {
  const { request, client, answer } = pending;
  const [profileId, setProfileId] = useState(request.suggestedId);
  const chosen = request.profiles.find((p) => p.id === profileId) ?? request.profiles[0];
  const replaced = request.grantedId && request.grantedId !== chosen.id ? request.profiles.find((p) => p.id === request.grantedId) : undefined;
  const who = client ?? 'AI';
  const armed = useClickGuard();
  return (
    <div className="confirm-bar identity-confirm" data-testid={`${testPrefix}-bar`} role="alertdialog">
      <div className="identity-confirm-body">
        <div>
          {t(`${who}가 ${request.formTitle} 창에 본인정보를 입력하려고 합니다`, `${who} wants to fill your identity details into the ${request.formTitle} form`)}
        </div>
        <div className="muted small" data-testid={`${testPrefix}-origin`}>
          {request.origin}
        </div>
        {request.embeddedIn && (
          <div className="small" data-testid={`${testPrefix}-embedded`}>
            {t(`이 창은 ${request.embeddedIn} 페이지 안에 들어 있습니다. 믿는 사이트인지 확인하세요.`, `This form is embedded in a page of ${request.embeddedIn}. Check that you trust it.`)}
          </div>
        )}
        {request.profiles.length > 1 ? (
          <select data-testid={`${testPrefix}-profile`} value={chosen.id} onChange={(e) => setProfileId(e.target.value)}>
            {request.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        ) : (
          <b>{chosen.label}</b>
        )}
        <div className="small" data-testid={`${testPrefix}-preview`}>
          {chosen.name} · {chosen.birth} · {chosen.phone}
        </div>
        <div className="muted small" data-testid={`${testPrefix}-always-note`}>
          {request.canAutoConsent
            ? t(
                `"항상 허용"을 누르면 지금부터 이 사이트에서는 묻지 않고 입력하고, 필수 약관(${request.consents.join(', ') || '없음'})에 동의하고${request.hasSubmit ? ', 인증 요청까지 보냅니다' : ''}.`,
                `"Always allow" fills without asking on this site from now on, agrees to the required consents (${request.consents.join(', ') || 'none'})${request.hasSubmit ? ' and sends the verification request' : ''}.`,
              )
            : `${
                request.embeddedIn
                  ? t('다른 페이지 안에 들어 있는 창은 항상 허용으로 둘 수 없습니다.', 'A form embedded in another page cannot be always allowed.')
                  : t('이 화면에는 확인되지 않은 약관 항목이 있어 항상 허용으로 둘 수 없습니다.', 'This form shows a consent item that is not recognised, so it cannot be always allowed.')
              } ${t('칸만 채우며, 약관 동의와 인증 요청은 직접 하셔야 합니다.', 'Only the fields are filled; you tick the consents and send the request yourself.')}`}
          {replaced && ` ${t(`현재 사전 승인된 "${replaced.label}" 프로필은 해제됩니다.`, `The profile "${replaced.label}" pre-approved here now will no longer be.`)}`}
        </div>
      </div>
      <div className="confirm-actions">
        <div className="confirm-main">
          <button className="ghost" data-testid={`${testPrefix}-deny`} disabled={!armed} onClick={() => answer({ choice: 'deny' })}>
            {t('거절', 'Deny')}
          </button>
          <button className="ghost allow" data-testid={`${testPrefix}-allow`} disabled={!armed} onKeyDown={blockEnter} onClick={() => answer({ choice: 'once', profileId: chosen.id })}>
            {t('이번만 허용', 'Allow once')}
          </button>
        </div>
        {request.canAutoConsent && (
          <div className="confirm-more">
            <button
              className="link"
              data-testid={`${testPrefix}-allow-always`}
              disabled={!armed}
              onKeyDown={blockEnter}
              title={t('설정 → 안전과 통제 → 보관함에서 해제할 수 있습니다', 'You can undo it in Settings → Safety → Vault')}
              onClick={() => answer({ choice: 'always', profileId: chosen.id })}
            >
              {t('이 사이트에서 항상 허용', 'Always allow on this site')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
