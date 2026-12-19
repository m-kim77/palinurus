/**
 * What may be shown of a run record in a stuck diagnosis or an error report (§4.8). No free text goes
 * through here: names (tools, models, versions) must match a fixed shape, a tool name must also be
 * one Palinurus offered, and a value the caller names is hidden after both sides are normalised.
 */

export const REMOVED = '(hidden)';
export const INVALID_NAME = '(invalid-name)';
export const UNOFFERED_TOOL = '(unoffered tool)';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The text without lone surrogates, which encodeURIComponent refuses. */
export function wellFormed(s: string): string {
  return s.replace(LONE_SURROGATE, '');
}

/** At most `max` code points (a character is never split), "…" added when cut. */
export function cut(s: string, max: number): string {
  const clean = wellFormed(s);
  if (clean.length <= max) return clean;
  const points = Array.from(clean);
  return points.length > max ? `${points.slice(0, Math.max(0, max)).join('')}…` : clean;
}

/** A tool name as the model sends it is model output: only a name Palinurus offered is shown. */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export function safeToolName(name: unknown, offered: ReadonlySet<string> = new Set()): string {
  return typeof name === 'string' && TOOL_NAME.test(name) && offered.has(name) ? name : UNOFFERED_TOOL;
}

/** The names Palinurus offered, as they may be shown. */
export function offeredSet(offered: readonly unknown[]): Set<string> {
  return new Set(offered.filter((n): n is string => typeof n === 'string' && TOOL_NAME.test(n)));
}

/** Registries whose names have a host-like first part and are real model names ("hf.co/user/model:Q4"). */
const MODEL_REGISTRIES = /^(?:hf\.co|huggingface\.co)\//i;

/** An address as a model name can only be a mistake or a leak: IPv6, host:port, host/path, an internal host name. */
function looksLikeAddress(t: string): boolean {
  if (/:\/\/|^www\./i.test(t) || /^localhost\b/i.test(t) || /^\d{1,3}(?:\.\d{1,3}){3}/.test(t)) return true;
  if ((t.match(/:/g) ?? []).length >= 2 || /::/.test(t)) return true;
  if (/:\d{2,5}(?:\/|$)/.test(t)) return true;
  if (/(?:^|[.\s/])[\w-]+\.(?:internal|lan|local|localdomain|home|corp|intranet|private)(?:[:/\s]|$)/i.test(t)) return true;
  if (MODEL_REGISTRIES.test(t)) return false;
  // host/path ("gpu.example.com/v1"), and a dotted name that ends in letters only ("box.example.com", "abc.moc.knab"):
  // a model version ends in a digit ("llama3.1", "qwen2.5-coder:7b").
  return /^[\w-]+(?:\.[\w-]+)+\//.test(t) || /^xn--|\.xn--/i.test(t) || /^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::|$)/i.test(t);
}

const FILE_NAME = /\.(?:pdf|jpe?g|png|gif|webp|txt|csv|json|docx?|xlsx?|zip|html?|md|log)$/i;
const KEY_SHAPED = /^(?:(?:sk|pk|rk|ghp|gho|ghs|xox[a-z]?|AKIA|AIza)[-_]|eyJ)|^[0-9a-f]{20,}$/i;

/** A model name: no spaces, one path part at most (a registry's two), no file name, key or address. */
export function safeLabel(s: unknown, max = 60): string {
  if (typeof s !== 'string') return 'unknown';
  const t = normalize(s).trim();
  if (!t || t.length > max || !/^[\w.:+/-]+$/.test(t) || looksLikeAddress(t) || FILE_NAME.test(t) || KEY_SHAPED.test(t)) return 'unknown';
  const slashes = (t.match(/\//g) ?? []).length;
  return slashes > (MODEL_REGISTRIES.test(t) ? 2 : 1) ? 'unknown' : t;
}

/** An extension version: digits and dots, with an optional suffix such as "-beta.1". */
export function safeVersion(s: unknown): string {
  return typeof s === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}(?:[-+][A-Za-z0-9.]{1,16})?$/.test(s) ? s : 'unknown';
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;
const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;

function normalizeOnce(s: string): string {
  return wellFormed(s)
    .normalize('NFKC')
    .replace(/[\u3002\uFF61\uFF0E\u2024\uFE52]/g, '.')
    .replace(INVISIBLE, (m) => (/\s/.test(m) ? ' ' : ''))
    .replace(PERCENT_RUN, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return '';
      }
    })
    .replace(/\s*[[({]\s*\.\s*[\])}]\s*/g, '.');
}

/** NFKC, no invisible, bidi or control characters, %XX decoded, "[.]" read as a dot; repeated until it stops changing. */
export function normalize(s: string): string {
  let t = s;
  for (let i = 0; i < 4; i++) {
    const next = normalizeOnce(t);
    if (next === t) break;
    t = next;
  }
  return t;
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Values hidden from the text; both sides are normalised the same way and compared without case. */
export function scrubValues(text: string, values: readonly string[]): string {
  let out = collapse(normalize(text));
  for (const v of values) {
    const needle = collapse(normalize(v));
    if (needle.length < 3) continue;
    out = out.replace(new RegExp(needle.split(' ').map(escapeRe).join('\\s+'), 'giu'), REMOVED);
  }
  return out;
}
