import { FatalPageError, isControllableUrl, type BrowserController } from '../browser/actions';
import { TabScope } from '../browser/tabscope';
import { t } from '../i18n';
import { debuggerManager } from '../browser/debugger';
import { diffSnapshot, type SnapshotMemo } from '../browser/delta';
import { consoleLog } from '../browser/console';
import { dialogs } from '../browser/dialogs';
import { networkLog } from '../browser/network';
import { sleep } from '../timers';
import { formatSize, getFile, isImageFile, isProbablyText, listFiles, readTextFile, fileToDataUrl, type FolderSource } from '../files/store';
import type { ToolDef } from '../providers/types';
import { parseBool, parseRef } from './history';
import { normalizeTable, type TableData } from './table';
import { isSecretField, MASK, type Step } from './steps';
import { isRiskyLabel, uploadWhat } from './risky';
import type { WebOptions } from '../web/search';
import { describeWebCall, runWebTool, WEB_TOOL } from '../web/tool';
import { siteRefusal, type SitePolicy } from './sites';

/** What a confirmation asks about: a risky click (or Enter), or a local file going to a page. */
export type ConfirmKind = 'click' | 'upload';

export interface ToolContext {
  /** The tab actions apply to; with `tabs`, the scope's current tab (switch_tab and open_tab change it). */
  browser: BrowserController;
  /** The tabs a chat may use; absent = only `browser`'s tab (automation runs). */
  tabs?: TabScope;
  folders: FolderSource[];
  vision: boolean;
  signal?: AbortSignal;
  /** Last full snapshot of this conversation; lets action results send only what changed. */
  memo?: SnapshotMemo;
  /**
   * Asks the user before a click on a pay/buy/delete/send control, and before any file upload
   * (kind 'upload'); absent in unattended runs.
   */
  confirm?: (what: string, kind: ConfirmKind) => Promise<boolean>;
  /** Settings for the web_search tool; absent = no web search (turned off, or an automation run). */
  web?: WebOptions;
  /** Look only: no clicking, typing or other changes to the page, and navigation stays on the site (AI test suggestions). */
  readOnly?: boolean;
  /** Site limit: pages outside it cannot be opened or acted on, and a run whose page leaves it stops. */
  sites?: SitePolicy;
  /** false: no check_links tool (it requests every link of the page in the background). */
  linkCheck?: boolean;
}

export interface ToolOutput {
  text: string;
  images?: string[];
  error?: boolean;
  /** The run cannot continue (tab closed, page can never be controlled). */
  fatal?: boolean;
  /** Wall time of the tool call. */
  ms?: number;
  /** Data the model presented with present_table, rendered in the UI. */
  table?: TableData;
  /** The browser action that was performed, recorded for replay (Playwright export). */
  step?: Step;
  /** Web pages a web_search call found or read, shown to the user as links. */
  sources?: { title: string; url: string; date?: string }[];
  /** The user said no to this action: the run ends here, whatever the model would do next. */
  declined?: boolean;
  /** Replaces describeCall's label once the action ran (a typed secret is masked). */
  label?: string;
  /** The value typed into a password-like field: kept in memory only, to mask it in what is exported. */
  secretValue?: string;
}

const REF = { type: 'integer', description: 'Element number shown in [brackets] in the latest page snapshot' };
const ACCEPT_DIALOG = {
  type: 'boolean',
  description: 'Answer OK if the page pops up a confirmation dialog (default: Cancel). Only when the user wants to go ahead.',
};

