/**
 * Filling an identity-verification form from a stored profile: finding the form, choosing the
 * profile, asking the user (or using a pre-approval), then writing into the page.
 *
 * Nothing here returns a profile value to its caller. Messages name fields and labels only,
 * and the values are registered for masking before the page is touched.
 */
import { sessionActiveSecrets } from '../vault/store';
import { IDENTITY_ADAPTERS, providerNames, type IdentityAdapter } from './adapters';
import type { IdentityFillPlan, IdentityFillResult, IdentityProbe } from './injected';
import { defaultProfile, consentHash, deriveValues, grantedProfile, identityMaskValues, maskedPreview, type IdentityProfile } from './profile';
import { grantAutoFill, loadIdentityProfiles } from './store';

/** What the approval card shows. Values appear only as hints (홍*동). */
export interface IdentityApprovalRequest {
  origin: string;
  formTitle: string;
  profiles: { id: string; label: string; name: string; birth: string; phone: string }[];
  /** The profile to preselect: the one the model named, the pre-approved one, or the first. */
  suggestedId: string;
  /** The profile currently pre-approved here, if any ("always allow" for another one replaces it). */
  grantedId?: string;
  /** Required consents that "always allow" will tick, now and on later visits. */
  consents: string[];
  /** False when the page shows a consent this adapter does not know: then nothing is ticked or sent. */
  canAutoConsent: boolean;
  /** The form is in a frame of this page. Shown to the user; consents and the request are then never automated. */
  embeddedIn?: string;
  /** "Always allow" also presses the request button. */
  hasSubmit: boolean;
}

export type IdentityDecision = { choice: 'deny' } | { choice: 'once' | 'always'; profileId: string };
export type IdentityConfirm = (req: IdentityApprovalRequest) => Promise<IdentityDecision>;

/** The part of the browser controller identity autofill needs. */
export interface IdentityBrowser {
  identityProbe(adapter: IdentityAdapter): Promise<IdentityProbe | undefined>;
  identityFill(adapter: IdentityAdapter, plan: IdentityFillPlan, frameId: number): Promise<IdentityFillResult>;
}

export interface IdentityOutcome {
  ok: boolean;
  /** Safe to show to a model: no values. */
  message: string;
  /** The user said no: the run should end. */
  declined?: boolean;
  /** The vault has to be unlocked first. */
  locked?: boolean;
  profileLabel?: string;
  submitted?: boolean;
}

export const SUBMIT_MIN_INTERVAL_MS = 60_000;
export const SUBMIT_WINDOW_MS = 10 * 60_000;
export const SUBMIT_MAX_PER_WINDOW = 3;

/**
 * Each press of the request button sends a push to the user's phone. A looping run or a model
 * that retries must not flood it: one request a minute per site, three in ten minutes.
 */
export class SubmitLimiter {
  private readonly sent = new Map<string, number[]>();

  allowed(origin: string, now: number): boolean {
    const recent = (this.sent.get(origin) ?? []).filter((at) => now - at < SUBMIT_WINDOW_MS);
    if (recent.length >= SUBMIT_MAX_PER_WINDOW) return false;
    return !recent.some((at) => now - at < SUBMIT_MIN_INTERVAL_MS);
  }

  record(origin: string, now: number): void {
    const recent = (this.sent.get(origin) ?? []).filter((at) => now - at < SUBMIT_WINDOW_MS);
    this.sent.set(origin, [...recent, now]);
  }
}

export interface IdentityDeps {
  adapters: readonly IdentityAdapter[];
  /** Always the live vault: a lock or idle timeout during a run must stop the fill. */
  loadProfiles(): Promise<IdentityProfile[] | null>;
  grant(profileId: string, origin: string, hash: string): Promise<unknown>;
  registerSecrets(values: string[]): void;
  limiter: SubmitLimiter;
  now(): number;
}

const sessionLimiter = new SubmitLimiter();

