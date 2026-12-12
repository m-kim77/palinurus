import type { Step } from './steps';
import type { ToolOutput } from './tools';

/** The actions a tool result recorded for replay: a batch's steps (also when a later one failed), or one call's step when it worked. */
export function recordedSteps(out: Pick<ToolOutput, 'step' | 'steps' | 'error'>): Step[] {
  if (out.steps) return out.steps;
  return !out.error && out.step ? [out.step] : [];
}

/** Every value a tool result typed into a password-like field, to be masked in what is shown and exported. */
export function outputSecrets(out: Pick<ToolOutput, 'secretValue' | 'secretValues'>): string[] {
  return [...(out.secretValue ? [out.secretValue] : []), ...(out.secretValues ?? [])];
}
