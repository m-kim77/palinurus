/**
 * One page action, the way every caller runs it: a single tool call, a step of run_steps, or a
 * field of fill_form. Site limit, the risky-action question (or the auto-allow rule), secret
 * handling, the step recorded for replay, and network/console attribution all happen here, so a
 * batch cannot take a shorter path than a single call. The page snapshot is the caller's.
 */
import { SAVED_INFO_LOCKED_TEXT, SAVED_INFO_TOOLS, savedInfoLocked } from './saved-info-lock';
import { labelMask, maskContextOf } from '../mask/context';
import { isLoginId } from '../vault/logins';
import { policyFor, shown } from '../mask';
import { FatalPageError, type BrowserController } from '../browser/actions';
import { consoleLog } from '../browser/console';
import { debuggerManager } from '../browser/debugger';
import { dialogs } from '../browser/dialogs';
import { bringTabToFront } from '../browser/focus';
import { networkLog } from '../browser/network';
import { getCaptureFile, isCapturesPath } from '../files/captures';
import { formatSize } from '../files/store';
import { getFileWithRights } from '../files/rights';
import { defaultIdentityDeps, runIdentityFill } from '../identity/fill';
import { isIdentitySubmit } from '../identity/hints';
import { briefSection, type BriefRaw } from '../read/brief';
import { sleep } from '../timers';
import { t } from '../i18n';
import { runTimed } from './timed-action';
import { runLock } from './runlock';
import { isAllowedSecretOrigin, sessionActiveSecrets, touchVaultActivity } from '../vault/store';
import { contextVaultEntries, openVaultEntries, pickSavedEntry, UnlockWithdrawn } from './saved-fill';
import type { VaultEntry } from '../vault/store';
import { originOfUrl } from './allow';
import { parseBool, parseRef } from './history';
import { loadAllAction } from './read-tools';
import { within } from '../read/deadline';
import { riskyAction } from './risky-action';
import { StoppedByUser, stoppedWhileAsking } from './stopped';
import { frameAddresses, frameLeftSites, newOffSiteFrames, siteLimitRefusal, siteLimitStop } from './site-guard';
import { isSecretField, MASK, type Step } from './steps';
import { describeCall } from './tool-labels';
import { typedSecretMask } from '../mask/context';
import { toolGroupRefusal } from './tool-defs';
import { readLivePolicy, underLivePolicy } from './live-policy';
import type { ConfirmAnswer, LivePolicy, ToolContext } from './tools';
import { placeholderRefusal } from '../mask/user-rules';

/** The tools that act on the page (or move it) and go through performAction. */
/** The settle after load_all, at most: it settled the page in every round already. */
const LOAD_ALL_SETTLE_MS = 500;

export const ACTIONS = new Set(['click', 'type', 'fill_saved', 'fill_identity', 'select_option', 'hover', 'drag', 'press_key', 'scroll', 'load_all', 'navigate', 'go_back', 'go_forward', 'reload', 'wait', 'upload_file']);

const UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024;

export function answerOf(answer: ConfirmAnswer): { ok: boolean; note: string } {
  return typeof answer === 'boolean' ? { ok: answer, note: '' } : { ok: answer.ok === true, note: answer.note ?? '' };
}

/** What happened around the action, for the result: each part is '' when there is nothing to say. */
export interface ActionExtras {
  confirmNote: string;
  /** JavaScript dialogs the page opened, and how they were answered. */
  dialogNotes: string[];
  shownBriefly: string;
  tabs: string;
  /** Frames of a site outside the limit that the action opened in the page. */
  frames: string;
  net: string;
  js: string;
}

export type ActionResult =
  | { status: 'done'; msg: string; extras: ActionExtras; step?: Step; secretValue?: string; navigated?: boolean }
  /** `timedOut`: the tab did not answer in time (or is frozen or discarded); whether the action happened is unconfirmed. */
  | { status: 'failed'; msg: string; fatal?: boolean; step?: Step; timedOut?: boolean }
  /** Refused before anything happened (site limit, look-only run, unattended vault use). */
  | { status: 'refused'; msg: string }
  | { status: 'declined'; msg: string; what: string }
  /** The page left the allowed sites: the run ends. */
  | { status: 'stopped'; msg: string; step?: Step }
  /** The user pressed Stop (or the MCP call was cancelled) while the action waited: the run ends. */
  | { status: 'aborted'; msg: string; step?: Step };

