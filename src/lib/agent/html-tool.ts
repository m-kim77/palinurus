/**
 * get_html: the HTML of chosen elements, several at once, inside one budget set by the detail level.
 * Read-only and sends no request: the page's own DOM is read through refs from the snapshot or find.
 */
import type { BrowserController } from '../browser/actions';
import { DETAIL_LIMITS, type PageDetail } from '../read/detail';
import { fitHtml, shareBudget } from '../read/html-render';
import { maskHtmlTree, type HtmlItem } from '../read/html-tree';
import { GET_HTML, getHtmlArgs } from '../read/limits';
import { policyFor } from '../mask';
import type { ToolOutput } from './tools';

export interface HtmlToolContext {
  detail: PageDetail;
  /** Sites the user opened up: their credential-like values are shown. */
  rawSites: string[];
  mask?: (s: string) => string;
}

type FoundItem = Extract<HtmlItem, { status: 'ok' }>;

const MISSING_NOTE = 'Not on the page any more (call get_page or find for fresh refs):';
const MASKED_NOTE =
  'Values that look like credentials (hidden and password inputs, token/csrf/session/key names, the same names inside scripts and addresses, and token-shaped strings) are hidden as ••••; the user can show them for this site in Settings → Developer → "Sites whose requests the AI sees unmasked".';

/** The line above an element's HTML: which ref, how far up, its tag and its length on the page. */
function blockHeader(item: FoundItem, upAsked: number, shortened: boolean, depthShown: number): string {
  const up = upAsked ? ` up ${item.up} →` : '';
  const short = item.up < upAsked ? ` (only ${item.up} level${item.up === 1 ? '' : 's'} up: no parent above)` : '';
  const left = shortened ? `, shortened (shown to depth ${depthShown}); ask for [${item.ref}] alone or with a larger max_chars for more` : '';
  return `[${item.ref}]${up} <${item.tag}> — ${item.outer} chars${left}${short}`;
}

/** Stands in for an element that does not fit even at depth 0 in what is left of the budget. */
const notShown = (item: FoundItem) => `[${item.ref}] <${item.tag}> — ${item.outer} chars, not shown: no room left; ask for [${item.ref}] alone\n`;

/** The blocks that fit in `total` characters in order, and the refs of those left out. */
function withinTotal(blocks: string[], found: FoundItem[], total: number): { shown: string[]; dropped: number[] } {
  const shown: string[] = [];
  const dropped: number[] = [];
  let used = 0;
  blocks.forEach((b, i) => {
    if (used + b.length <= total) {
      shown.push(b);
      used += b.length;
    } else dropped.push(found[i].ref);
  });
  return { shown, dropped };
}

function notes(items: HtmlItem[], extraRefs: number, masked: boolean): string[] {
  const missing = items.filter((i) => i.status === 'missing').map((i) => `[${i.ref}]`);
  const same = new Map<number, number[]>();
  for (const i of items) if (i.status === 'same') same.set(i.as, [...(same.get(i.as) ?? []), i.ref]);
  return [
    missing.length ? `${MISSING_NOTE} ${missing.join(', ')}` : '',
    ...[...same].map(([as, refs]) => `Same element as [${as}], shown once: ${refs.map((r) => `[${r}]`).join(', ')}`),
    extraRefs ? `Only the first ${GET_HTML.refsMax} refs are shown; ask for the other ${extraRefs} in another call.` : '',
    masked ? MASKED_NOTE : '',
  ].filter(Boolean);
}

export async function getHtmlTool(b: BrowserController, args: Record<string, unknown>, ctx: HtmlToolContext): Promise<ToolOutput> {
  const a = getHtmlArgs(args, DETAIL_LIMITS[ctx.detail].htmlBudget);
  if (!a.refs.length) return { text: 'get_html needs refs: an array of 1–30 element numbers from the latest get_page or find, e.g. {"refs": [12, 15]}.', error: true };
  const items = await b.collectHtml(a.refs, a.up, a.depth);
  const found = items.filter((i): i is FoundItem => i.status === 'ok');
  if (!found.length) return { text: `None of ${a.refs.map((r) => `[${r}]`).join(', ')} is on the page any more. Call get_page or find for fresh refs.`, error: true };
  let maskedAny = false;
  const trees = found.map((item) => {
    const m = maskHtmlTree(item.node, { reveal: policyFor(item.docUrl, { rawSites: ctx.rawSites }).raw, mask: ctx.mask });
    maskedAny ||= m.masked;
    return m.node;
  });
  const blocks = shareBudget(
    a.maxChars,
    found.map((item, i) => (budget: number) => {
      const probe = blockHeader(item, a.up, true, a.depth);
      const fit = fitHtml(trees[i], a.depth, Math.max(0, budget - probe.length - 2));
      return fit.fits ? `${blockHeader(item, a.up, fit.shortened, fit.depthShown)}\n${fit.html}\n` : notShown(item);
    }),
  );
  const { shown, dropped } = withinTotal(blocks, found, a.maxChars);
  const droppedNote = dropped.length ? [`Not shown for lack of room (ask for them in another call): ${dropped.map((r) => `[${r}]`).join(', ')}`] : [];
  const head = `HTML of ${found.length} element${found.length === 1 ? '' : 's'} (${ctx.detail} detail: up to ${a.maxChars} chars in all, children to depth ${a.depth}):`;
  return { text: [head, '', ...shown, ...droppedNote, ...notes(items, a.extraRefs, maskedAny)].join('\n').trimEnd() };
}
