import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { SessionPhoto } from './photos';
import './sessions.css';

export interface SessionPhotoRowProps {
  photos: readonly SessionPhoto[];
  onRemove: (id: string) => void;
}

/** The photos waiting in a CLI session: a row of 64px previews, shown only when there is at least one. */
export function SessionPhotoRow({ photos, onRemove }: SessionPhotoRowProps) {
  const [big, setBig] = useState<SessionPhoto | null>(null);
  if (photos.length === 0) return null;
  return (
    <div className="ss-photos" data-testid="session-photos">
      {photos.map((p) => (
        <div className="ss-photo" key={p.id}>
          <button type="button" className="ss-photo-open" aria-label={t(`${p.name} 크게 보기`, `View ${p.name} larger`)} onClick={() => setBig(p)}>
            <img src={p.url} alt={p.name} width={64} height={64} />
          </button>
          <button type="button" className="ss-photo-x" aria-label={t(`${p.name} 빼기`, `Remove ${p.name}`)} data-testid={`session-photo-remove-${p.id}`} onClick={() => onRemove(p.id)}>
            ✕
          </button>
        </div>
      ))}
      {big && (
        <div className="ss-lightbox" role="dialog" aria-label={big.name} data-testid="session-photo-big" onClick={() => setBig(null)} onKeyDown={(e) => e.key === 'Escape' && setBig(null)}>
          <img src={big.url} alt={big.name} />
        </div>
      )}
    </div>
  );
}
