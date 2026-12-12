/** Defaults and limits of the read bundle (load_all, search_text, list_images, view_images), and the clamping of their arguments. */

export const LOAD_ALL = { roundsDefault: 20, roundsMax: 60, secondsDefault: 30, secondsMax: 120 } as const;
export const SEARCH = { contextDefault: 1, contextMax: 5, matchesDefault: 20, matchesMax: 100 } as const;
export const LIST_IMAGES = { minSizeDefault: 50, limitDefault: 50, limitMax: 200 } as const;
export const VIEW_IMAGES = { idsMax: 16 } as const;

/**
 * A whole number from a model's argument, held inside [min, max]. Out-of-range values are
 * clamped instead of refused; a missing or unreadable one takes the default.
 */
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export type LoadDirection = 'down' | 'up';

export interface LoadAllArgs {
  maxRounds: number;
  maxSeconds: number;
  /** Jump to the top before loading downward; by default it starts where the page is scrolled. */
  fromTop: boolean;
  /** 'up' loads pages that grow upward (chat histories), joining older text in front. */
  direction: LoadDirection;
}

const isTrue = (v: unknown) => v === true || v === 'true';

export function loadAllArgs(args: Record<string, unknown>): LoadAllArgs {
  const direction: LoadDirection = String(args.direction ?? '').trim().toLowerCase() === 'up' ? 'up' : 'down';
  return {
    maxRounds: clampInt(args.max_rounds, LOAD_ALL.roundsDefault, 1, LOAD_ALL.roundsMax),
    maxSeconds: clampInt(args.max_seconds, LOAD_ALL.secondsDefault, 1, LOAD_ALL.secondsMax),
    // Going up starts where the page is: from_top has no meaning there.
    fromTop: direction === 'down' && isTrue(args.from_top),
    direction,
  };
}

export interface SearchArgs {
  query: string;
  regex: boolean;
  context: number;
  maxMatches: number;
}

export function searchArgs(args: Record<string, unknown>): SearchArgs {
  return {
    query: String(args.query ?? ''),
    regex: isTrue(args.regex),
    context: clampInt(args.context, SEARCH.contextDefault, 0, SEARCH.contextMax),
    maxMatches: clampInt(args.max_matches, SEARCH.matchesDefault, 1, SEARCH.matchesMax),
  };
}

export interface ListImagesArgs {
  minSize: number;
  offset: number;
  limit: number;
  inViewOnly: boolean;
}

export function listImagesArgs(args: Record<string, unknown>): ListImagesArgs {
  return {
    minSize: clampInt(args.min_size, LIST_IMAGES.minSizeDefault, 0, 10_000),
    offset: clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    limit: clampInt(args.limit, LIST_IMAGES.limitDefault, 1, LIST_IMAGES.limitMax),
    inViewOnly: isTrue(args.in_view_only),
  };
}

/** The ids of a view_images call ("i3", "3", " I3 "), normalized to "i3", without repeats and in the order given. */
export function viewImageIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  const ids = list.map((v) => String(v).trim().toLowerCase().replace(/^i?/, 'i')).filter((v) => /^i\d+$/.test(v));
  return [...new Set(ids)];
}

/** get_html: refs per call, how far up, how deep, and the smallest max_chars honoured. The total per call comes from the detail level. */
export const GET_HTML = { refsMax: 30, upMax: 5, depthDefault: 2, depthMax: 10, minChars: 500 } as const;

export interface GetHtmlArgs {
  refs: number[];
  up: number;
  depth: number;
  maxChars: number;
  /** Refs given beyond refsMax, left out. */
  extraRefs: number;
}

/** The refs of a call ([3, "4", "[5]"] or "3, 4"), without repeats and in the order given. */
function htmlRefs(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' || typeof raw === 'number' ? String(raw).split(/[\s,]+/) : [];
  const refs = list.map((v) => /(\d+)/.exec(String(v))?.[1]).filter((v): v is string => !!v).map(Number).filter((n) => n > 0);
  return [...new Set(refs)];
}

/** get_html's arguments, clamped; `budget` is the detail level's total, which max_chars cannot raise. */
export function getHtmlArgs(args: Record<string, unknown>, budget: number): GetHtmlArgs {
  const all = htmlRefs(args.refs);
  return {
    refs: all.slice(0, GET_HTML.refsMax),
    up: clampInt(args.up, 0, 0, GET_HTML.upMax),
    depth: clampInt(args.depth, GET_HTML.depthDefault, 0, GET_HTML.depthMax),
    maxChars: clampInt(args.max_chars, budget, Math.min(GET_HTML.minChars, budget), budget),
    extraRefs: Math.max(0, all.length - GET_HTML.refsMax),
  };
}