export const defaultIdentityDeps: IdentityDeps = {
  adapters: IDENTITY_ADAPTERS,
  loadProfiles: () => loadIdentityProfiles(Date.now(), { touch: true }),
  grant: grantAutoFill,
  registerSecrets: (values) => {
    for (const v of values) sessionActiveSecrets.add(v);
  },
  limiter: sessionLimiter,
  now: () => Date.now(),
};

export interface IdentityFillOptions {
  browser: IdentityBrowser;
  /**
   * 'agent': a model asked. Needs a pre-approval or the user's yes.
   * 'manual': the user pressed the fill button themselves; fields only, never consents or the request.
   */
  mode: 'agent' | 'manual';
  /** agent: the label the model named. manual: ignored. */
  profileLabel?: string;
  /** manual: the profile the user picked. */
  profileId?: string;
  /** Absent in unattended runs: then only pre-approved sites are filled. */
  confirm?: IdentityConfirm;
  /**
   * A locked vault: asks the user for its password in the panel, there and then. Resolves true
   * once it is open. The password goes from the user to the vault only, never to the model.
   */
  unlock?: () => Promise<boolean>;
  /** Read again right before the page is written: a lock the user set while the cards were open stops the fill. */
  isLocked?: () => boolean;
}

/** One message for "no such profile here", so a model cannot probe which sites or labels are stored. */
const NO_PROFILE = 'No identity profile is available for this form. The user can add one in Settings → Vault.';

const LOCKED_NOW = 'The user locked saved info for this workspace while the question was open. Nothing was filled.';

const LOCKED = 'The vault is locked. Ask the user to unlock it in Settings → Vault.';

/** The first adapter whose form is on screen in some frame of the tab. */
export async function findIdentityForm(browser: IdentityBrowser, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): Promise<{ adapter: IdentityAdapter; probe: IdentityProbe } | undefined> {
  for (const adapter of adapters) {
    const probe = await browser.identityProbe(adapter).catch(() => undefined);
    if (probe?.matched) return { adapter, probe };
  }
  return undefined;
}

function requiredLabels(probe: IdentityProbe): string[] {
  return probe.consents.filter((c) => c.required).map((c) => c.label);
}

/**
 * Consents and the request are automated only for a form that is its own window, with no consent
 * nobody recognised. Inside a frame, the page around it chose to show the form and could hide it:
 * there the user ticks and presses themselves.
 */
function canPreApprove(probe: IdentityProbe): boolean {
  return probe.unknownConsents === 0 && !probe.embeddedIn;
}

function approvalRequest(adapter: IdentityAdapter, probe: IdentityProbe, candidates: readonly IdentityProfile[], suggestedId: string, grantedId?: string): IdentityApprovalRequest {
  return {
    origin: probe.origin,
    formTitle: adapter.title,
    profiles: candidates.map((p) => ({ id: p.id, label: p.label, ...maskedPreview(p) })),
    suggestedId,
    grantedId,
    consents: requiredLabels(probe),
    canAutoConsent: canPreApprove(probe),
    embeddedIn: probe.embeddedIn,
    hasSubmit: probe.hasSubmit,
  };
}

function successMessage(profile: IdentityProfile, r: IdentityFillResult, extra: string[]): string {
  const parts = [`Filled identity profile "${profile.label}" on ${r.origin} (${r.filled} fields, values hidden).`];
  if (r.provider) parts.push(`Certificate: ${r.provider}.`);
  if (r.skippedHidden) parts.push(`Skipped ${r.skippedHidden} optional field${r.skippedHidden === 1 ? '' : 's'} hidden from people on the page; tell the user.`);
  if (r.consented?.length) parts.push(`Ticked required consents: ${r.consented.join(', ')}.`);
  if (r.submitted) parts.push('Pressed the request button: the user now has to approve on their phone. Do not press it again; wait for the user.');
  else if (r.notSubmitted) parts.push(`The request was not sent: ${r.notSubmitted}`);
  return [...parts, ...extra].join(' ');
}

