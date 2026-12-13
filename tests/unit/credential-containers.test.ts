
import { expect, it } from 'vitest';
import { redactBody } from '../../src/lib/browser/redact';
import { shown, maskedPolicy } from '../../src/lib/mask';

it('hides entire credential containers in both network views', () => {
  const body = JSON.stringify({ data: [{ tokens: ['X'], token: { value: 'Y' }, id: 2 }] });
  for (const output of [shown('body', body, maskedPolicy({})), redactBody(body)]) {
    expect(output).toBe(JSON.stringify({ data: [{ tokens: '(redacted)', token: '(redacted)', id: 2 }] }));
  }
});

it.each([
  '{"tokens":["sampleOnly123"],"echo":"sampleOnly123"}',
  '{"token":{"items":[{"value":"sampleOnly123"}]},"echo":"sampleOnly123"}',
  '{"tokens":["sampleOnly123"],"items":[1,2',
  '{"token":{"value":"sampleOnly123',
  '{"tokens":["sampleOnly123"]}\n{"echo":"sampleOnly123","ok":1}',
])('hides nested credentials and echoes in recorded bodies: %s', (body) => {
  const output = shown('body', body, maskedPolicy({}), { truncated: !body.endsWith('}') });
  expect(output).not.toContain('sampleOnly123');
  if (body.includes('"ok"')) expect(output).toContain('"ok":1');
});

it('also protects the low-level formatter for incomplete and line-delimited JSON', () => {
  for (const body of ['{"token":{"value":"sampleOnly123"', '{}\n{"tokens":["sampleOnly123"]}'])
    expect(redactBody(body)).not.toContain('sampleOnly123');
});