export interface ActionOptions {
  /** Shown in the network log instead of the action's own label (a step of run_steps names its run). */
  logLabel?: string;
  /** Tell whether the tab moved to another document (run_steps stops there). */
  trackDocument?: boolean;
  /** Which step of a batch this is, shown with the risky-action question ("step 2 of 3 of run_steps"). */
  stepNote?: string;
}

interface Ran {
  msg: string;
  step?: Step;
  secretValue?: string;
}

/** The words for what the panel shows while the action waits on its tab. */
export const stepWord = (name: string): string => (name === 'navigate' || name === 'reload' || name === 'go_back' || name === 'go_forward' ? t('이동 중', 'navigating') : t('화면 읽는 중', 'reading the page'));

/** Tools with a time limit of their own: the 30 s limit would cut them short. */
export const OWN_LIMIT = new Set(['wait', 'load_all']);

/**
 * Runs one action under the 30 s limit (workspaces §5.3) through every check a single call has.
 * Never throws: a failure, a timeout included, is a result.
 */
export async function performAction(name: string, args: Record<string, unknown>, ctx: ToolContext, opts: ActionOptions = {}): Promise<ActionResult> {
  if (OWN_LIMIT.has(name)) return performUntimed(name, args, ctx, opts);
  const r = await runTimed(ctx, stepWord(name), (run) => performUntimed(name, args, run, opts));
  if ('value' in r) return r.value;
  if (r.out.aborted) return { status: 'aborted', msg: r.out.text };
  return { status: 'failed', msg: r.out.text, timedOut: true };
}

/** Runs one action through every check a single call has, without the time limit (the caller holds one). Never throws: a failure is a result. */
export async function performUntimed(name: string, args: Record<string, unknown>, ctx: ToolContext, opts: ActionOptions = {}): Promise<ActionResult> {
  try {
    return stoppedIfAborted(await performChecked(name, args, ctx, opts), ctx);
  } catch (e) {
    if (e instanceof StoppedByUser) return { status: 'aborted', msg: e.message };
    return stoppedIfAborted({ status: 'failed', msg: (e as Error).message, fatal: e instanceof FatalPageError }, ctx);
  }
}

/** A "no" or a failure that came from Stop (an approval card answers Stop with no) is the user's stop. */
function stoppedIfAborted(r: ActionResult, ctx: ToolContext): ActionResult {
  if (!ctx.signal?.aborted) return r;
  if (r.status === 'declined') return { status: 'aborted', msg: stoppedWhileAsking(`"${r.what}"`) };
  if (r.status === 'failed') return { status: 'aborted', msg: `Stopped by the user: ${r.msg}`, ...(r.step ? { step: r.step } : {}) };
  return r;
}

/** Refusals before anything happens: a tool group turned off, unattended vault use, look-only navigation, the site limit. */
async function preflight(name: string, args: Record<string, unknown>, ctx: ToolContext, live?: LivePolicy): Promise<string | undefined> {
  const b = ctx.browser;
  const turnedOff = live && toolGroupRefusal(ctx, name, live.toolGroups);
  if (turnedOff) return turnedOff;
  if (SAVED_INFO_TOOLS.has(name) && savedInfoLocked(ctx)) return SAVED_INFO_LOCKED_TEXT;
  if (ctx.unattended && (name === 'fill_saved' || name === 'fill_identity')) return 'Saved logins and identity profiles are not used in an unattended run.';
  // Dialogs and the network log need the debugger from the first action on, not only once a click
  // or keystroke happens to attach it. Best effort: navigate must still work from a page that can't be attached.
  await debuggerManager.attach(b.tabId).catch(() => {});
  if (ctx.readOnly && name === 'navigate') {
    const here = safeOrigin((await b.tab()).url);
    if (!here || safeOrigin(String(args.url ?? '')) !== here) return 'This run may only open pages of the current site.';
  }
  const sites = live ? live.sites : ctx.sites;
  if (sites) return siteLimitRefusal(name, args, b, sites, maskContextOf(ctx));
  return undefined;
}

