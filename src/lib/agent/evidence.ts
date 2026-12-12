/**
 * What the page itself shows went wrong while the AI worked: failed requests and JavaScript
 * errors. Site tests weigh it against the model's verdict, autopilot against "done".
 */
import { consoleLog } from '../browser/console';
import { isNoiseRequest, networkLog, shortUrl } from '../browser/network';
import { maskedUrl } from '../mask';

export interface PageEvidence {
  /** Every failed or 4xx/5xx request, for the report. */
  netErrors: string[];
  /** Every console error, for the report. */
  jsErrors: string[];
  /** Uncaught exceptions, 5xx responses and requests that failed outright: these overturn a success. */
  serious: string[];
  /** 4xx responses and console.error output: possibly expected, so only flagged. */
  minor: string[];
}

const STATIC_TYPES = ['Image', 'Font', 'Stylesheet', 'Media', 'Script'];

/**
 * The evidence of this tab since `since`. `startResponse` is the answer to the first page load,
 * when the log may have missed it. With `ownSite`, a failed request to anywhere else (ads,
 * analytics) is still listed but does not count as serious.
 */
export function collectEvidence(tabId: number, since: number, pageUrl: string | undefined, startResponse?: { url: string; status: number }, ownSite?: (url: string) => boolean): PageEvidence {
  // By time, not by position: the log drops its oldest entries when full and can be cleared mid-run.
  const bad = networkLog.entries.filter(
    (e) => e.tabId === tabId && e.startedAt >= since && !STATIC_TYPES.includes(e.resourceType) && !isNoiseRequest(e.url, { errorText: e.errorText, pageUrl }) && (e.failed || (e.status ?? 0) >= 400),
  );
  const describeNet = (e: (typeof bad)[number]) => `${e.method} ${shortUrl(maskedUrl(e.url), 80)} → ${e.failed ? `FAILED ${e.errorText ?? ''}` : e.status}`;
  const aborted = (e: (typeof bad)[number]) => !!e.failed && /^(net::ERR_ABORTED|canceled)$/i.test((e.errorText ?? '').trim());
  const sr = startResponse;
  const startMissed = !!sr && sr.status >= 400 && !bad.some((e) => e.resourceType === 'Document' && e.url === sr.url && e.status === sr.status);
  const startLine = sr && startMissed ? [`GET ${shortUrl(maskedUrl(sr.url), 80)} → ${sr.status}`] : [];
  const netErrors = [...startLine, ...bad.map(describeNet)];
  const seriousNet = [...(sr && sr.status >= 500 ? startLine : []), ...bad.filter((e) => ((e.failed && !aborted(e)) || (e.status ?? 0) >= 500) && (!ownSite || ownSite(e.url))).map(describeNet)];
  const errors = consoleLog.since(tabId, since).filter((e) => e.level === 'error');
  const jsErrors = [...new Set(errors.map((e) => e.text))];
  const exceptions = [...new Set(errors.filter((e) => e.source === 'exception').map((e) => e.text))];
  return {
    netErrors,
    jsErrors,
    serious: [...exceptions, ...seriousNet],
    minor: [...netErrors.filter((x) => !seriousNet.includes(x)), ...jsErrors.filter((x) => !exceptions.includes(x))],
  };
}
