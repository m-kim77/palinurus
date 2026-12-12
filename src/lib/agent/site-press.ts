/**
 * The site limit before a press, when the page shows where the press goes: a link or submit button
 * (also one that covers the clicked element), Enter in a field (its form's action), Enter or Space
 * on the focused element in whichever frame holds the keyboard focus, and choosing an option (an
 * address as its value, or its form). What a script does is not known beforehand: site-guard.ts
 * catches a landing outside the limit right after the action.
 */
import type { BrowserController } from '../browser/actions';
import type { FocusReport, PressWhere } from '../browser/injected-press';
import { isEnterCombo, isSpaceCombo } from '../browser/keys';
import { policyFor, shown, type MaskContext } from '../mask';
import { parseBool, parseRef } from './history';
import { siteRefusal, type SitePolicy } from './sites';

const ONLY = 'Only the allowed sites can be opened; tell the user if the task needs another one.';

interface Refused {
  url: string;
  why: string;
  via?: 'form' | 'option';
}

/** The first web address of `targets` the limit refuses. A script or same-page address opens no site. */
function firstRefused(targets: readonly { url: string; via?: Refused['via'] }[], sites: SitePolicy): Refused | undefined {
  for (const t of targets) {
    if (!/^https?:/i.test(t.url)) continue;
    const why = siteRefusal(t.url, sites);
    if (why) return { url: t.url, why, via: t.via };
  }
  return undefined;
}

/** An address from the page, as the model may see it. */
const urlText = (url: string, mctx: MaskContext): string => shown('url', url, policyFor(url, mctx));

async function clickRefusal(ref: number, b: BrowserController, sites: SitePolicy, mctx: MaskContext): Promise<string | undefined> {
  const to = await b.navTarget(ref);
  const own = firstRefused([{ url: to }], sites);
  if (own) return `Not clicked: [${ref}] leads to ${urlText(own.url, mctx)}, and ${own.why} ${ONLY}`;
  // The press lands on whatever covers the point: a link to another site, or a frame of one.
  const info = typeof b.pressInfo === 'function' ? await b.pressInfo(ref) : {};
  const frame = firstRefused([{ url: info.coveredFrame ?? '' }], sites);
  if (frame) return `Not clicked: the click on [${ref}] would land in a frame of ${urlText(frame.url, mctx)}, and ${frame.why} ${ONLY}`;
  const cover = firstRefused([{ url: info.coveredTo ?? '' }], sites);
  return cover && `Not clicked: the click on [${ref}] would land on something covering it that leads to ${urlText(cover.url, mctx)}, and ${cover.why} ${ONLY}`;
}

async function pressWhere(b: BrowserController, req: Parameters<BrowserController['pressTargets']>[0]): Promise<PressWhere | undefined> {
  if (typeof b.pressTargets !== 'function') return undefined;
  return b.pressTargets(req).catch(() => undefined);
}

async function enterRefusal(name: string, ref: number, b: BrowserController, sites: SitePolicy, mctx: MaskContext): Promise<string | undefined> {
  const where = await pressWhere(b, { kind: 'enter', ref });
  const hit = where && firstRefused(where.to.map((url) => ({ url })), sites);
  if (!hit) return undefined;
  const verb = name === 'fill_saved' ? 'filled' : 'typed';
  return `Not ${verb}: Enter in [${ref}] would send the form to ${urlText(hit.url, mctx)}, and ${hit.why} Nothing was ${verb} or sent. ${ONLY}`;
}

async function selectRefusal(ref: number, option: string, b: BrowserController, sites: SitePolicy, mctx: MaskContext, pageUrl: string): Promise<string | undefined> {
  const where = await pressWhere(b, { kind: 'select', ref, option });
  if (!where) return undefined;
  const targets: { url: string; via: Refused['via'] }[] = [...(where.optionTo ? [{ url: where.optionTo, via: 'option' as const }] : []), ...where.to.map((url) => ({ url, via: 'form' as const }))];
  const hit = firstRefused(targets, sites);
  if (!hit) return undefined;
  const label = shown('text', option, policyFor(pageUrl, mctx));
  const what = hit.via === 'option' ? `would open ${urlText(hit.url, mctx)}` : `can send its form to ${urlText(hit.url, mctx)}`;
  return `Not selected: choosing "${label}" in [${ref}] ${what}, and ${hit.why} Nothing was chosen. ${ONLY}`;
}

/** The frames that hold the keyboard focus (and frames of other sites the focus is inside), as the page reports them. */
async function focusReports(b: BrowserController, key: 'enter' | 'space'): Promise<FocusReport[]> {
  if (typeof b.focusedPress !== 'function') return [];
  return b.focusedPress(key).catch(() => []);
}

async function keyRefusal(combo: string, b: BrowserController, sites: SitePolicy, mctx: MaskContext): Promise<string | undefined> {
  const key = isEnterCombo(combo) ? 'enter' : isSpaceCombo(combo) ? 'space' : undefined;
  if (!key) return undefined;
  const reports = await focusReports(b, key);
  const name = key === 'enter' ? 'Enter' : 'Space';
  // A key goes to the frame with the focus: a frame of a site outside the limit gets what is pressed.
  const frames = reports.flatMap((r) => [...(r.innerFrame ? [{ url: r.innerFrame }] : []), ...(r.holdsFocus ? [{ url: r.frameUrl }] : [])]);
  const frame = firstRefused(frames, sites);
  if (frame) return `Not pressed: the keyboard focus is in a frame of ${urlText(frame.url, mctx)}, and ${frame.why} Nothing was pressed. ${ONLY}`;
  const hit = firstRefused(reports.filter((r) => r.holdsFocus).flatMap((r) => r.to.map((url) => ({ url }))), sites);
  return hit && `Not pressed: ${name} would send the form to ${urlText(hit.url, mctx)}, and ${hit.why} Nothing was pressed. ${ONLY}`;
}

/**
 * Why the site limit refuses this press before it happens, or undefined (also when the page does not
 * say where it goes). `pageUrl` is the page the press is on, already known to be within the limit.
 */
export async function pressRefusal(name: string, args: Record<string, unknown>, b: BrowserController, sites: SitePolicy, mctx: MaskContext, pageUrl: string): Promise<string | undefined> {
  if (name === 'click') return clickRefusal(parseRef(args.ref), b, sites, mctx);
  if ((name === 'type' || name === 'fill_saved') && parseBool(args.submit, false)) return enterRefusal(name, parseRef(args.ref), b, sites, mctx);
  if (name === 'select_option') return selectRefusal(parseRef(args.ref), String(args.option ?? ''), b, sites, mctx, pageUrl);
  // press_key without a key presses Enter.
  if (name === 'press_key') return keyRefusal(String(args.key ?? 'Enter'), b, sites, mctx);
  return undefined;
}