/** Presses whose effect may move a frame of the page: its frames' addresses are compared before and after. */
const PRESSES = new Set(['click', 'type', 'fill_saved', 'press_key', 'select_option', 'drag']);

/** The user's answer (or the auto-allow rule's) when the action is risky; ok with no note when it is not. */
async function askIfRisky(name: string, args: Record<string, unknown>, ctx: ToolContext, stepNote?: string): Promise<{ ok: true; note: string } | { ok: false; what: string; note: string }> {
  const confirm = confirmerFor(name, ctx);
  if (!confirm) return { ok: true, note: '' };
  const b = ctx.browser;
  const risky = await riskyAction(name, args, b, !!ctx.unattended);
  if (ctx.signal?.aborted) throw new StoppedByUser('Stopped by the user during the risk check; nothing was done.');
  if (!risky) return { ok: true, note: '' };
  const tab = await b.tab().catch(() => undefined);
  const answer = answerOf(await confirm(risky.what, risky.kind, originOfUrl(tab?.url), { url: tab?.url, tabId: b.tabId, tabTitle: tab?.title, sensitive: risky.sensitive, context: risky.context ?? '', ...(stepNote ? { step: stepNote } : {}) }));
  return answer.ok ? { ok: true, note: answer.note } : { ok: false, what: risky.what, note: answer.note };
}

async function performChecked(name: string, args: Record<string, unknown>, runCtx: ToolContext, opts: ActionOptions): Promise<ActionResult> {
  // Read for every action, also each step of run_steps and fill_form: a change made mid-run applies to the next one.
  const live = await readLivePolicy(runCtx);
  const refused = await preflight(name, args, runCtx, live);
  if (refused) return { status: 'refused', msg: refused };
  const ctx = underLivePolicy(runCtx, live);
  const asked = await askIfRisky(name, args, ctx, opts.stepNote);
  if (ctx.signal?.aborted) return { status: 'aborted', msg: stoppedWhileAsking(name) };
  if (!asked.ok) return { status: 'declined', what: asked.what, msg: `The user declined "${asked.what}". The run was stopped; nothing was done.${asked.note ? ` ${asked.note}` : ''}` };
  const b = ctx.browser;
  const docBefore = opts.trackDocument ? await documentMark(b) : '';
  const framesBefore = ctx.sites && PRESSES.has(name) ? await frameAddresses(b) : undefined;
  // Typed secrets and saved login IDs are hidden before the label cuts the text.
  const label = describeCall(name, args, labelMask(ctx));
  const actionId = networkLog.beginAction(opts.logLabel ?? label, b.tabId);
  const startedAt = Date.now();
  consoleLog.setAction(b.tabId, opts.logLabel ?? label);
  const dialog = parseBool(args.accept_dialog, false);
  dialogs.setAccept(b.tabId, dialog);
  let brief: BriefRaw[] | null = null;
  let ran: Ran | { declined: string };
  b.lastTarget = undefined;
  const watching = await startBrief(b);
  try {
    if (ctx.signal?.aborted) throw new StoppedByUser('Stopped by the user before the action; nothing was done.');
    ran = await runAction(name, args, ctx, actionId, dialog);
    if ('declined' in ran) return { status: 'declined', what: name, msg: ran.declined };
    // load_all let the network settle in every round and holds its own time limit: a short look is enough.
    if (name === 'load_all') await within(b.settle(LOAD_ALL_SETTLE_MS), LOAD_ALL_SETTLE_MS, ctx.signal);
    else await b.settle();
  } finally {
    if (watching) brief = await stopBrief(b);
    networkLog.endAction(actionId);
    consoleLog.setAction(b.tabId, undefined);
    dialogs.setAccept(b.tabId, false);
  }
  const stop = await siteLimitStop(b, ctx, name === 'go_back');
  if (stop) return { status: 'stopped', msg: stop.text, step: ran.step };
  const framesAfter = framesBefore && (await frameAddresses(b));
  const frameStop = await frameLeftSites(b, ctx, framesBefore, framesAfter ?? new Map());
  if (frameStop) return { status: 'stopped', msg: frameStop, step: ran.step };
  const navigated = opts.trackDocument ? (await documentMark(b, false)) !== docBefore : undefined;
  const extras = { ...(await gatherExtras(ctx, actionId, startedAt, brief, asked.note)), frames: newOffSiteFrames(ctx, framesBefore, framesAfter) };
  return { status: 'done', msg: ran.msg, extras, step: ran.step, ...(ran.secretValue ? { secretValue: ran.secretValue } : {}), ...(navigated ? { navigated } : {}) };
}

