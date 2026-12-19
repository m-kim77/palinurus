import type { PixelScope } from './injected-pixels';
import { canarySeen, comparePixels, type PixelVerdict, type RawPixels } from './visible-pixels';

/** A part of the screen, in CSS px of the page: the clip of a capture. */
export interface PixelRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the check needs from the page and the browser; BrowserController supplies the real ones. */
export interface PixelPlan {
  region: PixelRegion;
  /** 'probe': a text field, tested by what typing there would show; 'hide': tested by hiding it. */
  mode: 'probe' | 'hide';
  /** The control's frame, drawn by an ancestor, may stand in when the first test says hidden. */
  frame: boolean;
  /** Something is drawn under the control: hiding only that can stand in when the first test says hidden. */
  drawn?: boolean;
  /** A password field: what a person sees of typing there is small round dots. */
  dots?: boolean;
  /** Size in CSS px of our marker, shown at the region's top left with every change. */
  canary?: number;
}

export interface PixelPorts {
  /** Works out what to hide and where it is (hiding the locate highlight too); null: nothing to look at (leave the decision to the DOM rule). */
  prepare(): Promise<PixelPlan | null>;
  /** Hides (true) the control, its labels and what is drawn for it (and its frame), or shows them again. */
  setHidden(hidden: boolean, scope?: PixelScope): Promise<boolean>;
  /** Puts a probe text in the text field without any event (true), or the exact value back (false). */
  setProbe(on: boolean): Promise<boolean>;
  /** Puts back everything prepare and setHidden changed in the page. Always called. */
  finish(): Promise<void>;
  /** A capture of the region as raw RGBA. */
  capture(region: PixelRegion): Promise<RawPixels & { scale: number }>;
}

/**
 * 'visible' / 'hidden' for the control behind `ports`, or 'unknown' when nothing could be compared
 * (no region, a failed capture, a region that keeps changing by itself). Unknown never refuses.
 */
export async function pixelVisibility(ports: PixelPorts): Promise<PixelVerdict> {
  try {
    const plan = await ports.prepare();
    if (!plan || plan.region.width < 1 || plan.region.height < 1) return 'unknown';
    const { region } = plan;
    const a1 = await ports.capture(region);
    const a2 = await ports.capture(region);
    // How long a change gets to reach the picture again, once, before the answer is 'unknown'.
    const RETRY_MS = 150;
    const changedBy = async (change: (on: boolean) => Promise<boolean>): Promise<PixelVerdict> => {
      let applied = false;
      try {
        applied = await change(true);
        // Not applied (the layout moved, the value was refused): no picture says anything.
        if (!applied) return 'unknown';
        const scale = a1.scale;
        const size = plan.canary ? Math.ceil(plan.canary * scale) + 1 : 0;
        const marker = { x: 0, y: 0, width: size, height: size };
        let b = await ports.capture(region);
        // Our marker comes with the change: if its pixels are not in the picture, the picture is stale or is not of this page's surface.
        if (size && !canarySeen(a1, b, marker)) {
          await new Promise((r) => setTimeout(r, RETRY_MS));
          b = await ports.capture(region);
          if (!canarySeen(a1, b, marker)) return 'unknown';
        }
        return comparePixels(a1, a2, b, scale, { dots: plan.dots, ignore: size ? marker : undefined }).verdict;
      } finally {
        if (applied) await change(false);
      }
    };
    let verdict = await changedBy((on) => (plan.mode === 'probe' ? ports.setProbe(on) : ports.setHidden(on, 'set')));
    // Asked another way when the first answer is hidden: what is drawn under it, then the frame around it.
    if (verdict === 'hidden' && plan.drawn && plan.mode === 'probe') verdict = await changedBy((on) => ports.setHidden(on, 'drawn'));
    if (verdict === 'hidden' && plan.frame) verdict = await changedBy((on) => ports.setHidden(on, 'frame'));
    return verdict;
  } catch {
    return 'unknown';
  } finally {
    await ports.finish().catch(() => {});
  }
}
