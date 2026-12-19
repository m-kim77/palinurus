/**
 * CAPTCHA and bot checks, the pure part: deciding from what the page probe reports (see
 * injected-captcha.ts) whether a challenge is shown, waiting for it to go away, and what the model
 * is told. The extension never solves one or helps a model solve one: only the user can.
 */

/** What the injected probe reports about the page. Only structure: the page's text is never read for this. */
export interface CaptchaProbe {
  url: string;
  /** The origin of the document probed, as the extension's own world sees it (the page cannot change it). */
  origin: string;
  /** The document probed (chrome.scripting's documentId), filled in by the controller: the answer goes to this document only. */
  documentId?: string;
  title: string;
  /** Iframes of the page with their address. */
  frames: { src: string; visible: boolean }[];
  /**
   * Elements with data-sitekey, and the usual widget containers (.g-recaptcha, .h-captcha, .cf-turnstile).
   * `solved`: the widget holds a non-empty answer token (g-recaptcha-response, h-captcha-response or
   * cf-turnstile-response). A solved reCAPTCHA, hCaptcha or Turnstile often keeps its checkbox frame
   * on screen (with a check mark), so the frame alone does not mean the challenge is still open.
   * `provider`: told from the answer field inside the widget, for a widget made without its provider's class.
   */
  widgets: {
    className: string;
    id: string;
    hasSitekey: boolean;
    size: string;
    visible: boolean;
    solved?: boolean;
    provider?: 'recaptcha' | 'hcaptcha' | 'turnstile';
  }[];
  /** Cloudflare interstitial marks found: element ids (challenge-form, cf-challenge-running, challenge-stage) and the _cf_chl_opt script variable. */
  cfMarkers: string[];
  /**
   * Text fields that have an image (or canvas) next to them, with what names them. `token` names the
   * element for as long as it lives; `secretLike`: the page shows it as a password, one-time-code or
   * card field (autocomplete, masked text).
   */
  plain: { token: string; name: string; id: string; label: string; placeholder: string; imageNear: boolean; visible: boolean; secretLike: boolean }[];
}

export type CaptchaKind = 'recaptcha' | 'hcaptcha' | 'turnstile' | 'cloudflare' | 'sitekey' | 'plain';

export interface CaptchaFinding {
  kind: CaptchaKind;
  /** The kind as people call it. */
  label: string;
  /** The plain kind: the token of the probe's text field it is (the user's answer goes there, and only there). */
  plainToken?: string;
}

const LABELS: Record<CaptchaKind, string> = {
  recaptcha: 'reCAPTCHA',
  hcaptcha: 'hCaptcha',
  turnstile: 'Cloudflare Turnstile',
  cloudflare: 'Cloudflare check',
  sitekey: 'CAPTCHA widget',
  plain: 'image CAPTCHA',
};

