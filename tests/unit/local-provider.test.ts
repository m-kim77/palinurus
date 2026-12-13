
import { expect, it } from 'vitest';
import { isLocalUrl } from '../../src/lib/providers/util';

it('uses private address prefixes only on IP literals', () => {
  for (const host of ['10.example.com', '192.168.example.org', 'fd.example.com', 'fc-api.org', '127.example.org'])
    expect(isLocalUrl('https://' + host)).toBe(false);
  for (const host of ['10.2.3.4', '192.168.1.2', '[fd00::1]', 'localhost'])
    expect(isLocalUrl('http://' + host)).toBe(true);
});
