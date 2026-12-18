import { restorePersonalMasks } from '../lib/agent/personal-masks';
import { PERSONAL_MASK_TAB } from '../lib/native/session-values';
import { missingPersonalIds, personalMasksByTab } from '../lib/vault/personal';
import { VAULT_SESSION_KEY } from '../lib/vault/store';
import { loadUserMaskRules } from '../lib/mask/user-rules';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const restore = () => restorePersonalMasks().catch(() => { missingPersonalIds.add('unknown'); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (changes[VAULT_SESSION_KEY]?.newValue || Object.keys(changes).some(key => key.startsWith(PERSONAL_MASK_TAB))) void restore();
});
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.status !== 'complete') return;
  if (personalMasksByTab.has(id) || missingPersonalIds.size) void restore();
  else {
    // Back/forward cache can bring a previously filled document back.
    const key = PERSONAL_MASK_TAB + id;
    void chrome.storage.session.get(key).then(data => { if (data[key]) void restore(); });
  }
});
void loadUserMaskRules();
void restore().then(() => createRoot(document.getElementById('root')!).render(<App />));