const BROWSER_TOOLS: ToolDef[] = [
  {
    name: 'get_page',
    description: 'Get a fresh snapshot of the current page: URL, title, numbered interactive elements and visible text.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_page_text',
    description: 'Get the full readable text of the page (not just the visible part). Use for summarizing or finding information in long pages.',
    parameters: { type: 'object', properties: { offset: { type: 'integer', description: 'Character offset to continue a long page' } } },
  },
  {
    name: 'click',
    description: 'Click an element (link, button, checkbox, tab, menu item…). The page snapshot after the click is returned.',
    parameters: {
      type: 'object',
      properties: { ref: REF, double: { type: 'boolean', description: 'Double-click instead' }, accept_dialog: ACCEPT_DIALOG },
      required: ['ref'],
    },
  },
  {
    name: 'type',
    description: 'Type text into an input, textarea or editable element. Replaces existing content by default.',
    parameters: {
      type: 'object',
      properties: {
        ref: REF,
        text: { type: 'string', description: 'Text to type' },
        submit: { type: 'boolean', description: 'Press Enter after typing (e.g. to search)' },
        clear: { type: 'boolean', description: 'Clear existing content first (default true)' },
        accept_dialog: ACCEPT_DIALOG,
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: 'select_option',
    description: 'Choose an option in a <select> dropdown (role combobox with options=[…]).',
    parameters: { type: 'object', properties: { ref: REF, option: { type: 'string', description: 'Option text or value' } }, required: ['ref', 'option'] },
  },
  {
    name: 'hover',
    description: 'Move the mouse over an element without clicking (opens hover menus, tooltips, reveals hidden buttons).',
    parameters: { type: 'object', properties: { ref: REF }, required: ['ref'] },
  },
  {
    name: 'press_key',
    description: 'Press a keyboard key or combo on the focused element, e.g. Enter, Tab, Escape, ArrowDown, PageDown, Control+A.',
    parameters: { type: 'object', properties: { key: { type: 'string' }, accept_dialog: ACCEPT_DIALOG }, required: ['key'] },
  },
  {
    name: 'scroll',
    description: 'Scroll the page (or the scrollable element under ref) to reveal more content.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['down', 'up', 'left', 'right'] },
        amount: { type: 'integer', description: 'Pixels (default: most of a screen)' },
        ref: { type: 'integer', description: 'Optional element to scroll inside' },
      },
      required: ['direction'],
    },
  },
  {
    name: 'present_table',
    description:
      'Show data you collected from the page to the user as a table (products with prices, search results, links, any list of items with fields). The user can copy or download it as CSV. Prefer this over writing a long list; call it once with all rows, then summarize in one sentence.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short caption' },
        columns: { type: 'array', items: { type: 'string' }, description: 'Column headers' },
        rows: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'One array of cell values per row, in column order' },
      },
      required: ['columns', 'rows'],
    },
  },
  {
    name: 'check_links',
    description:
      'Check the links on the current page for broken targets (404, 5xx, connection errors) by requesting each one in the background, without leaving the page. Much faster and more reliable than clicking links one by one. Shows the user a table of all checked links and returns the broken ones.',
    parameters: {
      type: 'object',
      properties: {
        same_origin: { type: 'boolean', description: 'Only links on this site (default true)' },
        max: { type: 'integer', description: 'Maximum number of links to check (default 100)' },
      },
    },
  },
  {
    name: 'check_accessibility',
    description:
      'Run a quick accessibility audit of the current page: images without alt text, form fields without labels, buttons/links without a name, generic link text, heading structure, low text contrast, duplicate ids, positive tabindex, iframes without title, missing html lang. Returns counts and examples and shows the user a table.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'inspect_request',
    description:
      'Look at recent network requests of this tab (status, headers, request/response bodies). Use it to explain a failed request (4xx/5xx), check what an API returned, or verify that a form really sent the data. The query matches part of the URL, a method, a status code, or "error" for all failed ones.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Part of the URL, e.g. "/api/coupon"; "error" for failed requests; empty for the newest' } } },
  },
  {
    name: 'navigate',
    description: 'Open a URL in the current tab.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  { name: 'go_back', description: 'Go back to the previous page.', parameters: { type: 'object', properties: {} } },
  {
    name: 'wait',
    description: 'Wait for the page to update (e.g. after a slow load), then return a fresh snapshot. With until_text, returns as soon as that text appears on the page.',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: 'Seconds to wait (default 2; with until_text the maximum, default 10, up to 30)' },
        until_text: { type: 'string', description: 'Stop waiting as soon as this text is visible on the page' },
      },
    },
  },
];

const SCREENSHOT_TOOL: ToolDef = {
  name: 'screenshot',
  description: 'Take a screenshot of the visible part of the page. Use when the text snapshot is not enough (images, charts, layout).',
  parameters: { type: 'object', properties: {} },
};

const FILE_TOOLS: ToolDef[] = [
  {
    name: 'list_files',
    description: "List files in the user's connected local folders. Paths look like \"FolderName/sub/file.txt\". Empty path lists the folders.",
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder path (default: all folders)' } } },
  },
  {
    name: 'read_file',
    description: "Read a text file (or view an image) from the user's connected local folders.",
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'e.g. "FolderName/notes/todo.md"' },
        offset: { type: 'integer', description: 'Character offset for long files' },
      },
      required: ['path'],
    },
  },
];

