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

export interface LoadAllArgs {
  maxRounds: number;
  maxSeconds: number;
}

export function loadAllArgs(args: Record<string, unknown>): LoadAllArgs {
  return {
    maxRounds: clampInt(args.max_rounds, LOAD_ALL.roundsDefault, 1, LOAD_ALL.roundsMax),
    maxSeconds: clampInt(args.max_seconds, LOAD_ALL.secondsDefault, 1, LOAD_ALL.secondsMax),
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
    regex: args.regex === true || args.regex === 'true',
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
    inViewOnly: args.in_view_only === true || args.in_view_only === 'true',
  };
}

/** The ids of a view_images call ("i3", "3", " I3 "), normalized to "i3", without repeats and in the order given. */
export function viewImageIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  const ids = list.map((v) => String(v).trim().toLowerCase().replace(/^i?/, 'i')).filter((v) => /^i\d+$/.test(v));
  return [...new Set(ids)];
}
