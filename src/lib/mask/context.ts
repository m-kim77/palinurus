/** The mask context of a tool call: the user's raw sites and the run's typed and vault secrets. */
import { maskSecrets } from '../agent/steps';
import type { ToolContext } from '../agent/tools';
import { loginIdValues } from '../vault/logins';
import { collectMaskSecrets } from '../vault/store';
import type { MaskContext, MaskFn } from './policy';

/** Hides the run's typed secrets and vault values in a text; undefined when there is nothing to hide. */
export function typedSecretMask(ctx: Pick<ToolContext, 'activeSecrets' | 'turnSecrets' | 'seenSecrets' | 'vault'>): MaskFn | undefined {
  const variants = collectMaskSecrets(ctx);
  return variants.length ? (s: string) => maskSecrets(s, variants) : undefined;
}

export function maskContextOf(ctx: Pick<ToolContext, 'activeSecrets' | 'turnSecrets' | 'seenSecrets' | 'vault' | 'rawRequestSites'>): MaskContext {
  return { rawSites: ctx.rawRequestSites ?? [], mask: typedSecretMask(ctx) };
}

/** For labels of what a call typed: typed secrets, vault secrets and saved login IDs hidden. */
export function labelMask(ctx: Pick<ToolContext, 'activeSecrets' | 'turnSecrets' | 'seenSecrets' | 'vault'>): MaskFn {
  const typed = typedSecretMask(ctx) ?? ((s: string) => s);
  const ids = loginIdValues(ctx.vault ?? []);
  return (s) => maskSecrets(typed(s), ids);
}