const UPLOAD_TOOL: ToolDef = {
  name: 'upload_file',
  description:
    "Choose a file from the user's connected local folders in a file input on the page (role file-input, or the upload button next to it), as if picked in the file dialog. Use list_files to find the path. Submit the form afterwards if needed.",
  parameters: {
    type: 'object',
    properties: { ref: REF, path: { type: 'string', description: 'e.g. "FolderName/images/photo.png"' } },
    required: ['ref', 'path'],
  },
};

const TAB_TOOLS: ToolDef[] = [
  {
    name: 'list_tabs',
    description: 'List the tabs the user gave you to work in (T1, T2…) with title and URL. These are the only tabs you can use.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'switch_tab',
    description: 'Work in another of your tabs (T1, T2… from list_tabs). Later actions apply to that tab; what the user sees is not changed. Returns its page snapshot.',
    parameters: { type: 'object', properties: { tab: { type: 'string', description: 'e.g. "T2"' } }, required: ['tab'] },
  },
  {
    name: 'open_tab',
    description:
      'Open a URL in a new background tab, which becomes one of your tabs and the one you work in. Only when the current page must stay open (comparing pages, the user asks for a new tab); otherwise use navigate.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
];

/** The tools of a look-only run: reading and moving around, nothing that changes the page or reaches beyond it. */
const READ_ONLY = new Set(['get_page', 'get_page_text', 'scroll', 'navigate', 'go_back', 'wait', 'screenshot', 'check_accessibility', 'inspect_request', 'list_tabs']);

export function getToolDefs(ctx: Pick<ToolContext, 'folders' | 'vision' | 'web' | 'tabs' | 'readOnly' | 'sites' | 'linkCheck'>): ToolDef[] {
  const all = allToolDefs(ctx);
  return ctx.readOnly ? all.filter((d) => READ_ONLY.has(d.name)) : all;
}

function allToolDefs(ctx: Pick<ToolContext, 'folders' | 'vision' | 'web' | 'tabs' | 'sites' | 'linkCheck'>): ToolDef[] {
  return [
    ...BROWSER_TOOLS.filter((d) => d.name !== 'check_links' || ctx.linkCheck !== false),
    ...(ctx.tabs ? TAB_TOOLS : []),
    ...(ctx.web && !ctx.sites ? [WEB_TOOL] : []),
    ...(ctx.vision ? [SCREENSHOT_TOOL] : []),
    ...(ctx.folders.length ? [...FILE_TOOLS, UPLOAD_TOOL] : []),
  ];
}

export function describeCall(name: string, args: Record<string, unknown>): string {
  const label = describeAction(name, args);
  return parseBool(args.accept_dialog, false) ? `${label} · ${t('확인창 OK', 'dialog OK')}` : label;
}

function describeAction(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'click':
      return t(`클릭 [${args.ref}]`, `Click [${args.ref}]`);
    case 'type':
      return `${t('입력', 'Type')} [${args.ref}] "${String(args.text ?? '').slice(0, 40)}"${parseBool(args.submit, false) ? ' ⏎' : ''}`;
    case 'select_option':
      return `${t('선택', 'Select')} [${args.ref}] "${args.option}"`;
    case 'hover':
      return `${t('호버', 'Hover')} [${args.ref}]`;
    case 'press_key':
      return `${t('키', 'Key')} ${args.key}`;
    case 'scroll':
      return `${t('스크롤', 'Scroll')} ${args.direction ?? 'down'}`;
    case 'navigate':
      return `${t('이동', 'Go to')} ${args.url}`;
    case 'go_back':
      return t('뒤로 가기', 'Back');
    case 'get_page':
      return t('페이지 읽기', 'Read page');
    case 'get_page_text':
      return t('전체 텍스트 읽기', 'Read full text');
    case 'inspect_request':
      return `${t('요청 확인', 'Inspect request')} ${args.query ?? ''}`;
    case 'present_table':
      return t('표로 정리', 'Table');
    case 'check_links':
      return t('링크 점검', 'Check links');
    case 'check_accessibility':
      return t('접근성 점검', 'Accessibility check');
    case 'screenshot':
      return t('스크린샷', 'Screenshot');
    case 'wait':
      return args.until_text
        ? t(`대기 "${String(args.until_text).slice(0, 30)}" 나올 때까지 (최대 ${args.seconds ?? 10}초)`, `Wait for "${String(args.until_text).slice(0, 30)}" (up to ${args.seconds ?? 10}s)`)
        : t(`대기 ${args.seconds ?? 2}초`, `Wait ${args.seconds ?? 2}s`);
    case 'list_files':
      return `${t('파일 목록', 'List files')} ${args.path ?? ''}`;
    case 'read_file':
      return `${t('파일 읽기', 'Read file')} ${args.path}`;
    case 'upload_file':
      return `${t('파일 올리기', 'Upload file')} [${args.ref}] ${args.path}`;
    case 'web_search':
      return describeWebCall(args, t);
    case 'list_tabs':
      return t('탭 목록', 'List tabs');
    case 'switch_tab':
      return `${t('탭 전환', 'Switch tab')} ${args.tab ?? ''}`;
    case 'open_tab':
      return `${t('새 탭 열기', 'Open tab')} ${args.url ?? ''}`;
    default:
      return name;
  }
}

