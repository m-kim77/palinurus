import { describe, expect, it } from 'vitest';
import { uploadWhat } from '../../src/lib/agent/risky';

describe('uploadWhat', () => {
  it('names the file and the site that would receive it', () => {
    expect(uploadWhat('Docs/report.pdf', 'https://forms.example.com/apply?x=1')).toBe('Docs/report.pdf → forms.example.com');
    expect(uploadWhat('a.txt', 'http://127.0.0.1:5173/')).toBe('a.txt → 127.0.0.1:5173');
  });

  it('still asks when the path or the page is unknown', () => {
    expect(uploadWhat('', 'https://example.com/')).toBe('? → example.com');
    expect(uploadWhat('a.txt', undefined)).toBe('a.txt → ?');
    expect(uploadWhat('a.txt', 'not a url')).toBe('a.txt → ?');
  });
});