async function gatherExtras(ctx: ToolContext, actionId: number, startedAt: number, brief: BriefRaw[] | null, confirmNote: string): Promise<Omit<ActionExtras, 'frames'>> {
  const b = ctx.browser;
  const mctx = maskContextOf(ctx);
  // Text from the page belongs to the page: masked under the policy of the tab's own address.
  const pageUrl = (await b.tab().catch(() => undefined))?.url;
  const pagePolicy = policyFor(pageUrl, mctx);
  const dialogNotes = await dialogs.waitForNotes(b.tabId, pagePolicy, ctx.signal);
  const net = networkLog.summarizeAction(actionId, b.tabId);
  const js = consoleLog.summarize(b.tabId, startedAt, mctx, undefined, pageUrl);
  const opened = (await ctx.tabs?.takeOpened(mctx)) ?? [];
  const tabs = opened.length
    ? `The page opened ${opened.length === 1 ? 'a new tab' : 'new tabs'}, now among your tabs: ${opened.join('; ')}. You are still in ${ctx.tabs!.alias(b.tabId)}; use switch_tab to work in ${opened.length === 1 ? 'it' : 'one'}.`
    : '';
  const shownBriefly = brief ? briefSection(brief, pagePolicy) : '';
  return { confirmNote, dialogNotes, shownBriefly, tabs, net, js };
}

/** The notes an action left, in their usual order. */
export function extrasLines(x: ActionExtras): string[] {
  return [x.confirmNote, ...x.dialogNotes, x.shownBriefly, x.tabs, x.frames, x.net, x.js].filter(Boolean);
}

/** The lines a single call's result puts above the page, in their usual order. */
export function extrasText(x: ActionExtras): string {
  return extrasLines(x).join('\n');
}

/**
 * A mark of the document the tab shows: the same until the tab loads another document. Set on the
 * first call (`create`); '' when the page cannot be read (it is loading, or a test double).
 */
async function documentMark(b: BrowserController, create = true): Promise<string> {
  if (typeof b.documentMark !== 'function') return '';
  return b.documentMark(create).catch(() => '');
}

