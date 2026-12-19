/**
 * The notice about form fields a person cannot see: one card per tab the AI read such a page in,
 * kept in step with the hidden-items store. It only informs: the AI's work goes on, and nothing here
 * fills, checks or clicks a field. "Show on page" only draws an outline; Dismiss hides this tab +
 * page + set of fields until a different set shows up.
 */
import { hiddenItems, type HiddenFinding } from '../lib/browser/hidden-items';
import { buildHiddenSummary, summaryFileName, type SummaryPicture } from '../lib/browser/hidden-summary';
import { typedSecretMask } from '../lib/mask/context';
import { collectMaskSecrets, loadVaultEntries } from '../lib/vault/store';
import { markHiddenItems, type HiddenMarkRequest } from '../lib/browser/injected-hidden-mark';
import type { CardQueue } from './card-queue';

export interface HiddenItemsPending {
  finding: HiddenFinding;
  /** Draws the outline of one row (its 1-based number) or, without a number, of all rows. */
  show: (row?: number) => Promise<void>;
  goTo: () => void;
  dismiss: () => void;
  /** "View together": builds the one picture of all the fields now (never before the user asks). */
  view: () => Promise<SummaryPicture>;
  /** "Save": downloads the picture. */
  save: (picture: SummaryPicture) => void;
}

export interface HiddenItemsDeps {
  cards: CardQueue;
  goTo: (tabId: number) => void;
  /** For tests: how the picture is built and saved. */
  buildSummary?: (finding: HiddenFinding) => Promise<SummaryPicture>;
  download?: (name: string, dataUrl: string) => void;
}

const cardId = (tabId: number) => `hidden-items#${tabId}`;
const OWNER = { label: 'Palinurus' };

export function markRequests(finding: HiddenFinding, row?: number): HiddenMarkRequest[] {
  return finding.items.flatMap((item, i) => (row != null && row !== i + 1 ? [] : [{ n: i + 1, ...(item.ref ? { ref: item.ref } : {}), role: item.role, rect: item.rect }]));
}

/** Runs the marker in the tab's page (isolated world, where the snapshot refs live). A closed or unreachable tab is ignored: the card then goes with it. */
async function drawMarks(tabId: number, requests: HiddenMarkRequest[]): Promise<void> {
  if (!requests.length) return;
  await chrome.scripting.executeScript({ target: { tabId }, func: markHiddenItems, args: [requests], world: 'ISOLATED' }).catch(() => undefined);
}

/** The picture of a finding's fields, taken as a screenshot is: values of the user's vault and password fields hidden. */
async function buildFor(finding: HiddenFinding): Promise<SummaryPicture> {
  // Loaded when the picture is asked for: the controller sets up the debugger bridge when imported.
  const { BrowserController } = await import('../lib/browser/actions');
  const vault = (await loadVaultEntries().catch(() => null)) ?? [];
  const input = { origin: finding.origin, path: finding.page.slice(finding.origin.length) || '/', items: finding.items, more: finding.more, mask: typedSecretMask({ vault }) };
  return buildHiddenSummary(input, new BrowserController(finding.tabId).summaryPort(collectMaskSecrets({ vault }, 'screenshot')));
}

function downloadDataUrl(name: string, dataUrl: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = name;
  a.click();
}

/** Shows a card for every visible finding and takes it away when it goes. Returns how to stop. */
export function followHiddenItems(deps: HiddenItemsDeps): () => void {
  const shown = new Map<number, { key: string; show: (card: HiddenItemsPending | null) => void }>();
  const sync = () => {
    const now = new Set<number>();
    for (const finding of hiddenItems.visible()) {
      now.add(finding.tabId);
      let entry = shown.get(finding.tabId);
      if (entry && entry.key !== finding.key) {
        entry.show(null);
        entry = undefined;
      }
      if (!entry) shown.set(finding.tabId, (entry = { key: finding.key, show: deps.cards.slot<'hiddenitems'>(cardId(finding.tabId), 'hiddenitems', OWNER) }));
      entry.show({
        finding,
        show: (row) => drawMarks(finding.tabId, markRequests(finding, row)),
        goTo: () => deps.goTo(finding.tabId),
        dismiss: () => hiddenItems.dismiss(finding.tabId),
        view: () => (deps.buildSummary ?? buildFor)(finding),
        save: (picture) => (deps.download ?? downloadDataUrl)(summaryFileName(finding.origin, new Date()), picture.dataUrl),
      });
    }
    for (const [tabId, entry] of [...shown]) {
      if (now.has(tabId)) continue;
      entry.show(null);
      shown.delete(tabId);
    }
  };
  sync();
  const off = hiddenItems.subscribe(sync);
  return () => {
    off();
    for (const entry of shown.values()) entry.show(null);
    shown.clear();
  };
}
