import { describe, expect, it, vi } from 'vitest';
import { checkLinks, type LinkCheckDeps } from '../../src/lib/agent/link-check';
import { makeSitePolicy } from '../../src/lib/agent/sites';
import type { ToolContext } from '../../src/lib/agent/tools';
import type { NetRecord } from '../../src/lib/web/netwatch';

const PAGE = 'https://shop.example.com';

function ctxWith(origin: string, hrefs: string[], extra: Partial<ToolContext> = {}): ToolContext {
  const links = hrefs.map((href) => ({ href, text: '' }));
  return { browser: { links: async () => ({ origin, links }) }, ...extra } as unknown as ToolContext;
}

const redirect = () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' });
/** As Chrome answers: the response names the address it came from. */
const answer = (url: string) => Object.defineProperty(new Response(null, { status: 200 }), 'url', { value: url });

function watch(records: Record<string, NetRecord>, proxy: string | null = null) {
  return { mark: vi.fn(() => 0), record: vi.fn(async (url: string) => records[url]), proxy: vi.fn(async () => proxy) };
}

/** A fetch that answers 200 everywhere except the addresses given (which redirect). */
function deps(redirects: string[] = [], records: Record<string, NetRecord> = {}): LinkCheckDeps & { fetch: ReturnType<typeof vi.fn> } {
  const fetchFn = vi.fn(async (u: string) => (redirects.includes(u) ? redirect() : answer(u)));
  return { fetch: fetchFn as never, watch: watch(records) };
}

const sentTo = (d: { fetch: ReturnType<typeof vi.fn> }) => d.fetch.mock.calls.map((c) => c[0] as string);

describe('check_links holds every address to the image rules', () => {
  it('sends nothing to a private-network host from a page on another host', async () => {
    const d = deps();
    const r = await checkLinks(ctxWith(PAGE, ['http://192.168.0.1/reboot', `${PAGE}/a`]), false, 10, d);
    expect(sentTo(d)).toEqual([`${PAGE}/a`]);
    const row = r.table?.rows.find((x) => x[2].startsWith('http://192.168.0.1'));
    expect(row?.[0]).toMatch(/^not checked: .*private-network/);
    expect(r.text).toMatch(/0 broken/);
    expect(r.text).toMatch(/1 not checked/);
  });

  it('lets a page on a private host check its own links', async () => {
    const d = deps();
    await checkLinks(ctxWith('http://localhost:5173', ['http://localhost:5173/docs']), true, 10, d);
    expect(sentTo(d)).toEqual(['http://localhost:5173/docs']);
  });

  it('withholds the answer of a public name that answered from a private address', async () => {
    const url = 'https://intranet.rebind-three.net/';
    const d = deps([], { [url]: { kind: 'response', url, ip: '10.0.0.5', seq: 1 } });
    const r = await checkLinks(ctxWith(PAGE, [url]), false, 10, d);
    expect(r.table?.rows[0][0]).toMatch(/^not checked: .*private-network/);
  });

  it('follows a redirect by hand, with cookies, and stops before a private-network target', async () => {
    const url = `${PAGE}/go`;
    const d = deps([url], { [url]: { kind: 'redirect', url, redirectUrl: 'http://127.0.0.1:8080/admin', ip: '93.184.216.34', seq: 1 } });
    const r = await checkLinks(ctxWith(PAGE, [url]), true, 10, d);
    expect(sentTo(d)).toEqual([url]);
    expect(d.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'include', redirect: 'manual' }));
    expect(r.table?.rows[0][0]).toMatch(/^not checked: it redirects, and the new address is on a private-network address/);
  });

  it('reports where an allowed redirect ends', async () => {
    const url = `${PAGE}/old`;
    const d = deps([url], { [url]: { kind: 'redirect', url, redirectUrl: '/new', ip: '93.184.216.34', seq: 1 } });
    const r = await checkLinks(ctxWith(PAGE, [url]), true, 10, d);
    expect(sentTo(d)).toEqual([url, `${PAGE}/new`]);
    expect(r.table?.rows[0]).toEqual(['200', '', `${url} → ${PAGE}/new`, expect.any(String)]);
  });

  it('under a site limit, follows a redirect only to an allowed site', async () => {
    const sites = makeSitePolicy('shop.example.com', '');
    const url = `${PAGE}/out`;
    const d = deps([url], { [url]: { kind: 'redirect', url, redirectUrl: 'https://elsewhere.example.org/', ip: '93.184.216.34', seq: 1 } });
    const r = await checkLinks(ctxWith(PAGE, [url], { sites }), true, 10, d);
    expect(sentTo(d)).toEqual([url]);
    expect(r.table?.rows[0][0]).toMatch(/^not checked: it redirects, and the new address is outside the allowed sites/);
  });
});