const ACTIONS = new Set(['click', 'type', 'select_option', 'hover', 'press_key', 'scroll', 'navigate', 'go_back', 'wait', 'upload_file']);

export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const t0 = Date.now();
  const out = await executeToolInner(name, args, ctx);
  out.ms = Date.now() - t0;
  return out;
}

async function executeToolInner(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  // Enforced here, not only by leaving the tools out: a model may call a tool it was not given.
  if (ctx.readOnly && !READ_ONLY.has(name)) return { text: `"${name}" is not available here: this run may only look at the page, not change it.`, error: true };
  if (name === 'check_links' && ctx.linkCheck === false) return { text: 'check_links is turned off (Settings). Look at the links in the page snapshot instead.', error: true };
  if (name === 'web_search' && ctx.sites) return { text: 'Web search is off while the site limit is on: it would read pages of other sites.', error: true };
  if (name === 'list_tabs' || name === 'switch_tab' || name === 'open_tab') return tabTool(name, args, ctx);
  const b = ctx.browser;
  try {
    if (name === 'get_page') return withPage(ctx, '', false);
    if (name === 'get_page_text') {
      const offset = Number(args.offset) || 0;
      const r = await b.fullText(offset);
      const end = offset + r.text.length;
      return { text: `Page text (${offset}-${end} of ${r.total} chars${end < r.total ? `; call again with offset=${end} for more` : ''}):\n${r.text}` };
    }
    if (name === 'screenshot') return { text: 'Screenshot attached.', images: [await b.screenshot()] };
    if (name === 'present_table') {
      const table = normalizeTable(args);
      if (!table.rows.length) return { text: 'present_table needs at least one row (rows: array of arrays of cell texts, columns: array of headers).', error: true };
      return {
        text: `A table "${table.title ?? ''}" with ${table.rows.length} rows and the columns [${table.columns.join(', ')}] is now shown to the user. Do not repeat the rows; add at most a one-sentence summary.`,
        table,
      };
    }
    if (name === 'check_links') return checkLinks(ctx, parseBool(args.same_origin, true), Math.min(300, Math.max(1, Number(args.max) || 100)));
    if (name === 'check_accessibility') {
      const r = await b.accessibilityAudit();
      const total = Object.values(r.counts).reduce((a, n) => a + n, 0);
      const lines = [
        `Accessibility audit: ${total} issue${total === 1 ? '' : 's'} (${Object.entries(r.counts)
          .map(([k, n]) => `${k}: ${n}`)
          .join(', ') || 'none'}). lang="${r.lang || '(missing)'}", ${r.checkedText} text elements checked for contrast.`,
        `Headings: ${r.headings.join(' | ') || '(none)'}`,
        ...r.issues.slice(0, 25).map((i) => `- [${i.type}] ${i.element} — ${i.detail}`),
      ];
      if (r.issues.length > 25) lines.push(`(+${r.issues.length - 25} more in the table)`);
      lines.push('The contrast check is an approximation (nearest solid background); treat it as "possible".');
      return {
        text: lines.join('\n'),
        table: r.issues.length ? { title: t('접근성 점검', 'Accessibility check'), columns: ['type', 'element', 'detail'], rows: r.issues.map((i) => [i.type, i.element, i.detail]) } : undefined,
      };
    }
    if (name === 'inspect_request') {
      const found = networkLog.find(b.tabId, String(args.query ?? ''));
      if (!found.length) return { text: 'No matching requests recorded for this tab (the network log only covers actions made while this panel was open).' };
      return { text: found.map((e) => networkLog.describe(e)).join('\n\n---\n\n') };
    }
    if (name === 'list_files') {
      const entries = await listFiles(ctx.folders, String(args.path ?? ''));
      if (!entries.length) return { text: 'No files.' };
      return { text: entries.map((e) => (e.kind === 'dir' ? `${e.path}/` : `${e.path} (${formatSize(e.size)})`)).join('\n') };
    }
    if (name === 'read_file') {
      const path = String(args.path ?? '');
      const file = await getFile(ctx.folders, path);
      if (isImageFile(file.name)) {
        if (!ctx.vision) return { text: `${path} is an image; this model has no vision enabled.`, error: true };
        return { text: `Image ${path} attached.`, images: [await fileToDataUrl(file)] };
      }
      if (!(await isProbablyText(file))) return { text: `${path} is a binary file (${formatSize(file.size)}); cannot read it as text.`, error: true };
      const r = await readTextFile(file, Number(args.offset) || 0);
      return {
        text: `File ${path} (${r.total != null ? `${r.total} chars` : formatSize(file.size)}${r.more ? `, showing from ${Number(args.offset) || 0}; call again with offset=${r.nextOffset} for more` : ''}):\n${r.text}`,
      };
    }
    if (name === 'web_search') {
      if (!ctx.web) return { text: 'Web search is turned off (Settings → Web search). Answer from the page, or use navigate to open a search site.', error: true };
      return await runWebTool(args, { ...ctx.web, signal: ctx.signal });
    }
    if (!ACTIONS.has(name)) return { text: `Unknown tool "${name}".`, error: true };

    // Dialogs and the network log need the debugger from the first action on, not
    // only once a click or keystroke happens to attach it. Best effort: navigate
    // must still work from a page that can't be attached (new tab page).
    await debuggerManager.attach(b.tabId).catch(() => {});
    if (ctx.readOnly && name === 'navigate') {
      const here = safeOrigin((await b.tab()).url);
      if (!here || safeOrigin(String(args.url ?? '')) !== here) return { text: 'This run may only open pages of the current site.', error: true };
    }
    if (ctx.sites) {
      const refused = await siteLimitRefusal(name, args, b, ctx.sites);
      if (refused) return { text: refused, error: true };
    }
    if (ctx.confirm) {
      const risky = await riskyAction(name, args, b);
      if (risky && !(await ctx.confirm(risky.what, risky.kind))) {
        return { text: `The user declined "${risky.what}". The run was stopped; nothing was done.`, error: true, declined: true };
      }
    }
    const label = describeCall(name, args);
    const actionId = networkLog.beginAction(label, b.tabId);
    const startedAt = Date.now();
    consoleLog.setAction(label);
    const dialog = parseBool(args.accept_dialog, false);
    dialogs.setAccept(b.tabId, dialog);
    let msg: string;
    let step: Step | undefined;
    let secret = false;
    b.lastTarget = undefined;
    try {
      switch (name) {
        case 'click': {
          const double = parseBool(args.double, false);
          msg = await b.click(parseRef(args.ref), double);
          step = { action: 'click', target: b.lastTarget, double, dialog };
          break;
        }
        case 'type': {
          const text = String(args.text ?? '');
          const submit = parseBool(args.submit, false);
          const clear = parseBool(args.clear, true);
          msg = await b.type(parseRef(args.ref), text, { clear, submit });
          // A password, code or card number stays out of the action log, reports and exported scripts.
          if (isSecretField(b.lastTarget) && text) {
            secret = true;
            msg = msg.replace(JSON.stringify(text.length > 60 ? text.slice(0, 60) + '…' : text), `"${MASK}"`);
            step = { action: 'type', target: b.lastTarget, submit, dialog, secret: true, append: !clear || undefined };
          } else step = { action: 'type', target: b.lastTarget, value: text, submit, dialog, append: !clear || undefined };
          break;
        }
        case 'select_option': {
          b.lastSelected = undefined;
          msg = await b.select(parseRef(args.ref), String(args.option ?? ''));
          const chosen = b.lastSelected as { value: string; label: string } | undefined;
          step = { action: 'select', target: b.lastTarget, value: chosen?.value || undefined, label: chosen?.label ?? String(args.option ?? '') };
          break;
        }
        case 'hover':
          msg = await b.hover(parseRef(args.ref));
          step = { action: 'hover', target: b.lastTarget };
          break;
        case 'upload_file': {
          const file = await getFile(ctx.folders, String(args.path ?? ''));
          if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is too large to upload through the extension (${formatSize(file.size)}; limit 20 MB).`);
          msg = await b.setFile(parseRef(args.ref), file);
          step = { action: 'upload', target: b.lastTarget, value: file.name };
          break;
        }
        case 'press_key':
          await b.pressKey(String(args.key ?? 'Enter'));
          msg = `Pressed ${args.key}`;
          step = { action: 'press', value: String(args.key ?? 'Enter'), dialog };
          break;
        case 'scroll': {
          const dir = String(args.direction ?? 'down').toLowerCase() as 'up' | 'down' | 'left' | 'right';
          msg = await b.scroll(dir, args.amount != null ? Number(args.amount) : undefined, args.ref != null ? parseRef(args.ref) : undefined);
          step = { action: 'scroll', value: dir, amount: Number(/(\d+)px/.exec(msg)?.[1]) || undefined };
          break;
        }
        case 'navigate':
          msg = await b.navigate(String(args.url ?? ''));
          step = { action: 'goto', value: msg.replace(/^Navigated to /, '') };
          break;
        case 'go_back':
          msg = await b.back();
          step = { action: 'back' };
          break;
        default: {
          const until = String(args.until_text ?? '').trim();
          const s = Math.min(30, Math.max(0.5, Number(args.seconds) || (until ? 10 : 2)));
          if (until) {
            const took = await b.waitForText(until, s * 1000);
            msg = took != null ? `"${until}" appeared after ${took}s` : `Waited ${s}s but "${until}" did not appear on the page`;
          } else {
            await sleep(s * 1000, ctx.signal);
            msg = `Waited ${s}s`;
          }
          step = { action: 'wait', value: until || undefined, seconds: s };
        }
      }
      await b.settle();
    } finally {
      networkLog.endAction(actionId);
      consoleLog.setAction(undefined);
      dialogs.setAccept(b.tabId, false);
    }
    if (ctx.sites) {
      const left = await leftSites(b, ctx.sites, name === 'go_back');
      if (left) return { text: left, error: true, fatal: true, step };
    }
    const notes = dialogs.takeNotes(b.tabId);
    const net = networkLog.summarizeAction(actionId, b.tabId);
    const js = consoleLog.summarize(b.tabId, startedAt);
    const out = await withPage(ctx, msg + (notes.length ? `\n${notes.join('\n')}` : '') + (net ? `\n${net}` : '') + (js ? `\n${js}` : ''), true);
    return { ...out, step, ...(secret ? { label: describeCall(name, { ...args, text: MASK }), secretValue: String(args.text ?? '') } : {}) };
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true, fatal: e instanceof FatalPageError };
  }
}

/** Why the site limit refuses this action before it runs, or undefined. */
async function siteLimitRefusal(name: string, args: Record<string, unknown>, b: BrowserController, sites: SitePolicy): Promise<string | undefined> {
  if (name === 'navigate') {
    const why = siteRefusal(String(args.url ?? ''), sites);
    return why && `Not opened: ${why} Only the allowed sites can be opened; tell the user if the task needs another one.`;
  }
  // On a page outside the limit (where the chat started, say) the AI may only look, or navigate away.
  const tab = await b.tab();
  const here = tab.url || tab.pendingUrl || '';
  const hereWhy = here ? siteRefusal(here, sites) : undefined;
  if (hereWhy) return `"${name}" is not allowed on this page: ${hereWhy} You can read it, or use navigate to open an allowed site.`;
  if (name === 'click') {
    const to = await b.navTarget(parseRef(args.ref));
    const why = /^https?:/i.test(to) ? siteRefusal(to, sites) : undefined;
    if (why) return `Not clicked: [${args.ref}] leads to ${to}, and ${why} Only the allowed sites can be opened.`;
  }
  return undefined;
}

/**
 * After an action: a redirect, a script or a form can still take the page off the allowed sites.
 * The page is sent back once and the run stops, so the AI does not keep working there.
 */
async function leftSites(b: BrowserController, sites: SitePolicy, wentBack: boolean): Promise<string | undefined> {
  const tab = await b.tab().catch(() => null);
  const url = tab?.pendingUrl || tab?.url || '';
  const why = url && siteRefusal(url, sites);
  if (!why) return undefined;
  // go_back that left the sites is undone by going forward, anything else by going back.
  const undo = wentBack ? chrome.tabs.goForward(b.tabId).then(() => b.settle()) : b.back();
  const back = await undo.then(
    () => (wentBack ? ' and went forward again' : ' and went back'),
    () => '',
  );
  return `Stopped: the page went to ${url}, outside the allowed sites (${why.replace(/\.$/, '')})${back}. The run ends here; tell the user what happened.`;
}

function safeOrigin(url?: string) {
  try {
    const u = new URL(url ?? '');
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}

/**
 * The control a pay/buy/delete/send action would trigger, when the user should say yes first:
 * a click on such a button, or submitting a form whose button or action is one (Enter, type with submit).
 */
async function riskyAction(name: string, args: Record<string, unknown>, b: BrowserController): Promise<{ what: string; kind: ConfirmKind } | undefined> {
  if (name === 'click') {
    const el = await b.describe(parseRef(args.ref));
    return el && isRiskyLabel(el.name, el.hint) ? { what: el.name || el.hint || `[${args.ref}]`, kind: 'click' } : undefined;
  }
  const enter = name === 'press_key' && /^(?:enter|numpadenter|return)$/i.test(String(args.key ?? '').trim());
  if (enter || (name === 'type' && parseBool(args.submit, false))) {
    const label = await b.submitLabel(enter ? 0 : parseRef(args.ref));
    return label && isRiskyLabel(label) ? { what: `${label.split(' · ')[0]} (Enter)`, kind: 'click' } : undefined;
  }
  // A page's text can talk the model into handing it a local file: every upload is asked about.
  if (name === 'upload_file') return { what: uploadWhat(String(args.path ?? ''), (await b.tab().catch(() => undefined))?.url), kind: 'upload' };
  return undefined;
}

/** list_tabs / switch_tab / open_tab. Only tabs of the chat's scope can be reached: the check is here, not in the prompt. */
async function tabTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const scope = ctx.tabs;
  if (!scope) return { text: 'Only the current tab is available here.', error: true };
  try {
    if (name === 'list_tabs') {
      const tabs = await scope.list();
      return { text: `Your tabs (the only ones you can use):\n${TabScope.describe(tabs)}` };
    }
    let step: Step;
    let prefix: string;
    if (name === 'switch_tab') {
      const id = scope.resolve(args.tab);
      const tabs = await scope.list();
      if (id == null || !tabs.some((x) => x.id === id)) {
        return {
          text: `"${String(args.tab ?? '')}" is not one of your tabs. You can only use: ${tabs.map((x) => x.alias).join(', ')}. Other tabs, including the one the user is looking at, are off limits.`,
          error: true,
        };
      }
      scope.switchTo(id);
      step = { action: 'tab', value: scope.alias(id), url: tabs.find((x) => x.id === id)?.url };
      prefix = `Now working in ${scope.alias(id)}.`;
    } else {
      const url = String(args.url ?? '').trim();
      if (!url) return { text: 'open_tab needs a url.', error: true };
      const why = ctx.sites && siteRefusal(url, ctx.sites);
      if (why) return { text: `Not opened: ${why} Only the allowed sites can be opened.`, error: true };
      const id = await scope.open(url);
      step = { action: 'tab', value: scope.alias(id), url: (await chrome.tabs.get(id).catch(() => null))?.url ?? url, opened: true };
      prefix = `Opened ${scope.alias(id)} and working in it now.`;
    }
    ctx.browser = scope.browser();
    const tab = await ctx.browser.tab();
    if (!isControllableUrl(tab.url)) return { text: `${prefix} It shows ${tab.url || 'an empty page'}, which cannot be controlled; use navigate to open a web page.`, step };
    return { ...(await withPage(ctx, prefix, false)), step };
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true };
  }
}

interface LinkResult {
  href: string;
  text: string;
  status: number | string;
  finalUrl?: string;
  ms: number;
  ok: boolean;
}

/** follow false (site limit): a redirect is reported, not followed, since its target may be another site. */
async function probeLink(url: string, signal?: AbortSignal, follow = true): Promise<Omit<LinkResult, 'href' | 'text'>> {
  const t0 = Date.now();
  const attempt = async (method: 'HEAD' | 'GET') => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(url, { method, redirect: follow ? 'follow' : 'manual', credentials: 'include', signal: ctrl.signal, cache: 'no-store' });
      if (method === 'GET') await res.body?.cancel().catch(() => {});
      return res;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
  try {
    let res = await attempt('HEAD');
    if (res.type === 'opaqueredirect') return { status: 'redirect (not followed)', ms: Date.now() - t0, ok: true };
    if (res.status === 405 || res.status === 501 || res.status === 403 || res.status === 400) res = await attempt('GET');
    if (res.type === 'opaqueredirect') return { status: 'redirect (not followed)', ms: Date.now() - t0, ok: true };
    return { status: res.status, finalUrl: res.url !== url ? res.url : undefined, ms: Date.now() - t0, ok: res.ok };
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'timeout' : (e as Error).message;
    return { status: `ERR ${msg}`.slice(0, 60), ms: Date.now() - t0, ok: false };
  }
}

async function checkLinks(ctx: ToolContext, sameOrigin: boolean, max: number): Promise<ToolOutput> {
  const { origin, links } = await ctx.browser.links();
  const inLimit = ctx.sites ? links.filter((l) => !siteRefusal(l.href, ctx.sites!)) : links;
  const candidates = sameOrigin ? inLimit.filter((l) => l.href.startsWith(origin + '/') || l.href === origin) : inLimit;
  const chosen = candidates.slice(0, max);
  if (!chosen.length) return { text: `No ${sameOrigin ? 'same-site ' : ''}links found on this page (${links.length} links in total).` };
  const notes: string[] = [];
  if (inLimit.length < links.length) notes.push(`${links.length - inLimit.length} links outside the allowed sites skipped`);
  if (inLimit.length > candidates.length) notes.push(`${inLimit.length - candidates.length} external links skipped; same_origin=false checks them too`);
  if (candidates.length > chosen.length) notes.push(`${candidates.length - chosen.length} more not checked (raise max)`);
  const results: LinkResult[] = new Array(chosen.length);
  let next = 0;
  const worker = async () => {
    while (next < chosen.length && !ctx.signal?.aborted) {
      const i = next++;
      results[i] = { ...chosen[i], ...(await probeLink(chosen[i].href, ctx.signal, !ctx.sites)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, chosen.length) }, worker));
  const done = results.filter(Boolean);
  const broken = done.filter((r) => !r.ok);
  const suspicious = broken.filter((r) => r.status === 403 || r.status === 429 || r.status === 401);
  const lines = [
    `Checked ${done.length} ${sameOrigin ? 'same-site ' : ''}links${notes.length ? ` (${notes.join('; ')})` : ''}: ${broken.length} broken.`,
    ...broken.slice(0, 30).map((r) => `- ${r.status} ${r.href}${r.text ? ` ("${r.text}")` : ''}`),
  ];
  if (broken.length > 30) lines.push(`(+${broken.length - 30} more in the table)`);
  if (suspicious.length) lines.push('401/403/429 can be bot protection or a login requirement rather than a broken link; open one to verify.');
  return {
    text: lines.join('\n'),
    table: {
      title: t('링크 점검', 'Link check'),
      columns: ['status', 'text', 'url', 'ms'],
      rows: done.sort((a, b) => Number(a.ok) - Number(b.ok)).map((r) => [String(r.status), r.text, r.href + (r.finalUrl ? ` → ${r.finalUrl}` : ''), String(r.ms)]),
    },
  };
}

/** The page after a tool call: a full snapshot, or (after an action, when allowed) only the lines that changed since the last full one. */
async function withPage(ctx: ToolContext, prefix: string, allowDelta: boolean): Promise<ToolOutput> {
  const snap = await ctx.browser.snapshotText();
  const images = ctx.vision ? [await ctx.browser.screenshot().catch(() => '')].filter(Boolean) : undefined;
  const memo = ctx.memo;
  const delta = allowDelta && memo?.text && memo.tabId === ctx.browser.tabId ? diffSnapshot(memo.text, snap) : null;
  if (!delta && memo) {
    memo.tabId = ctx.browser.tabId;
    memo.text = snap;
  }
  return { text: (prefix ? prefix + '\n\n' : '') + (delta ?? snap), images };
}
