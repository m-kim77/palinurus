import { normalizeOrigin } from '../vault/store';
import { IDENTITY_ADAPTERS, adapterAllows, type IdentityAdapter } from './adapters';
import type { IdentityHint } from './profile';

/**
 * A line for the model on a site where an identity form can be filled: labels only, never values.
 * The site, not the form, is what is known here, so the line is conditional. A form inside another site's frame gets no hint; the tool still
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
  return adapters.some((a) => a.submit && adapterAllows(a, origin) && squeezed === a.submit.text.replace(/\s/g, ''));
}

export function identityHintForUrl(hints: readonly IdentityHint[] | undefined, url?: string, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): string {
  if (!hints?.length || !url) return '';
  const origin = normalizeOrigin(url);
  if (!origin || !adapters.some((a) => adapterAllows(a, origin))) return '';
  const call = 'If this page shows a 간편인증 identity form (name, birth date, phone number), call fill_identity to fill it (values stay hidden from you); do not type them or ask the user for them.';
  if (hints.some((h) => h.locked)) return `${call} The user's vault is locked: fill_identity asks the user for its password in the Palinurus side panel, so call it anyway.`;
  const labels = hints.map((h) => `"${h.label}"`);
  return `${call} Saved identity profile${labels.length === 1 ? '' : 's'}: ${labels.join(', ')}.`;
}
