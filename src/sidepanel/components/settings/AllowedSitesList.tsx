import { withoutSite } from '../../../lib/agent/allow';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';

interface AllowedSitesListProps {
  settings: Settings;
  save: (s: Settings) => void;
}

/** The sites where the user chose "always allow" for risky clicks, each removable. */
export function AllowedSitesList({ settings, save }: AllowedSitesListProps) {
  const sites = settings.allowedRiskySites ?? [];
  if (settings.confirmRisky === false || !sites.length) return null;
  const remove = (host: string) => {
    const next = withoutSite(sites, host);
    save({ ...settings, allowedRiskySites: next.length ? next : undefined });
  };
  return (
    <div className="allowed-sites" data-testid="allowed-sites">
      <small className="muted">{t('항상 허용한 사이트', 'Sites always allowed')}</small>
      {sites.map((host) => (
        <div key={host} className="card-head allowed-site" data-testid="allowed-site">
          <span className="allowed-site-host">{host}</span>
          <span className="spacer" />
          <button className="ghost small-btn" data-testid="allowed-site-remove" onClick={() => remove(host)}>
            {t('삭제', 'Remove')}
          </button>
        </div>
      ))}
    </div>
  );
}
