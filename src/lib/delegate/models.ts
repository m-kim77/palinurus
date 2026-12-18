/** The connections MCP clients may delegate to, by the name they see (§3.1, §6): display names only, never keys or addresses. */
import type { ProviderConfig } from '../providers/types';
import { delegateChoice, type Settings } from '../settings-store';

export interface DelegateModel {
  /** What MCP clients see and name in delegate_task ("LM Studio · gemma-3-27b"; "… (2)" for a second one of the same name). */
  label: string;
  provider: ProviderConfig;
}

const baseLabel = (p: ProviderConfig) => `${p.name}${p.model ? ` · ${p.model}` : ''}`;

/** The chosen connections with unique labels: a name used twice gets a number from its second use on. */
export function delegateModels(s: Settings): DelegateModel[] {
  const seen = new Map<string, number>();
  return delegateChoice(s).providers.map((provider) => {
    const base = baseLabel(provider);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { label: n === 1 ? base : `${base} (${n})`, provider };
  });
}
