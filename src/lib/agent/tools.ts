import type { BrowserController } from '../browser/actions';
import { dialogs } from '../browser/dialogs';
import { networkLog } from '../browser/network';
import { sleep } from '../timers';
import { formatSize, getFile, isImageFile, isProbablyText, listFiles, readTextFile, fileToDataUrl, type FolderSource } from '../files/store';
import type { ToolDef } from '../providers/types';
import { parseBool, parseRef } from './history';

export interface ToolContext {
  browser: BrowserController;
  folders: FolderSource[];
  vision: boolean;
}

export interface ToolOutput {
  text: string;
  images?: string[];
  error?: boolean;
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
    name: 'navigate',
    description: 'Open a URL in the current tab.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  { name: 'go_back', description: 'Go back to the previous page.', parameters: { type: 'object', properties: {} } },
  {
    name: 'wait',
    description: 'Wait for the page to update (e.g. after a slow load), then return a fresh snapshot.',
    parameters: { type: 'object', properties: { seconds: { type: 'number', description: '1-10' } } },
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

export function getToolDefs(ctx: Pick<ToolContext, 'folders' | 'vision'>): ToolDef[] {
  return [...BROWSER_TOOLS, ...(ctx.vision ? [SCREENSHOT_TOOL] : []), ...(ctx.folders.length ? FILE_TOOLS : [])];
}

export function describeCall(name: string, args: Record<string, unknown>): string {
  const label = describeAction(name, args);
  return parseBool(args.accept_dialog, false) ? `${label} · 확인창 OK` : label;
}

function describeAction(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'click':
      return `클릭 [${args.ref}]`;
    case 'type':
      return `입력 [${args.ref}] "${String(args.text ?? '').slice(0, 40)}"${parseBool(args.submit, false) ? ' ⏎' : ''}`;
    case 'select_option':
      return `선택 [${args.ref}] "${args.option}"`;
    case 'press_key':
      return `키 ${args.key}`;
    case 'scroll':
      return `스크롤 ${args.direction ?? 'down'}`;
    case 'navigate':
      return `이동 ${args.url}`;
    case 'go_back':
      return '뒤로 가기';
    case 'get_page':
      return '페이지 읽기';
    case 'get_page_text':
      return '전체 텍스트 읽기';
    case 'screenshot':
      return '스크린샷';
    case 'wait':
      return `대기 ${args.seconds ?? 2}초`;
    case 'list_files':
      return `파일 목록 ${args.path ?? ''}`;
    case 'read_file':
      return `파일 읽기 ${args.path}`;
    default:
      return name;
  }
}

const ACTIONS = new Set(['click', 'type', 'select_option', 'press_key', 'scroll', 'navigate', 'go_back', 'wait']);

export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const b = ctx.browser;
  try {
    if (name === 'get_page') return withPage(ctx, '');
    if (name === 'get_page_text') {
      const offset = Number(args.offset) || 0;
      const r = await b.fullText(offset);
      const end = offset + r.text.length;
      return { text: `Page text (${offset}-${end} of ${r.total} chars${end < r.total ? `; call again with offset=${end} for more` : ''}):\n${r.text}` };
    }
    if (name === 'screenshot') return { text: 'Screenshot attached.', images: [await b.screenshot()] };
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
        text: `File ${path} (${r.total} chars${r.more ? `, showing from ${Number(args.offset) || 0}; call again with offset=${r.nextOffset} for more` : ''}):\n${r.text}`,
      };
    }
    if (!ACTIONS.has(name)) return { text: `Unknown tool "${name}".`, error: true };

    const actionId = networkLog.beginAction(describeCall(name, args));
    dialogs.setAccept(b.tabId, parseBool(args.accept_dialog, false));
    let msg: string;
    try {
      switch (name) {
        case 'click':
          msg = await b.click(parseRef(args.ref), parseBool(args.double, false));
          break;
        case 'type':
          msg = await b.type(parseRef(args.ref), String(args.text ?? ''), {
            clear: parseBool(args.clear, true),
            submit: parseBool(args.submit, false),
          });
          break;
        case 'select_option':
          msg = await b.select(parseRef(args.ref), String(args.option ?? ''));
          break;
        case 'press_key':
          await b.pressKey(String(args.key ?? 'Enter'));
          msg = `Pressed ${args.key}`;
          break;
        case 'scroll': {
          const dir = String(args.direction ?? 'down').toLowerCase() as 'up' | 'down' | 'left' | 'right';
          msg = await b.scroll(dir, args.amount != null ? Number(args.amount) : undefined, args.ref != null ? parseRef(args.ref) : undefined);
          break;
        }
        case 'navigate':
          msg = await b.navigate(String(args.url ?? ''));
          break;
        case 'go_back':
          msg = await b.back();
          break;
        default: {
          const s = Math.min(10, Math.max(0.5, Number(args.seconds) || 2));
          await sleep(s * 1000);
          msg = `Waited ${s}s`;
        }
      }
      await b.settle();
    } finally {
      networkLog.endAction(actionId);
      dialogs.setAccept(b.tabId, false);
    }
    const notes = dialogs.takeNotes(b.tabId);
    const net = networkLog.summarizeAction(actionId);
    return withPage(ctx, msg + (notes.length ? `\n${notes.join('\n')}` : '') + (net ? `\n${net}` : ''));
  } catch (e) {
    return { text: `Error: ${(e as Error).message}`, error: true };
  }
}

async function withPage(ctx: ToolContext, prefix: string): Promise<ToolOutput> {
  const snap = await ctx.browser.snapshotText();
  const images = ctx.vision ? [await ctx.browser.screenshot().catch(() => '')].filter(Boolean) : undefined;
  return { text: (prefix ? prefix + '\n\n' : '') + snap, images };
}