async function runAction(name: string, args: Record<string, unknown>, ctx: ToolContext, actionId: number, dialog: boolean): Promise<Ran | { declined: string }> {
  const b = ctx.browser;
  switch (name) {
    case 'click':
      return click(b, args, dialog, ctx.signal);
    case 'type':
      return typeText(ctx, args, dialog);
    case 'fill_saved':
      return fillSaved(ctx, args, dialog);
    case 'fill_identity':
      return fillIdentity(ctx, args);
    case 'select_option': {
      b.lastSelected = undefined;
      const msg = await b.select(parseRef(args.ref), String(args.option ?? ''));
      const chosen = b.lastSelected as { value: string; label: string } | undefined;
      return { msg, step: { action: 'select', target: b.lastTarget, value: chosen?.value || undefined, label: chosen?.label ?? String(args.option ?? '') } };
    }
    case 'hover': {
      const msg = await b.hover(parseRef(args.ref));
      return { msg, step: { action: 'hover', target: b.lastTarget } };
    }
    case 'drag':
      return drag(b, args);
    case 'upload_file': {
      const path = String(args.path ?? '');
      const file = isCapturesPath(path) ? getCaptureFile(ctx.clientId, path) : await getFileWithRights(ctx.folderRights, path);
      if (file.size > UPLOAD_LIMIT_BYTES) throw new Error(`${file.name} is too large to upload through the extension (${formatSize(file.size)}; limit 20 MB).`);
      const msg = await b.setFile(parseRef(args.ref), file);
      return { msg, step: { action: 'upload', target: b.lastTarget, value: file.name } };
    }
    case 'press_key':
      await b.pressKey(String(args.key ?? 'Enter'));
      return { msg: `Pressed ${args.key}`, step: { action: 'press', value: String(args.key ?? 'Enter'), dialog } };
    case 'scroll': {
      const dir = String(args.direction ?? 'down').toLowerCase() as 'up' | 'down' | 'left' | 'right';
      const msg = await b.scroll(dir, args.amount != null ? Number(args.amount) : undefined, args.ref != null ? parseRef(args.ref) : undefined);
      return { msg, step: { action: 'scroll', value: dir, amount: Number(/(\d+)px/.exec(msg)?.[1]) || undefined } };
    }
    case 'load_all':
      return loadAllAction(b, args, { actionId, mask: typedSecretMask(ctx), signal: ctx.signal, sites: ctx.sites, client: ctx.clientId });
    case 'navigate': {
      const target = (await b.navigate(String(args.url ?? ''))).replace(/^Navigated to /, '');
      // The address the model asked for is echoed masked; the step keeps it whole so a saved script can go there again.
      const msg = `Navigated to ${shown('url', target, policyFor(target, maskContextOf(ctx)))}`;
      return { msg, step: { action: 'goto', value: target } };
    }
    case 'go_back':
      return { msg: await b.back(), step: { action: 'back' } };
    case 'go_forward':
      return { msg: await b.forward(), step: { action: 'forward' } };
    case 'reload': {
      const hard = parseBool(args.hard, false);
      return { msg: await b.reload(hard), step: { action: 'reload', hard: hard || undefined } };
    }
    default:
      return wait(b, args, ctx.signal);
  }
}

async function click(b: BrowserController, args: Record<string, unknown>, dialog: boolean, signal?: AbortSignal): Promise<Ran> {
  const double = parseBool(args.double, false);
  const clicked = await b.describe(parseRef(args.ref)).catch(() => undefined);
  if (clicked && isIdentitySubmit((await b.tab().catch(() => undefined))?.url, clicked.name)) {
    throw new Error("This button sends an identity-verification request to the user's phone. You cannot press it with click: call fill_identity (it presses it on sites the user pre-approved), or ask the user to press it.");
  }
  if (signal?.aborted) throw new StoppedByUser('Stopped by the user before clicking.');
  const msg = await b.click(parseRef(args.ref), double, signal);
  return { msg, step: { action: 'click', target: b.lastTarget, double, dialog } };
}

async function typeText(ctx: ToolContext, args: Record<string, unknown>, dialog: boolean): Promise<Ran> {
  const b = ctx.browser;
  const text = String(args.text ?? '');
  const refusal = placeholderRefusal(text);
  if (refusal) throw new Error(refusal);
  const submit = parseBool(args.submit, false);
  const clear = parseBool(args.clear, true);
  const msg = await b.type(parseRef(args.ref), text, { clear, submit });
  // A password, code or card number stays out of the action log, reports and exported scripts.
  if (isSecretField(b.lastTarget) && text) {
    ctx.activeSecrets?.add(text);
    sessionActiveSecrets.add(text);
    return {
      msg: msg.replace(JSON.stringify(text.length > 60 ? text.slice(0, 60) + '…' : text), `"${MASK}"`),
      step: { action: 'type', target: b.lastTarget, submit, dialog, secret: true, append: !clear || undefined },
      secretValue: text,
    };
  }
  return { msg, step: { action: 'type', target: b.lastTarget, value: text, submit, dialog, append: !clear || undefined } };
}

