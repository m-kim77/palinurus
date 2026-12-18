// The "새 캡처 공유" choice of a delegated run (session-screen §3.2 위임 중, delegate-task §5).
// Per run, off until the user turns it on, and withdrawable until the run ends. Kept for the
// panel's life only; the choice itself shares no file: the hand-over at the end of the run
// (`handOverCaptures`, called by the run manager) reads `shared(run)`.
import { copyCaptures } from '../../lib/files/captures';
import type { DelegateArtifact } from '../../lib/delegate/types';

export class CaptureShare {
  private readonly runs = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  shared(run: string): boolean {
    return this.runs.has(run);
  }

  /** Turns the choice on or off for one run. A run that has ended cannot be changed (`ended`). */
  set(run: string, on: boolean, ended = false): boolean {
    if (ended || this.runs.has(run) === on) return false;
    if (on) this.runs.add(run);
    else this.runs.delete(run);
    this.bump();
    return true;
  }

  /** The run is gone from the panel: its choice goes with it. */
  forget(run: string): void {
    if (this.runs.delete(run)) this.bump();
  }

  readonly subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  };
  readonly getVersion = () => this.version;

  private bump(): void {
    this.version += 1;
    for (const f of [...this.listeners]) f();
  }
}

/** The panel's one choice store. */
export const captureShare = new CaptureShare();

/**
 * The run ended: when the user chose to share, every capture the run made is copied into the
 * requester's `@captures/` (never over a file it has) and returned as artifacts. A run the user did
 * not choose for shares nothing, and nothing but this run's own captures can be shared.
 */
export function handOverCaptures(share: CaptureShare, run: string, runClient: string, requesterClient: string): DelegateArtifact[] {
  if (!share.shared(run)) return [];
  return copyCaptures(runClient, requesterClient).copied.map((c, n) => ({ id: `${run}-${n + 1}`, run, path: c.path }));
}