export async function runIdentityFill(opts: IdentityFillOptions, deps: IdentityDeps = defaultIdentityDeps): Promise<IdentityOutcome> {
  const form = await findIdentityForm(opts.browser, deps.adapters);
  if (!form) return { ok: false, message: 'No supported identity-verification form is visible on this page.' };
  const { adapter, probe } = form;

  const profiles = (await deps.loadProfiles()) ?? ((await opts.unlock?.().catch(() => false)) ? await deps.loadProfiles() : null);
  if (!profiles) return { ok: false, locked: true, message: LOCKED };
  // Every profile may go on every supported site: the adapter, not the profile, decided this site is one.
  const candidates = profiles;
  if (!candidates.length) return { ok: false, message: NO_PROFILE };

  const hash = consentHash(requiredLabels(probe));
  const granted = grantedProfile(candidates, probe.origin);
  const grantStillValid = !!granted && granted.grant.consentHash === hash && canPreApprove(probe);

  let profile: IdentityProfile | undefined;
  /** Consents and the request button are for pre-approved sites only. */
  let full = false;

  if (opts.mode === 'manual') {
    profile = candidates.find((p) => p.id === opts.profileId) ?? (candidates.length === 1 ? candidates[0] : defaultProfile(candidates));
    if (!profile) return { ok: false, message: 'Choose which profile to fill.' };
  } else {
    const named = opts.profileLabel?.trim().toLowerCase();
    const asked = named ? candidates.find((p) => p.label.trim().toLowerCase() === named) : undefined;
    if (named && !asked) return { ok: false, message: NO_PROFILE };
    if (grantStillValid && (!asked || asked.id === granted!.profile.id)) {
      profile = granted!.profile;
      full = true;
    } else if (!opts.confirm) {
      return { ok: false, message: 'This site is not pre-approved for identity autofill, and no one is here to ask. Unattended runs fill only pre-approved sites.' };
    } else {
      const suggested = asked ?? granted?.profile ?? defaultProfile(candidates) ?? candidates[0];
      const decision = await opts.confirm(approvalRequest(adapter, probe, candidates, suggested.id, granted?.profile.id));
      if (decision.choice === 'deny') return { ok: false, declined: true, message: 'The user declined filling their identity details. The run was stopped; nothing was filled.' };
      // The card may have stood open for minutes: the vault may be locked, or the profile gone, by now.
      const fresh = await deps.loadProfiles();
      if (!fresh) return { ok: false, locked: true, message: LOCKED };
      profile = fresh.find((p) => p.id === decision.profileId);
      if (!profile) return { ok: false, message: NO_PROFILE };
      // Not pre-approvable (see canPreApprove): "always" then means this once, and nothing is stored.
      if (decision.choice === 'always' && canPreApprove(probe)) {
        try {
          await deps.grant(profile.id, probe.origin, hash);
        } catch {
          return { ok: false, locked: true, message: LOCKED };
        }
        full = true;
      }
    }
  }

  if (opts.isLocked?.()) return { ok: false, declined: true, message: LOCKED_NOW };
  const now = deps.now();
  const notes: string[] = [];
  let submit = full && probe.hasSubmit && probe.blockers.length === 0;
  if (submit && !deps.limiter.allowed(probe.origin, now)) {
    submit = false;
    notes.push('The request button was not pressed: a request was sent from this site moments ago. Tell the user to press it if they need another.');
  }
  const plan: IdentityFillPlan = {
    providers: providerNames(adapter, profile.simpleAuthProviders),
    values: deriveValues(profile),
    consents: full ? requiredLabels(probe) : undefined,
    submit,
  };
  // Before the page is touched, so masking applies even if the write fails halfway.
  deps.registerSecrets(identityMaskValues(profile));
  const result = await opts.browser.identityFill(adapter, plan, probe.frameId ?? 0);
  if (!result.ok) {
    return { ok: false, profileLabel: profile.label, message: result.error === 'no_match' ? 'The identity form is no longer on the page.' : (result.error ?? 'The form could not be filled.') };
  }
  if (result.submitted) deps.limiter.record(probe.origin, now);
  if (probe.blockers.length) notes.push(`The user still has to enter: ${probe.blockers.join(', ')}.`);
  return { ok: true, profileLabel: profile.label, submitted: !!result.submitted, message: successMessage(profile, result, notes) };
}