async function fillSaved(ctx: ToolContext, args: Record<string, unknown>, dialog: boolean): Promise<Ran | { declined: string }> {
  const b = ctx.browser;
  const ref = parseRef(args.ref);
  const submit = parseBool(args.submit, false);
  // Always resolve from live vault state so locking or idle-expiry stops in-flight fills.
  // The field first: the user is asked for the vault password only for a field that exists, with its site named.
  const info = await b.refOriginInfo(ref);
  if (!info?.ok) throw new Error(info?.error ?? `ref ${ref} not found.`);
  // A delegated run takes its entries from its own context only, never from the global vault, and is never offered an unlock.
  let liveVault: VaultEntry[];
  try {
    liveVault = ctx.delegated ? contextVaultEntries(ctx.vault) : await openVaultEntries(ctx.unattended ? undefined : ctx.unlockVault, info);
  } catch (e) {
    // The question about opening the vault was taken back by a change of the task: a declined call, not a locked vault.
    if (e instanceof UnlockWithdrawn) return { declined: 'The question about opening the vault was withdrawn. Nothing was filled.' };
    throw e;
  }
  const entry = pickSavedEntry(liveVault, String(args.key ?? '').trim(), info);
  const key = entry.key;
  if (entry.kind === 'secret' && (!info.origin || !isAllowedSecretOrigin(info.origin))) {
    throw new Error(`Saved secret "${key}" requires HTTPS (http:// is only allowed for localhost, 127.0.0.1, or [::1]); refused on "${info.origin || '(unknown)'}".`);
  }
  if (entry.kind === 'secret' && info.inputType !== 'password') {
    throw new Error(`Saved secret "${key}" can only be filled into a password field (target is <${info.tag ?? 'unknown'}${info.inputType ? ` type="${info.inputType}"` : ''}>).`);
  }
  if (entry.kind === 'secret' && info.formActionError) throw new Error(info.formActionError);
  await touchVaultActivity();
  // Register secret BEFORE injecting so downstream masking still applies even if injection throws.
  if (entry.kind === 'secret') {
    ctx.activeSecrets?.add(entry.value);
    sessionActiveSecrets.add(entry.value);
  }
  // The user may have locked this workspace while the unlock question or the page lookup was open.
  if (savedInfoLocked(ctx)) return { declined: SAVED_INFO_LOCKED_TEXT };
  if (typeof b.fillSaved === 'function') await b.fillSaved(ref, entry.value, { requirePassword: entry.kind === 'secret', allowedOrigins: entry.origins, submit });
  else await b.type(ref, entry.value, { clear: true, submit });
  if (entry.kind === 'secret') {
    return {
      msg: `Filled saved secret "${entry.key}" into [${ref}] (value hidden)${submit ? ' and pressed Enter' : ''}`,
      step: { action: 'type', target: b.lastTarget, submit, dialog, secret: true, secretKey: entry.key },
      secretValue: entry.value,
    };
  }
  // A login's ID is kept out of run records like its password: the step names the key, replay and export look it up.
  if (isLoginId(entry.key, liveVault ?? [])) {
    return { msg: `Filled saved login ID "${entry.key}" into [${ref}]${submit ? ' and pressed Enter' : ''}`, step: { action: 'type', target: b.lastTarget, submit, dialog, secret: true, secretKey: entry.key } };
  }
  return { msg: `Filled saved snippet "${entry.key}" into [${ref}]${submit ? ' and pressed Enter' : ''}`, step: { action: 'type', target: b.lastTarget, value: entry.value, submit, dialog } };
}

const LOCKED_IDENTITY = 'The vault is locked or empty, so saved identity profiles cannot be used. Tell the user that the identity form needs them.';

