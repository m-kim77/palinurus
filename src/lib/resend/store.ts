/** The resend editor's state. Kept outside the component: the Developer tools tab is unmounted while another tab is shown. */
import { runLock } from '../agent/runlock';
import { t } from '../i18n';
import { draftFromEntry, planResend, type ResendDraft } from './request';
import { sendResend, type ResendResult } from './send';

export interface ResendState {
  draft: ResendDraft;
  sending: boolean;
  result?: ResendResult;
  error?: string;
  /** What the last send left out or changed. */
  notes: string[];
  /** The address of the recorded request the editor was filled from, if it was. */
  recordedUrl?: string;
}

const EMPTY: ResendDraft = { method: 'GET', url: '', headers: '', body: '' };

class ResendStore {
  state: ResendState = { draft: EMPTY, sending: false, notes: [] };
  private listeners = new Set<() => void>();
  private abort: AbortController | null = null;

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private set(next: ResendState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }

  /** Fills the editor from a recorded request; the last answer belongs to another request and goes. */
  load(entry: Parameters<typeof draftFromEntry>[0]): void {
    this.set({ draft: draftFromEntry(entry), sending: this.state.sending, notes: [], recordedUrl: entry.url });
  }

  edit(change: Partial<ResendDraft>): void {
    this.set({ ...this.state, draft: { ...this.state.draft, ...change } });
  }

  async send(): Promise<void> {
    if (this.state.sending) return;
    // The header rule of a resend is keyed to an address the extension requests; while the AI works
    // the extension makes requests of its own, and none of them may pick that rule up.
    if (runLock.busy) return this.set({ ...this.state, error: t('AI가 작업 중일 때는 보낼 수 없습니다. 끝난 뒤 다시 보내세요.', 'This cannot be sent while the AI is working. Send it again afterwards.'), result: undefined, notes: [] });
    const planned = planResend(this.state.draft);
    if (!planned.ok) return this.set({ ...this.state, error: planned.error, result: undefined, notes: [] });
    const ctrl = new AbortController();
    this.abort = ctrl;
    // Held for the length of one request, so no run of the AI starts while the rule exists.
    runLock.set(true);
    this.set({ ...this.state, sending: true, error: undefined, result: undefined, notes: planned.plan.notes });
    try {
      const result = await sendResend(planned.plan, ctrl.signal);
      this.set({ ...this.state, sending: false, result });
    } catch (e) {
      const error = ctrl.signal.aborted ? t('보내기를 취소했습니다.', 'Sending was cancelled.') : t(`보내지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, `Could not send: ${e instanceof Error ? e.message : String(e)}`);
      this.set({ ...this.state, sending: false, error });
    } finally {
      this.abort = null;
      runLock.set(false);
    }
  }

  cancel(): void {
    this.abort?.abort();
  }
}

export const resendStore = new ResendStore();
