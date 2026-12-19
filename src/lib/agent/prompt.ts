import { masksMissingFor, MASKS_UNAVAILABLE } from '../vault/personal';
import { isControllableUrl, type BrowserController } from '../browser/actions';
import { typedSecretMask } from '../mask/context';
import { rememberSnapshot, type SnapshotMemo } from '../browser/delta';
import { DEFAULT_PAGE_DETAIL, type PageDetail } from '../read/detail';
import { TabScope } from '../browser/tabscope';
import { maskSecrets } from './steps';
import { pageShot } from './screenshot-tool';
import { collectMaskSecrets, lockedVaultHint, vaultHintsForUrl, type VaultEntry } from '../vault/store';

export interface Attachment {
  name: string;
  size: number;
  text?: string;
  image?: string;
}

export const hasKorean = (s: string) => /[가-힣]/.test(s);

/**
 * The user turn sent to the model: current page (and screenshot for vision
 * models) and attachments first, the request last — small models follow the
 * most recent text best.
 */
export async function buildUserTurn(opts: {
  browser: BrowserController;
  tabUrl?: string;
  attachPage: boolean;
  vision: boolean;
  attachments: Attachment[];
  text: string;
  /** Records the attached snapshot as the one later tool results diff against. */
  memo?: SnapshotMemo;
  /** The chat's tabs; listed when there are several, so the model knows which one the page is. */
  tabs?: TabScope;
  /** Unlocked vault entries (only metadata for the current site origin is disclosed to the model). */
  vault?: VaultEntry[];
  /** A vault exists but is locked: the model is told that fill_saved gets the user to open it. */
  vaultLocked?: boolean;
  /** Active secret values to mask out of snapshots and screenshots. */
  activeSecrets?: Set<string>;
  /** Values hidden for this turn only (see ToolContext.turnSecrets). */
  turnSecrets?: Set<string>;
  /** Vault values the run has seen, masked only (see ToolContext.seenSecrets). */
  seenSecrets?: Set<string>;
  /** The page detail setting; absent: standard. */
  detail?: PageDetail;
  /** Sites opened up for raw values (full detail's hidden inputs). */
  rawSites?: string[];
}): Promise<{ content: string; images: string[] }> {
  const parts: string[] = [];
  const images: string[] = [];
  const masksMissing = masksMissingFor(opts.tabs ? opts.tabs.all() : [opts.browser.tabId]);
  if (masksMissing) parts.push(MASKS_UNAVAILABLE);
  else if (opts.tabs && opts.tabs.size > 1) {
    parts.push(`Your tabs (the only ones you can use; the page below is the current one):\n${TabScope.describe(await opts.tabs.list(), { rawSites: opts.rawSites ?? [], mask: typedSecretMask({ activeSecrets: opts.activeSecrets, turnSecrets: opts.turnSecrets, seenSecrets: opts.seenSecrets, vault: opts.vault }) })}`);
  }
  const vaultHint = vaultHintsForUrl(opts.vault, opts.tabUrl);
  if (vaultHint) parts.push(vaultHint);
  else if (opts.vaultLocked) parts.push(lockedVaultHint());
  if (opts.attachPage && !masksMissing) {
    if (isControllableUrl(opts.tabUrl)) {
      try {
        const detail = opts.detail ?? DEFAULT_PAGE_DETAIL;
        const maskList = collectMaskSecrets(opts);
        const maskFn = maskList.length ? (s: string) => maskSecrets(s, maskList) : undefined;
        const snap = await opts.browser.snapshotText(detail, opts.rawSites, maskFn);
        const shown = maskList.length ? maskSecrets(snap, maskList) : snap;
        parts.push(`Current page:\n${shown}`);
        // Store raw unmasked snapshot in memo so future diff baselines stay accurate; mask only what goes to the model.
        if (opts.memo) rememberSnapshot(opts.memo, opts.browser.tabId, snap, detail);
        if (opts.vision) {
          // No picture while a CAPTCHA is shown (or secrets could not be hidden): the model is told why.
          const shot = await pageShot(opts.browser, collectMaskSecrets(opts, 'screenshot'));
          if (shot.image) images.push(shot.image);
          if (shot.note) parts.push(shot.note);
        }
      } catch (e) {
        parts.push(`(Could not read the current page: ${(e as Error).message})`);
      }
    } else {
      parts.push(`(The current tab is ${opts.tabUrl || 'empty'}, which cannot be controlled. Use navigate to open a website.)`);
    }
  }
  for (const a of opts.attachments) {
    if (a.text != null) parts.push(`<file name="${a.name}">\n${a.text}\n</file>`);
    if (a.image) {
      if (opts.vision) images.push(a.image);
      else parts.push(`(Attached image "${a.name}" omitted: the selected model has no vision enabled.)`);
    }
  }
  parts.push(`User request: ${opts.text}${hasKorean(opts.text) ? '\n(Answer in Korean.)' : ''}`);
  return { content: parts.join('\n\n'), images };
}
