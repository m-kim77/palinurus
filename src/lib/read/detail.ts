/**
 * How much of the page a snapshot shows: compact for small local models, standard (the long-standing
 * default) and full for large models and security work. All numbers of each level live in DETAIL_LIMITS.
 */

export const PAGE_DETAILS = ['compact', 'standard', 'full'] as const;
export type PageDetail = (typeof PAGE_DETAILS)[number];
export const DEFAULT_PAGE_DETAIL: PageDetail = 'standard';

export interface DetailLimits {
  /** Interactive elements listed in a snapshot. */
  maxElements: number;
  /** Of those, how many may be off the screen. */
  maxOffscreen: number;
  /** Characters of visible text in a snapshot. */
  maxText: number;
  /** Heading outline, tables, forms with hidden inputs, and id/name/data-* on every element line. */
  extras: boolean;
  /** Characters a get_html call may return in all. */
  htmlBudget: number;
}

export const DETAIL_LIMITS: Readonly<Record<PageDetail, Readonly<DetailLimits>>> = {
  compact: { maxElements: 80, maxOffscreen: 20, maxText: 1000, extras: false, htmlBudget: 4000 },
  standard: { maxElements: 150, maxOffscreen: 40, maxText: 2500, extras: false, htmlBudget: 12000 },
  full: { maxElements: 400, maxOffscreen: 150, maxText: 8000, extras: true, htmlBudget: 40000 },
};

/** What domSnapshot is asked for. Standard sends exactly the object it always got. */
export interface SnapshotOptions {
  maxElements: number;
  maxOffscreen: number;
  maxText: number;
  extras?: boolean;
  includeMeta?: boolean;
}

export function snapshotOptions(level: PageDetail): SnapshotOptions {
  const { maxElements, maxOffscreen, maxText, extras } = DETAIL_LIMITS[level];
  return extras ? { maxElements, maxOffscreen, maxText, extras: true } : { maxElements, maxOffscreen, maxText };
}

/** A level from a model's argument or stored settings; undefined when it is none of the three. */
export function parsePageDetail(value: unknown): PageDetail | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  return (PAGE_DETAILS as readonly string[]).includes(v) ? (v as PageDetail) : undefined;
}

/** The level of one call: its own argument when valid, else the setting, else standard. */
export function resolveDetail(arg: unknown, setting: PageDetail | undefined): PageDetail {
  return parsePageDetail(arg) ?? setting ?? DEFAULT_PAGE_DETAIL;
}
