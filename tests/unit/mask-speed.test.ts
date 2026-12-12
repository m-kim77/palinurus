import { describe, expect, it } from 'vitest';
import { maskedPolicy, shown } from '../../src/lib/mask';

/** A page controls the bodies it sends: no input of this size may stall masking. */
const SIZE = 200_000;
const BUDGET_MS = 1500;

const inputs: [string, string][] = [
  ['a long token-character run at a cut end', `${'a'.repeat(SIZE)} `],
  ['a run of backslashes', '\\'.repeat(SIZE)],
  ['repeated credential-like names', 'a-token'.repeat(SIZE / 7)],
  ['repeated quoted names', '"token":'.repeat(SIZE / 8)],
  ['a long word', 'x'.repeat(SIZE)],
];

describe('masking speed on adversarial bodies', () => {
  it.each(inputs)('%s is masked within the budget', (_name, text) => {
    for (const kind of ['body', 'text'] as const) {
      const t0 = performance.now();
      shown(kind, text, maskedPolicy({}), { truncated: true });
      expect(performance.now() - t0).toBeLessThan(BUDGET_MS);
    }
  });
});
