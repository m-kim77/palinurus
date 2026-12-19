import { useEffect, useState } from 'react';
import type { ProviderConfig } from '../../lib/providers';
import type { FolderSource } from '../../lib/files/store';
import { t, type LangSetting } from '../../lib/i18n';
import { levelText } from '../../lib/autoallow/rules';
import { activeProvider, effectiveQuickPrompts, sitePolicy, webEnabled, type Settings } from '../../lib/settings';
import type { BridgeState } from '../bridge';
import type { ViewTarget } from '../hooks';
import type { TerminalController } from '../terminal';
import { Translate } from './Translate';
import { AutonomySection, useAutoAllow } from './autoallow/AutoAllow';
import { BackupButtons } from './settings/BackupButtons';
import { BridgeSection } from './settings/BridgeSection';
import { ChatSection } from './settings/ChatSection';
import { DeveloperSection } from './settings/DeveloperSection';
import { ModelSection } from './settings/ModelSection';
import { ProjectsAndFolders } from './settings/ProjectsAndFolders';
import { ProviderForm } from './settings/ProviderForm';
import { SiteLimitSection } from './settings/SiteLimitSection';
import { UsageSection } from './settings/UsageSection';
import { StorageSection } from './settings/StorageSection';
import { TerminalSection } from './settings/TerminalSection';
import { VaultSection } from './settings/VaultSection';
import { SavedInfoLanes } from './settings/SavedInfoLanes';
import type { PanelLanes } from '../lanes';
import { WebSearchSection } from './settings/WebSearchSection';
import { Info } from './settings/Info';
import { SupportSection } from './settings/SupportSection';

/** The five groups the settings are sorted into; 'home' lists them. */
export type SettingsGroup = 'model' | 'safety' | 'chat' | 'tools' | 'data';
type Screen = 'home' | SettingsGroup;

/** The group each section (the id other screens link to, `set-<id>` in the page) lives in. */
const SECTION_GROUP: Record<string, SettingsGroup> = {
  models: 'model',
  agent: 'chat',
  'start-with': 'chat',
  quick: 'chat',
  vault: 'safety',
  sites: 'safety',
  autoallow: 'safety',
  confirm: 'safety',
  translate: 'tools',
  web: 'tools',
  files: 'tools',
  terminal: 'tools',
  mcp: 'tools',
  dev: 'tools',
  usage: 'data',
  storage: 'data',
  general: 'data',
  backup: 'data',
};

/** Sections that sit inside the folded "developer" block of their screen. */
const FOLDED_SECTIONS = new Set(['mcp', 'dev']);

interface SettingsViewProps {
  onOpenAutomation: () => void;
  settings: Settings;
  save: (s: Settings) => Promise<void>;
  bridge?: BridgeState;
  terminal?: TerminalController;
  target?: ViewTarget;
  folders?: FolderSource[];
  /** The panel's lanes: Settings → 비밀번호와 개인정보 lists them for the saved-info lock. */
  lanes?: PanelLanes;
  reloadFolders?: () => Promise<void>;
  /** A section another screen asked for (e.g. 'mcp', 'translate'). */
  initialSection?: string | null;
  onSectionScrolled?: () => void;
}

interface GroupRowProps<G extends SettingsGroup | 'auto'> {
  group: G;
  title: string;
  desc: string;
  badge?: { kind: 'ok' | 'warn' | 'plain'; text: string };
  onOpen: (g: G) => void;
}

