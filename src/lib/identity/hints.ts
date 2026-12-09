import { normalizeOrigin } from '../vault/store';
import { IDENTITY_ADAPTERS, type IdentityAdapter } from './adapters';
import type { IdentityHint } from './profile';

/**
 * A line for the model when the page is an identity form some profile may be filled on:
 * labels only, never values. A form inside another site's frame gets no hint; the tool still
 * finds it when called.
 */
/**
 * True for the request button of an identity form (the one that sends a push to the user's phone).
 * Only fill_identity may press it, under the user's pre-approval and its rate limit; a plain click never does.
 */
export function isIdentitySubmit(url: string | undefined, label: string | undefined, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): boolean {
  const origin = url ? normalizeOrigin(url) : '';
  const squeezed = (label ?? '').replace(/\s/g, '');
  if (!origin || !squeezed) return false;
  return adapters.some((a) => a.submit && a.origins.includes(origin) && squeezed === a.submit.text.replace(/\s/g, ''));
}

export function identityHintForUrl(hints: readonly IdentityHint[] | undefined, url?: string, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): string {
  if (!hints?.length || !url) return '';
  const origin = normalizeOrigin(url);
  if (!origin || !adapters.some((a) => a.origins.includes(origin))) return '';
  const labels = hints.filter((h) => h.origins.includes(origin)).map((h) => `"${h.label}"`);
  if (!labels.length) return '';
  return `This is an identity-verification form. Saved identity profile${labels.length === 1 ? '' : 's'} for it: ${labels.join(', ')}. Call fill_identity to fill the name, birth date and phone number (values stay hidden from you); do not type them or ask the user for them.`;
}
