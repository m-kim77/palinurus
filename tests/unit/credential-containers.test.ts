
import { expect, it } from 'vitest';
import { redactBody } from '../../src/lib/browser/redact';
import { shown, maskedPolicy } from '../../src/lib/mask';

it('hides entire credential containers in both network views', () => {
  const body = JSON.stringify({ data: [{ tokens: ['X'], token: { value: 'Y' }, id: 2 }] });
  for (const output of [shown('body', body, maskedPolicy({})), redactBody(body)]) {
    expect(output).toBe(JSON.stringify({ data: [{ tokens: '(redacted)', token: '(redacted)', id: 2 }] }));
  }
});
