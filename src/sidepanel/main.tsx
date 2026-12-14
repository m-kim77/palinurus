import { restorePersonalMasks } from '../lib/agent/personal-tools';
import { PERSONAL_MASK_IDS } from '../lib/native/session-values';
import { clearPersonalMasks } from '../lib/vault/personal';
import { VAULT_SESSION_KEY } from '../lib/vault/store';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const restore = () => restorePersonalMasks().catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (PERSONAL_MASK_IDS in changes && !changes[PERSONAL_MASK_IDS].newValue) {
    clearPersonalMasks();
  } else if (changes[VAULT_SESSION_KEY]?.newValue || changes[PERSONAL_MASK_IDS]?.newValue) void restore();
});
void restore().then(() => createRoot(document.getElementById('root')!).render(<App />));
