import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The helpers only src/lib/mask may call: everything else goes through shown / policyFor. */
const BANNED = ['redactUrl', 'redactBody', 'redactHeader', 'maskCredentialText', 'isRawSite', 'makeMaskFn', 'secretValuesInJson'];
const ALLOWED = [/^src\/lib\/mask\//, /^src\/lib\/browser\/redact\.ts$/, /^src\/lib\/read\/credentials\.ts$/];
const ROOT = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function offenders(): string[] {
  const word = new RegExp(`\\b(${BANNED.join('|')})\\b`, 'g');
  return sourceFiles(join(ROOT, 'src')).flatMap((path) => {
    const rel = relative(ROOT, path).split('\\').join('/');
    if (ALLOWED.some((re) => re.test(rel))) return [];
    const hits = [...new Set(readFileSync(path, 'utf8').match(word) ?? [])];
    return hits.map((h) => `${rel}: ${h}`);
  });
}

describe('one masking path', () => {
  it('no file outside src/lib/mask calls the low-level masking helpers', () => {
    expect(offenders()).toEqual([]);
  });

  it('the check itself sees a banned helper (guards against a check that finds nothing)', () => {
    const word = new RegExp(`\\b(${BANNED.join('|')})\\b`);
    expect(word.test(readFileSync(join(ROOT, 'src/lib/mask/shown.ts'), 'utf8'))).toBe(true);
  });
});