async function fillIdentity(ctx: ToolContext, args: Record<string, unknown>): Promise<Ran | { declined: string }> {
  const b = ctx.browser;
  // A delegated run uses profiles only while its own context's vault is open, and never asks to open it.
  const delegated = !!ctx.delegated;
  if (delegated && !ctx.vault) throw new Error(LOCKED_IDENTITY);
  const filled = await runIdentityFill(
    { browser: b, mode: 'agent', profileLabel: args.profile != null ? String(args.profile) : undefined, confirm: ctx.confirmIdentity, unlock: ctx.unattended || delegated ? undefined : ctx.unlockVault, isLocked: () => savedInfoLocked(ctx) },
    {
      ...defaultIdentityDeps,
      ...(delegated ? { loadProfiles: () => (ctx.vault ? defaultIdentityDeps.loadProfiles() : Promise.resolve(null)) } : {}),
      // Also in the run's own set, which masks its reports and exported scripts.
      registerSecrets: (values) => {
        defaultIdentityDeps.registerSecrets(values);
        for (const v of values) ctx.activeSecrets?.add(v);
      },
    },
  );
  if (filled.declined) return { declined: filled.message };
  if (!filled.ok) throw new Error(filled.message);
  // The form often sits in a popup window behind the browser: the user has to see it now.
  // Another workspace running now: its front tab must not be taken from the user; the notification points them here.
  if (runLock.activeCount <= 1) await bringTabToFront(b.tabId);
  return { msg: filled.message, step: { action: 'identity', value: filled.profileLabel } };
}

async function drag(b: BrowserController, args: Record<string, unknown>): Promise<Ran> {
  const fromRef = parseRef(args.from_ref);
  const toRef = args.to_ref != null ? parseRef(args.to_ref) : undefined;
  const dx = args.dx != null ? Number(args.dx) : undefined;
  const dy = args.dy != null ? Number(args.dy) : undefined;
  const hasDelta = (dx !== undefined && Number.isFinite(dx)) || (dy !== undefined && Number.isFinite(dy));
  if (toRef == null && !hasDelta) throw new Error('drag needs either to_ref or numeric dx/dy.');
  const ox = Number.isFinite(dx) ? (dx as number) : 0;
  const oy = Number.isFinite(dy) ? (dy as number) : 0;
  const msg = await b.drag(fromRef, { toRef, dx: ox, dy: oy });
  return { msg, step: { action: 'drag', target: b.lastTarget, ...(b.lastDropTarget ? { toTarget: b.lastDropTarget } : { dx: ox, dy: oy }) } };
}

async function wait(b: BrowserController, args: Record<string, unknown>, signal?: AbortSignal): Promise<Ran> {
  const until = String(args.until_text ?? '').trim();
  const s = Math.min(30, Math.max(0.5, Number(args.seconds) || (until ? 10 : 2)));
  const started = Date.now();
  let msg: string;
  if (until) {
    // Bounded here too, so Stop ends it even where the page check does not watch the run's signal.
    const r = await within(b.waitForText(until, s * 1000), s * 1000, signal);
    const took = r.done ? r.value : null;
    msg = took != null ? `"${until}" appeared after ${took}s` : `Waited ${s}s but "${until}" did not appear on the page`;
  } else {
    await sleep(s * 1000, signal);
    msg = `Waited ${s}s`;
  }
  if (signal?.aborted) throw new StoppedByUser(`Stopped by the user during the wait, after ${Math.round((Date.now() - started) / 100) / 10}s of ${s}s.`);
  return { msg, step: { action: 'wait', value: until || undefined, seconds: s } };
}

/** Starts the brief-text watch for an action; false when the page (or a test double) cannot run it. */
async function startBrief(b: BrowserController): Promise<boolean> {
  if (typeof b.startBrief !== 'function') return false;
  return b.startBrief().then(
    () => true,
    () => false,
  );
}

/** What came and went during the action; null when the document changed (a navigation) or the page cannot be read. */
async function stopBrief(b: BrowserController): Promise<BriefRaw[] | null> {
  return b.stopBrief().catch(() => null);
}

/** Who asks the user before this action: an upload has its own question, asked even with risky-click confirmation off. */
function confirmerFor(name: string, ctx: ToolContext): ToolContext['confirm'] {
  const ask = name === 'upload_file' ? ctx.confirmUpload : undefined;
  return ask ? (what, _kind, host, detail) => ask(what, host, detail) : ctx.confirm;
}

export function safeOrigin(url?: string): string {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}
