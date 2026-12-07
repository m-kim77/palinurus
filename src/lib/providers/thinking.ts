import type { Effort, ProviderConfig, Thinking } from './types';

/** The thinking setting of a connection, reading the older on/off switch too. */
export function thinkingOf(cfg: Pick<ProviderConfig, 'thinking' | 'think'>): Thinking | undefined {
  return cfg.thinking ?? (cfg.think == null ? undefined : cfg.think ? 'on' : 'off');
}

/** The depth to send to an API that stops at `top`; "on" and "off" have none. */
export function depth(t: Thinking | undefined, top: 'high' | 'xhigh' | 'max'): Effort | undefined {
  if (t == null || t === 'on' || t === 'off') return undefined;
  const order = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
  return order.indexOf(t) > order.indexOf(top) ? top : t;
}

/**
 * Thinking-token caps for APIs that take a budget instead of a level (Alibaba Cloud's Qwen:
 * `thinking_budget`). "max" sends none: the model's own limit.
 */
export const THINKING_BUDGET: Record<Effort, number | undefined> = {
  low: 1024,
  medium: 4096,
  high: 16384,
  xhigh: 32768,
  max: undefined,
};
