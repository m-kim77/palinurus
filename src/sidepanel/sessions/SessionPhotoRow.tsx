import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { SessionPhoto } from './photos';
import './sessions.css';

/** What a preview needs of a photo: a CLI session's saved photo and a chat's attachment both fit. */
export type PreviewPhoto = Pick<SessionPhoto, 'id' | 'name' | 'url'>;

export interface SessionPhotoRowProps {
  photos: readonly PreviewPhoto[];
  onRemove: (id: string) => void;
}

/** A photo shown large over the panel; a click or Escape closes it. */
export function PhotoLightbox({ photo, onClose }: { photo: Pick<PreviewPhoto, 'name' | 'url'>; onClose: () => void }) {
  return (
    <div className="ss-lightbox" role="dialog" aria-label={photo.name} data-testid="session-photo-big" tabIndex={-1} ref={(el) => el?.focus()} onClick={onClose} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <img src={photo.url} alt={photo.name} />
    </div>
  );
}

/** The photos waiting in a CLI session: a row of 64px previews, shown only when there is at least one. */
export function SessionPhotoRow({ photos, onRemove }: SessionPhotoRowProps) {
  const [big, setBig] = useState<PreviewPhoto | null>(null);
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
      {big && <PhotoLightbox photo={big} onClose={() => setBig(null)} />}
    </div>
  );
}