const FRAME_HOSTS: { kind: CaptchaKind; re: RegExp }[] = [
  { kind: 'recaptcha', re: /^https:\/\/(?:www\.)?(?:google\.com|recaptcha\.net)\/recaptcha\//i },
  { kind: 'hcaptcha', re: /^https:\/\/(?:[a-z0-9-]+\.)*hcaptcha\.com\//i },
  { kind: 'turnstile', re: /^https:\/\/challenges\.cloudflare\.com\//i },
];

const CONTAINER_CLASSES: { kind: CaptchaKind; re: RegExp }[] = [
  { kind: 'recaptcha', re: /(?:^|\s)g-recaptcha(?:\s|$)/ },
  { kind: 'hcaptcha', re: /(?:^|\s)h-captcha(?:\s|$)/ },
  { kind: 'turnstile', re: /(?:^|\s)cf-turnstile(?:\s|$)/ },
];

/** Words that name a CAPTCHA field (English and Korean). A one-time code or "verification code" is a 2FA field, not this. */
const CAPTCHA_WORDS = /captcha|보안\s*문자|자동\s*입력\s*방지/i;

/**
 * Words of a field the user must never be asked to type into from a CAPTCHA notice: passwords,
 * sign-in and one-time codes, card and account numbers (English and Korean). A page can call any
 * field a CAPTCHA; one named like this is not offered, whatever else it says.
 */
const SECRET_WORDS =
  /pass(?:word|wd|code|phrase)|pwd|비밀\s*번호|암호|(?:^|[^a-z])(?:otp|pin|ssn|2fa|mfa)(?:$|[^a-z])|one[\s_-]*time|일회용|인증\s*(?:번호|코드)|verif\w*[\s_-]*code|(?:sign|log)[\s_-]*in[\s_-]*code|card|카드|cvc|cvv|security[\s_-]*number|account[\s_-]*number|계좌|주민/i;

const finding = (kind: CaptchaKind, plainToken?: string): CaptchaFinding => ({ kind, label: LABELS[kind], ...(plainToken ? { plainToken } : {}) });

/** A field that is, or is dressed as, a password, code or card field. */
function looksSecret(p: CaptchaProbe['plain'][number]): boolean {
  return p.secretLike || SECRET_WORDS.test(`${p.name} ${p.id} ${p.label} ${p.placeholder}`);
}

/** Invisible reCAPTCHA (v3, or v2 on a button) shows nothing until it decides to challenge. */
const isInvisible = (src: string): boolean => /[?&]size=invisible(?:&|$)/i.test(src);

function widgetKind(w: CaptchaProbe['widgets'][number]): CaptchaKind {
  return CONTAINER_CLASSES.find((c) => c.re.test(w.className))?.kind ?? w.provider ?? 'sitekey';
}

/**
 * Whether every visible widget of this kind already carries an answer token. A provider's
 * challenge frame can outlive its success (the tick stays visible), so frames of that kind are done
 * when all their widgets are. With one widget solved and another still open this is false: the open
 * one still needs to be reported.
 */
function kindSolved(kind: CaptchaKind, widgets: CaptchaProbe['widgets']): boolean {
  const sameKind = widgets.filter((w) => w.visible && widgetKind(w) === kind);
  return sameKind.length > 0 && sameKind.every((w) => w.solved === true);
}

function fromFrames(frames: CaptchaProbe['frames'], widgets: CaptchaProbe['widgets']): CaptchaFinding | null {
  for (const f of frames) {
    if (!f.visible || isInvisible(f.src)) continue;
    const hit = FRAME_HOSTS.find((h) => h.re.test(f.src));
    if (hit && !kindSolved(hit.kind, widgets)) return finding(hit.kind);
  }
  return null;
}

function fromWidgets(widgets: CaptchaProbe['widgets']): CaptchaFinding | null {
  for (const w of widgets) {
    if (!w.visible || !w.hasSitekey || w.size.toLowerCase() === 'invisible' || w.solved) continue;
    return finding(widgetKind(w));
  }
  return null;
}

function fromPlain(plain: CaptchaProbe['plain']): CaptchaFinding | null {
  const hit = plain.find((p) => p.visible && p.imageNear && !looksSecret(p) && CAPTCHA_WORDS.test(`${p.name} ${p.id} ${p.label} ${p.placeholder}`));
  return hit?.token ? finding('plain', hit.token) : null;
}

/** The challenge shown on the page, or null. A page that only mentions the word is not one. */
export function detectCaptcha(p: CaptchaProbe): CaptchaFinding | null {
  if (p.cfMarkers.length) return finding('cloudflare');
  return fromFrames(p.frames, p.widgets) ?? fromWidgets(p.widgets) ?? fromPlain(p.plain);
}

/**
 * No picture of the page goes to a model while a CAPTCHA is shown (screenshots, the picture after an
 * action, view_images): the puzzle is for the user's eyes only. A page that cannot be checked first
 * gives no picture either.
 */
export class CaptchaWithheld extends Error {
  constructor(label?: string) {
    super(
      label
        ? `No picture given: a CAPTCHA (${label}) is shown on this page and is waiting for the user. Pictures of the page are not given while it is shown. ${ONLY_USER}`
        : 'No picture given: the page could not be checked for a CAPTCHA first.',
    );
  }
}

/** The CaptchaWithheld for what the probe reports, or undefined when no challenge is shown. */
export function captchaWithheld(p: CaptchaProbe | undefined): CaptchaWithheld | undefined {
  // A probe that did not run, or came back in another shape: not checked, so no picture.
  if (!p || !Array.isArray(p.frames) || !Array.isArray(p.widgets) || !Array.isArray(p.cfMarkers) || !Array.isArray(p.plain)) return new CaptchaWithheld();
  const found = detectCaptcha(p);
  return found ? new CaptchaWithheld(found.label) : undefined;
}

export type CaptchaOutcome = 'gone' | 'skipped' | 'timeout' | 'aborted';

export interface CaptchaWaitDeps {
  /** The challenge on the page now, or null; may reject while the page loads. */
  probe(): Promise<CaptchaFinding | null>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
}

export interface CaptchaWaitOptions {
  pollMs: number;
  /** How long to wait at most; absent: until the user solves it, presses Skip or stops the run. */
  timeoutMs?: number;
  /** Settles when the user presses Skip. */
  skipped: Promise<void>;
  signal?: AbortSignal;
}

/** Waits until the challenge has gone from the page, the user presses Skip, the time is up or the run is stopped. */
export async function waitForCaptchaGone(deps: CaptchaWaitDeps, opts: CaptchaWaitOptions): Promise<CaptchaOutcome> {
  let skipped = false;
  void opts.skipped.then(() => {
    skipped = true;
  });
  const started = deps.now();
  for (;;) {
    if (opts.signal?.aborted) return 'aborted';
    if (skipped) return 'skipped';
    const now = await deps.probe().catch(() => undefined);
    if (now === null) return 'gone';
    if (opts.timeoutMs != null && deps.now() - started >= opts.timeoutMs) return 'timeout';
    // A Skip press wakes the wait at once rather than after the next poll.
    await Promise.race([deps.sleep(opts.pollMs, opts.signal).catch(() => {}), opts.skipped]);
  }
}

const ONLY_USER = 'Only the user can solve it: do not try to solve it or get around it (no clicking it, no other tools against it, no other site to avoid it).';

/** What the model is told about a challenge, by how the wait ended ('unattended': nobody could be asked). */
export function captchaText(f: CaptchaFinding, outcome: CaptchaOutcome | 'unattended', waitedMs = 0): string {
  const what = `A CAPTCHA (${f.label})`;
  switch (outcome) {
    case 'gone':
      return `${what} was shown; the user solved it and it is gone. The page as it is now follows.`;
    case 'skipped':
      return `${what} is still shown: the user chose Skip in the Palinurus side panel. ${ONLY_USER} Stop here and tell the user.`;
    case 'timeout':
      return `${what} is still shown after ${Math.round(waitedMs / 1000)} seconds of waiting for the user. ${ONLY_USER} Tell the user in this chat to solve it in Chrome (the Palinurus side panel has a "Go to tab" button), then call get_page or your next tool again.`;
    case 'aborted':
      return `${what} is shown, and the run was stopped while waiting for the user.`;
    default:
      return `${what} is shown on this page. ${ONLY_USER} Stop here and tell the user that it needs them.`;
  }
}
