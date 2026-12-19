import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { ProjectsState } from '../../lib/projects/types';
import { NameForm } from '../components/settings/NameForm';

interface Props {
  projects: ProjectsState;
  value: string;
  locked?: boolean;
  onSelect: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
}

export function RightsProjectPicker({ projects, value, locked, onSelect, onCreate }: Props) {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <div className="ss-project-picker">
        <label>
          {t('프로젝트', 'Project')}
          <select value={value} disabled={locked} data-testid="rights-project" onChange={(e) => onSelect(e.target.value)}>
            <option value="">{t('프로젝트 없음', 'No project')}</option>
            {projects.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {!locked && (
          <button type="button" data-testid="rights-create" aria-expanded={creating} onClick={() => setCreating(!creating)}>
            {creating ? t('취소', 'Cancel') : t('＋ 새 프로젝트', '＋ New project')}
          </button>
        )}
      </div>
      {!locked && creating && (
        <NameForm submitLabel={t('만들기', 'Create')} placeholder={t('새 프로젝트 이름', 'New project name')}
          testId="rights-new-project" onSubmit={async (name) => {
            await onCreate(name);
            setCreating(false);
          }} />
      )}
    </>
  );
}
