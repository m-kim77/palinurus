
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

it('keeps readable items in a truncated 300KB JSON array while hiding only credentials', () => {
  const head = '[{"token":"sampleOnly123","id":1},{"name":"visible-item","id":2}';
  const item = ',{"name":"padding-item","value":"plain-text-content-0123456789"}';
  const full = `${head}${item.repeat(4800)}]`;
  expect(full.length).toBeGreaterThan(300_000);
  const cut = full.slice(0, 256 * 1024);

  const output = shown('body', cut, maskedPolicy({}), { truncated: true });
  expect(output).not.toContain('sampleOnly123');
  expect(output).toContain('"name":"visible-item"');
  expect(output).toContain('"name":"padding-item"');
});

it('redacts from the secret key to the end when a secret value is truncated mid-value', () => {
  for (const body of [
    '{"ok":true,"token":"sampleOnly123',
    '{"ok":true,"token":{"nested":["sampleOnly123',
    '{"ok":true,"token":123456',
  ]) {
    const output = redactBody(body);
    expect(output).toBe('{"ok":true,(redacted)');
    expect(output).not.toContain('sampleOnly123');
    expect(output).not.toContain('123456');
  }
});

it('hides repeated token echoes across other fields in a truncated JSON body', () => {
  const body = '{"tokens":["sampleOnly123"],"echo":"sampleOnly123","keep":"hello","items":[1,2';
  const output = shown('body', body, maskedPolicy({}), { truncated: true });
  expect(output).not.toContain('sampleOnly123');
  expect(output).toContain('"keep":"hello"');
  expect(output).toContain('"items":[1,2');
});

it('leaves non-JSON plain text starting with [ or { unchanged', () => {
  for (const text of ['[INFO] server started', '{user} logged in']) {
    expect(redactBody(text)).toBe(text);
    expect(shown('body', text, maskedPolicy({}))).toBe(text);
  }
});