function GroupRow<G extends SettingsGroup | 'auto'>({ group, title, desc, badge, onOpen }: GroupRowProps<G>) {
  return (
    <button className="set-row" data-testid={`settings-group-${group}`} onClick={() => onOpen(group)}>
      <span className="set-main">
        <span className="set-title">
          {title}
          {badge && <span className={`pill ${badge.kind}`}>{badge.text}</span>}
        </span>
        <span className="set-desc">{desc}</span>
      </span>
      <span className="chev" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

function groupTitle(g: SettingsGroup): string {
  switch (g) {
    case 'model':
      return t('모델 연결', 'Model connections');
    case 'safety':
      return t('안전과 통제', 'Safety and control');
    case 'chat':
      return t('채팅과 작업', 'Chat and tasks');
    case 'tools':
      return t('기능과 연동', 'Features and integrations');
    case 'data':
      return t('일반과 데이터', 'General and data');
  }
}

export function SettingsView({ onOpenAutomation, settings, save, bridge, terminal, target, folders = [], lanes, reloadFolders, initialSection, onSectionScrolled }: SettingsViewProps) {
  const [screen, setScreen] = useState<Screen>('home');
  const [editing, setEditing] = useState<ProviderConfig | null>(null);
  const [autoDetect, setAutoDetect] = useState(false);
  /** The developer block opens by itself when a link points into it. */
  const [devOpen, setDevOpen] = useState(false);
  const { level: autonomy } = useAutoAllow();

  useEffect(() => {
    if (!initialSection) return;
    const group = SECTION_GROUP[initialSection];
    if (!group) return onSectionScrolled?.();
    if (editing) return setEditing(null);
    if (screen !== group) return setScreen(group);
    if (FOLDED_SECTIONS.has(initialSection) && !devOpen) return setDevOpen(true);
    document.getElementById(`set-${initialSection}`)?.scrollIntoView({ block: 'start' });
    onSectionScrolled?.();
  }, [initialSection, editing, screen, devOpen, onSectionScrolled]);

  const upsert = async (p: ProviderConfig) => {
    const exists = settings.providers.some((x) => x.id === p.id);
    const providers = exists ? settings.providers.map((x) => (x.id === p.id ? p : x)) : [...settings.providers, p];
    await save({ ...settings, providers, activeProviderId: exists ? settings.activeProviderId ?? p.id : p.id });
    setEditing(null);
  };

  const remove = async (id: string) => {
    const providers = settings.providers.filter((x) => x.id !== id);
    // Another connection stays selected; only removing the selected one moves the choice.
    await save({ ...settings, providers, activeProviderId: settings.activeProviderId === id ? providers[0]?.id : settings.activeProviderId });
    setEditing(null);
  };

  if (editing) {
    const saved = settings.providers.some((x) => x.id === editing.id);
    return <ProviderForm initial={editing} onSave={upsert} onCancel={() => setEditing(null)} onDelete={saved ? () => remove(editing.id) : undefined} />;
  }

  const open = (g: SettingsGroup) => {
    setAutoDetect(false);
    // With the MCP connection on, its status and log are what the user comes to see.
    setDevOpen(g === 'tools' && !!settings.bridge?.enabled);
    setScreen(g);
  };

  if (screen === 'home') {
    const provider = activeProvider(settings);
    const asks = settings.confirmRisky !== false;
    const levelName = levelText(autonomy).name;
    const quick = effectiveQuickPrompts(settings).length;
    const safetyDesc = [
      asks ? levelName : t('동작 전 확인 꺼짐', 'does not ask'),
      sitePolicy(settings) ? t('사이트 제한', 'site limit on') : t('모든 사이트', 'all sites'),
      t('보관함', 'vault'),
    ].join(' · ');
    const chatDesc = [
      settings.autoAttachPage ? t('페이지 첨부', 'page attached') : '',
      settings.splitTasks !== false ? t('단계별 실행', 'step by step') : '',
      t(`빠른 작업 ${quick}개`, `${quick} quick action${quick === 1 ? '' : 's'}`),
    ]
      .filter(Boolean)
      .join(' · ');
    const toolsDesc = [
      settings.terminal?.enabled ? t('터미널 켜짐', 'Terminal on') : t('터미널', 'Terminal'),
      t('번역', 'translate'),
      webEnabled(settings) ? t('웹 검색 켜짐', 'web search on') : t('웹 검색', 'web search'),
      t('프로젝트와 폴더', 'projects and folders'),
      settings.bridge?.enabled ? t('MCP 켜짐', 'MCP on') : 'MCP',
    ].join(' · ');
    const lang = settings.language === 'ko' ? '한국어' : settings.language === 'en' ? 'English' : t('언어 자동', 'language: auto');
    return (
      <div className="settings home" data-testid="settings-home">
        {provider ? (
          <div className="set-card">
            <GroupRow group="model" title={groupTitle('model')} desc={`${provider.name} · ${provider.model || t('모델 미선택', 'no model picked')}`} onOpen={open} />
          </div>
        ) : (
          <div className="start" data-testid="settings-start">
            <span className="start-step">{t('1단계 · 시작하기', 'Step 1 · Get started')}</span>
            <b>{t('사용할 AI 모델을 연결하세요', 'Connect the AI model to use')}</b>
            <span className="set-desc">{t('내 컴퓨터의 무료 모델이나 서비스의 API 키를 쓸 수 있습니다. 키는 이 브라우저에만 저장됩니다.', 'Use a free model on this computer or a service API key. Keys are stored only in this browser.')}</span>
            <button
              data-testid="settings-start-detect"
              onClick={() => {
                setAutoDetect(true);
                setScreen('model');
              }}
            >
              {t('내 컴퓨터에서 모델 찾기', 'Find models on this computer')}
            </button>
            <button className="ghost" data-testid="settings-group-model" onClick={() => open('model')}>
              {t('API 키로 연결하기', 'Connect with an API key')}
            </button>
          </div>
        )}
        {!provider && <div className="set-label">{t('모델 연결 뒤에 필요할 때', 'For later, once a model is connected')}</div>}
        <div className="set-card">
          <GroupRow group="safety" title={groupTitle('safety')} desc={safetyDesc} badge={!asks ? { kind: 'warn', text: t('확인 꺼짐', 'Not asking') } : autonomy === 'low' ? { kind: 'ok', text: t('보호 켜짐', 'Protected') } : autonomy === 'full' ? { kind: 'warn', text: t('묻지 않기', "Don't ask") } : autonomy === 'high' ? { kind: 'warn', text: t('결제·계정만 확인', 'Payments only') } : { kind: 'plain', text: t('일부만 확인', 'Partly') }} onOpen={open} />
          <GroupRow group="chat" title={groupTitle('chat')} desc={chatDesc} onOpen={open} />
          <GroupRow group="tools" title={groupTitle('tools')} desc={toolsDesc} onOpen={open} />
          <GroupRow group="data" title={groupTitle('data')} desc={[lang, t('사용량', 'usage'), t('백업', 'backup')].join(' · ')} onOpen={open} />
          <GroupRow group="auto" title={t('자동화', 'Automation')} desc={t('오토파일럿 · 사이트 테스트', 'Autopilot · Site tests')} onOpen={onOpenAutomation} />
        </div>
        <SupportSection />
      </div>
    );
  }

  return (
    <div className="settings sub" data-testid={`settings-screen-${screen}`}>
      <div className="sub-head">
        <button className="back" data-testid="settings-back" onClick={() => setScreen('home')}>
          ‹ {t('설정', 'Settings')}
        </button>
        <h3 className="sub-title">{groupTitle(screen)}</h3>
      </div>
      <div className="sub-body">
        {screen === 'model' && <ModelSection settings={settings} save={save} onEdit={setEditing} onAdd={upsert} autoDetect={autoDetect} />}

        {screen === 'safety' && (
          <>
            <AutonomySection settings={settings} save={save} />
            <SiteLimitSection settings={settings} save={save} />
            <VaultSection />
            {lanes && <SavedInfoLanes lanes={lanes} />}
          </>
        )}

        {screen === 'chat' && <ChatSection settings={settings} save={save} terminal={terminal} />}

        {screen === 'tools' && (
          <>
            <TerminalSection settings={settings} save={save} terminal={terminal} />
            <WebSearchSection settings={settings} save={save} />
            {reloadFolders && (
              <section id="set-files" data-testid="settings-files">
                <h3>{t('프로젝트와 폴더', 'Projects and folders')}</h3>
                <ProjectsAndFolders folders={folders} reload={reloadFolders} />
              </section>
            )}
            {target && (
              <section id="set-translate" data-testid="settings-translate">
                <h3>{t('번역', 'Translation')}</h3>
                <Translate settings={settings} save={save} target={target} />
              </section>
            )}
            <details className="fold" open={devOpen} onToggle={(e) => setDevOpen(e.currentTarget.open)} data-testid="settings-dev-fold">
              <summary>{t('개발자·외부 연동', 'Developers and integrations')}</summary>
              <div className="fold-body">
                <BridgeSection settings={settings} save={save} bridge={bridge} />
                <DeveloperSection settings={settings} save={save} />
              </div>
            </details>
          </>
        )}

        {screen === 'data' && (
          <>
            <section id="set-general">
              <h3>{t('언어', 'Language')}</h3>
              <select data-testid="language" value={settings.language ?? 'auto'} onChange={(e) => save({ ...settings, language: e.target.value as LangSetting })}>
                <option value="auto">{t('자동 (브라우저 언어)', 'Auto (browser language)')}</option>
                <option value="ko">한국어</option>
                <option value="en">English</option>
              </select>
            </section>
            <UsageSection />
            <StorageSection settings={settings} save={save} />
            <section id="set-backup">
              <h3>
                {t('백업', 'Backup')}
                <Info>
                  {t(
                    '모델 연결, 빠른 작업, 자동화 케이스를 JSON 파일로 저장하거나 다른 컴퓨터에서 불러옵니다. 기본적으로 API 키와 비밀값은 제외됩니다.',
                    'Save model connections, quick actions and automation cases to a JSON file, or load them on another computer. API keys and secrets are excluded by default.',
                  )}
                </Info>
              </h3>
              <BackupButtons settings={settings} save={save} />
            </section>
          </>
        )}
      </div>
    </div>
  );
}
