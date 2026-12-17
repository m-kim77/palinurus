// The "새 캡처 공유" choice of a delegated run (session-screen §3.2 위임 중, delegate-task §5).
// Per run, off until the user turns it on, and withdrawable until the run ends. Kept for the
// panel's life only; nothing here shares a file: the hand-over at the end of the run reads
// `shared(run)`.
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
