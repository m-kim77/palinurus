import { describe, expect, it, vi } from 'vitest';
import { AddressRefused, guardedFetch } from '../../src/lib/web/guarded-fetch';
import type { NetRecord } from '../../src/lib/web/netwatch';

const PAGE = 'https://news.example.com/story';
const PUBLIC_IP = '93.184.216.34';

const redirect = () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' });

/** Chrome's reports: the record given for an address, or none at all. */
function setup(records: Record<string, NetRecord | undefined>, redirects: string[] = []) {
  const fetchFn = vi.fn(async (u: string) => (redirects.includes(u) ? redirect() : new Response('x', { status: 200 })));
  const watch = { mark: vi.fn(() => 0), record: vi.fn(async (url: string) => records[url]), proxy: vi.fn(async () => null) };
  return { fetch: fetchFn as unknown as typeof fetch, watch, calls: () => fetchFn.mock.calls.map((c) => c[0] as string) };
}

const response = (url: string, ip?: string): NetRecord => ({ kind: 'response', url, ...(ip ? { ip } : {}), seq: 1 });

describe('guardedFetch when Chrome does not say who answered', () => {
  it('refuses an answer Chrome reported no address for', async () => {
    const url = 'https://img.example.net/a.png';
    const d = setup({ [url]: undefined });
    await expect(guardedFetch(url, {}, { pageUrl: PAGE }, d)).rejects.toThrow(AddressRefused);
    await expect(guardedFetch(url, {}, { pageUrl: PAGE }, d)).rejects.toThrow(/address that answered could not be checked/);
  });

  it('refuses a recorded answer without an address', async () => {
    const url = 'https://img.example.net/b.png';
    const d = setup({ [url]: response(url) });
    await expect(guardedFetch(url, {}, { pageUrl: PAGE }, d)).rejects.toThrow(/could not be checked/);
  });

  it("follows Chrome's own upgrade to https, which has no address, and checks where it lands", async () => {
    const url = 'http://img.example.net/c.png';
    const to = 'https://img.example.net/c.png';
    const d = setup({ [url]: { kind: 'redirect', url, redirectUrl: to, seq: 1 }, [to]: response(to, PUBLIC_IP) }, [url]);
    const res = await guardedFetch(url, {}, { pageUrl: PAGE }, d);
    expect(res.status).toBe(200);
    expect(d.calls()).toEqual([url, to]);
  });

  it('still takes a page on the same private host as it is', async () => {
    const url = 'http://localhost:5173/logo.png';
    const d = setup({ [url]: undefined });
    await expect(guardedFetch(url, {}, { pageUrl: 'http://localhost:5173/' }, d)).resolves.toBeInstanceOf(Response);
  });
});

describe('guardedFetch remembers a site that answered from a private address', () => {
  it('refuses its other names before sending anything', async () => {
    const first = 'https://a.rebind-two.org/x.png';
    const second = 'https://b.rebind-two.org/y.png';
    const d = setup({ [first]: response(first, '192.168.0.1'), [second]: response(second, PUBLIC_IP) });
    await expect(guardedFetch(first, {}, { pageUrl: PAGE }, d)).rejects.toThrow(/private-network/);
    await expect(guardedFetch(second, {}, { pageUrl: PAGE }, d)).rejects.toThrow(/private-network/);
    expect(d.calls()).toEqual([first]);
  });

  it('keeps tenants of a shared cloud host apart', async () => {
    const internal = 'https://internal-lb.eu-west-1.elb.amazonaws.com/x.png';
    const bucket = 'https://pics.s3.amazonaws.com/y.png';
    const d = setup({ [internal]: response(internal, '10.0.3.4'), [bucket]: response(bucket, PUBLIC_IP) });
    await expect(guardedFetch(internal, {}, { pageUrl: PAGE }, d)).rejects.toThrow(/private-network/);
    await expect(guardedFetch(bucket, {}, { pageUrl: PAGE }, d)).resolves.toBeInstanceOf(Response);
  });

  it('does not refuse the page its own host', async () => {
    const other = 'https://cdn.mixed-two.com/x.png';
    const own = 'https://www.mixed-two.com/y.png';
    const d = setup({ [other]: response(other, '10.1.1.1'), [own]: response(own, '10.1.1.2') });
    await expect(guardedFetch(other, {}, { pageUrl: 'https://www.mixed-two.com/' }, d)).rejects.toThrow(/private-network/);
    await expect(guardedFetch(own, {}, { pageUrl: 'https://www.mixed-two.com/' }, d)).resolves.toBeInstanceOf(Response);
  });
});
