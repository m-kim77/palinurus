import { collectMaskSecrets } from '../vault/store';
import { maskSecrets } from './steps';
import type { ToolContext } from './tools';

/** Hides the run's typed secrets and vault values in a text; undefined when there is nothing to hide. */
export function makeMaskFn(ctx: Pick<ToolContext, 'activeSecrets' | 'vault'>): ((s: string) => string) | undefined {
  const variants = collectMaskSecrets(ctx);
  return variants.length ? (s: string) => maskSecrets(s, variants) : undefined;
}
