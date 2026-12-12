import { describe, expect, it } from 'vitest';
import { makeSitePolicy } from '../../src/lib/agent/sites';
import { registrableSite, resendTargetRefusal } from '../../src/lib/recon/target';

describe('registrableSite', () => {
  it.each([
    ['api.shop.example.com', 'example.com'],
    ['example.com', 'example.com'],
    ['www.bbc.co.uk', 'bbc.co.uk'],
    ['shop.example.co.kr', 'example.co.kr'],
    ['alice.github.io', 'alice.github.io'],
    ['my-app.vercel.app', 'my-app.vercel.app'],
    ['127.0.0.1', '127.0.0.1'],
    ['localhost', 'localhost'],
    ['[::1]', '[::1]'],
    ['EXAMPLE.com.', 'example.com'],
    ['a.gouv.fr', 'a.gouv.fr'],
    ['shop-a.myshopify.com', 'shop-a.myshopify.com'],
    ['abc.execute-api.us-east-1.amazonaws.com', 'abc.execute-api.us-east-1.amazonaws.com'],
  ])('%s → %s', (host, site) => expect(registrableSite(host)).toBe(site));
});

describe('resendTargetRefusal', () => {
  const orig = 'https://api.shop.example.com/users/1';

  it('allows the same registrable site, another subdomain included', () => {
    expect(resendTargetRefusal(orig, 'https://api.shop.example.com/users/2')).toBeUndefined();
    expect(resendTargetRefusal(orig, 'https://admin.example.com/users/2')).toBeUndefined();
  });

  it('refuses another site with a reason that names both', () => {
    const why = resendTargetRefusal(orig, 'https://evil.test/collect');
    expect(why).toMatch(/evil\.test/);
    expect(why).toMatch(/example\.com/);
  });

  it('treats two tenants of a shared host as different sites', () => {
    expect(resendTargetRefusal('https://alice.github.io/a', 'https://bob.github.io/a')).toBeDefined();
  });

  it('treats localhost and 127.0.0.1 as different sites', () => {
    expect(resendTargetRefusal('http://127.0.0.1:3000/a', 'http://localhost:3000/a')).toBeDefined();
    expect(resendTargetRefusal('http://127.0.0.1:3000/a', 'http://127.0.0.1:3000/b')).toBeUndefined();
  });

  it('refuses what the site limit refuses even on the same site', () => {
    const sites = makeSitePolicy('api.shop.example.com', '');
    expect(resendTargetRefusal(orig, 'https://api.shop.example.com/x', sites)).toBeUndefined();
    expect(resendTargetRefusal(orig, 'https://admin.example.com/x', sites)).toMatch(/not one of the allowed sites/);
  });

  it('refuses moving a request recorded over https to plain http', () => {
    expect(resendTargetRefusal(orig, 'http://api.shop.example.com/users/1')).toMatch(/clear text/);
    expect(resendTargetRefusal('http://shop.test/a', 'https://shop.test/a')).toBeUndefined();
  });

  it('refuses addresses that are not http(s) or cannot be read', () => {
    expect(resendTargetRefusal(orig, 'file:///etc/passwd')).toMatch(/http/);
    expect(resendTargetRefusal(orig, 'not a url')).toMatch(/cannot be read/);
    expect(resendTargetRefusal('chrome://settings', 'https://example.com')).toMatch(/http/);
  });
});
