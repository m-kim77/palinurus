// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hiddenItems } from '../../src/lib/browser/hidden-items';
import type { HiddenItem } from '../../src/lib/browser/injected-snapshot';
import { setLang } from '../../src/lib/i18n';
import { CardQueue } from '../../src/sidepanel/card-queue';
import { BridgeConfirmBar, hasBridgeWaitingCard } from '../../src/sidepanel/components/Bridge';
import { followHiddenItems } from '../../src/sidepanel/hidden-items-ask';
import type { BridgeState } from '../../src/sidepanel/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const executeScript = vi.fn(async () => []);
vi.stubGlobal('chrome', { scripting: { executeScript } });

const item = (over: Partial<HiddenItem> = {}): HiddenItem => ({ ref: 5, role: 'checkbox', name: 'event1_bonus_answer', label: '예(확인)', value: 'evt1BonusY', reason: 'tiny', rect: { left: 20, top: 30, width: 1, height: 1 }, nearText: '반드시 예를 선택해 주세요', ...over });
const TRAP = [item(), item({ ref: 6, label: '아니오', value: 'evt1BonusN' })];
const publish = (items: HiddenItem[] | undefined, more = 0, url = 'https://love.example/event/a.do?x=1') => hiddenItems.publish(7, { url, title: 'Year-end event', items, more });

let root: Root;
let host: HTMLElement;
let cards: CardQueue;
let stop: () => void;
const goTo = vi.fn();
const buildSummary = vi.fn();
const download = vi.fn();
const PICTURE = { dataUrl: 'data:image/png;base64,AAAA', width: 920, height: 600, scale: 1, count: 2 };
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

function render(): void {
  const bridge = { cards: cards.all() } as unknown as BridgeState;
  act(() => root.render(<BridgeConfirmBar bridge={bridge} />));
}
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

beforeEach(() => {
  setLang('en');
  hiddenItems.reset();
  executeScript.mockClear();
  goTo.mockClear();
  buildSummary.mockReset();
  download.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  cards = new CardQueue();
  stop = followHiddenItems({ cards, goTo, buildSummary, download });
  cards.subscribe(render);
});
afterEach(() => {
  stop();
  act(() => root.unmount());
  host.remove();
});

describe('the hidden fields card', () => {
  it('shows a row per field, the site as read from the tab and the title, and says nothing is filled or clicked', () => {
    publish(TRAP);
    expect(q('bridge-hidden-card')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="bridge-hidden-row"]')).toHaveLength(2);
    expect(q('bridge-hidden-origin')!.textContent).toBe('https://love.example');
    expect(q('bridge-hidden-tab')!.textContent).toBe('Year-end event');
    expect(host.textContent).toContain('This page has 2 form fields a person cannot see');
    expect(q('bridge-hidden-note')!.textContent).toMatch(/does not fill, check or click/);
    expect(host.textContent).toContain('Checkbox');
    expect(host.textContent).toContain('Too small to see');
    expect(host.textContent).toContain('evt1BonusY');
  });

  it('says it in Korean too', () => {
    setLang('ko');
    publish(TRAP);
    expect(host.textContent).toContain('이 페이지에 사람 눈에 보이지 않는 입력 항목 2개가 있습니다');
    expect(host.textContent).toContain('체크박스');
    expect(host.textContent).toContain('작아서 안 보임');
    expect(q('bridge-hidden-show-all')!.textContent).toBe('모두 표시');
    expect(q('bridge-hidden-dismiss')!.textContent).toBe('닫기');
  });

  it('draws text from the page as plain text, never as markup', () => {
    publish([item({ label: '<img src=x onerror=alert(1)>', nearText: '<b id="evil">x</b>' })]);
    expect(host.querySelector('#evil')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('shows "+N more" when the page has more hidden fields than listed', () => {
    publish(TRAP, 3);
    expect(q('bridge-hidden-more')!.textContent).toBe('+3 more');
    expect(host.textContent).toContain('5 form fields');
  });

  it('draws the outline of one row, or of all, in the tab through the page-side marker', () => {
    publish(TRAP);
    click(host.querySelectorAll('[data-testid="bridge-hidden-show"]')[1]);
    const [call] = executeScript.mock.calls as unknown as [{ target: { tabId: number }; world: string; args: [{ n: number; ref?: number; rect: object }[]] }][];
    expect(call[0].target).toEqual({ tabId: 7 });
    expect(call[0].world).toBe('ISOLATED');
    expect(call[0].args[0]).toEqual([{ n: 2, ref: 6, role: 'checkbox', rect: { left: 20, top: 30, width: 1, height: 1 } }]);
    click(q('bridge-hidden-show-all')!);
    expect((executeScript.mock.calls[1] as unknown as [{ args: unknown[][] }])[0].args[0]).toHaveLength(2);
  });

  it('Go to tab moves to the tab, and Dismiss hides it for the same set but not for a new one', () => {
    publish(TRAP);
    click(q('bridge-hidden-go')!);
    expect(goTo).toHaveBeenCalledWith(7);
    click(q('bridge-hidden-dismiss')!);
    expect(q('bridge-hidden-card')).toBeNull();
    publish(TRAP, 0, 'https://love.example/event/a.do?x=2');
    expect(q('bridge-hidden-card')).toBeNull();
    publish([...TRAP, item({ name: 'another' })]);
    expect(q('bridge-hidden-card')).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="bridge-hidden-row"]')).toHaveLength(3);
  });

  it('goes away when a snapshot of the tab has none, and when the tab closes', () => {
    publish(TRAP);
    publish(undefined);
    expect(q('bridge-hidden-card')).toBeNull();
    publish(TRAP);
    hiddenItems.clear(7);
    expect(q('bridge-hidden-card')).toBeNull();
  });

  it('is a notice: it comes after a question, and is not a waiting card', () => {
    publish(TRAP);
    cards.slot('q', 'confirm', { label: 'x' })({ what: 'Pay', kind: 'click' } as never);
    expect(cards.all().map((c) => c.kind)).toEqual(['confirm', 'hiddenitems']);
    expect(hasBridgeWaitingCard({ cards: cards.all().filter((c) => c.kind === 'hiddenitems') } as unknown as BridgeState)).toBe(false);
    expect(hasBridgeWaitingCard({ cards: cards.all() } as unknown as BridgeState)).toBe(true);
  });
});

describe('the "View together" button', () => {
  it('is on the card, in both languages', () => {
    publish(TRAP);
    expect(q('bridge-hidden-together')!.textContent).toBe('View together');
    setLang('ko');
    publish(TRAP, 1);
    expect(q('bridge-hidden-together')!.textContent).toBe('모아 보기');
  });

  it('builds nothing until it is pressed', () => {
    publish(TRAP);
    expect(buildSummary).not.toHaveBeenCalled();
    expect(q('bridge-hidden-picture')).toBeNull();
  });

  it('shows a busy state while the picture is built, then the picture as a thumbnail with Save', async () => {
    let done!: (p: typeof PICTURE) => void;
    buildSummary.mockReturnValue(new Promise((r) => (done = r)));
    publish(TRAP);
    click(q('bridge-hidden-together')!);
    expect(buildSummary).toHaveBeenCalledTimes(1);
    expect((buildSummary.mock.calls[0][0] as { tabId: number }).tabId).toBe(7);
    expect(q('bridge-hidden-busy')).not.toBeNull();
    expect((q('bridge-hidden-together') as HTMLButtonElement).disabled).toBe(true);
    done(PICTURE);
    await flush();
    expect(q('bridge-hidden-busy')).toBeNull();
    const img = q('bridge-hidden-picture') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(PICTURE.dataUrl);
    expect(q('bridge-hidden-save')!.textContent).toBe('Save');
  });

  it('opens the picture full size and closes it again', async () => {
    buildSummary.mockResolvedValue(PICTURE);
    publish(TRAP);
    click(q('bridge-hidden-together')!);
    await flush();
    expect(q('bridge-hidden-full')).toBeNull();
    click(q('bridge-hidden-picture')!);
    expect(q('bridge-hidden-full')).not.toBeNull();
    click(q('bridge-hidden-full-close')!);
    expect(q('bridge-hidden-full')).toBeNull();
  });

  it('Save downloads the picture as palinurus-hidden-<host>-<time>.png', async () => {
    buildSummary.mockResolvedValue(PICTURE);
    publish(TRAP);
    click(q('bridge-hidden-together')!);
    await flush();
    click(q('bridge-hidden-save')!);
    expect(download).toHaveBeenCalledTimes(1);
    const [name, dataUrl] = download.mock.calls[0] as [string, string];
    expect(name).toMatch(/^palinurus-hidden-love\.example-\d{8}-\d{4}\.png$/);
    expect(dataUrl).toBe(PICTURE.dataUrl);
  });

  it('says in one plain line, in both languages, when the picture could not be made, and lets the user try again', async () => {
    buildSummary.mockRejectedValueOnce(new Error('tab closed'));
    publish(TRAP);
    click(q('bridge-hidden-together')!);
    await flush();
    expect(q('bridge-hidden-error')!.textContent).toBe('The picture could not be made. Try again.');
    expect(q('bridge-hidden-picture')).toBeNull();
    expect((q('bridge-hidden-together') as HTMLButtonElement).disabled).toBe(false);
    setLang('ko');
    publish(TRAP, 1);
    buildSummary.mockRejectedValueOnce(new Error('x'));
    click(q('bridge-hidden-together')!);
    await flush();
    expect(q('bridge-hidden-error')!.textContent).toBe('그림을 만들지 못했습니다. 다시 눌러 보세요.');
  });

  it('drops the picture when the card goes away', async () => {
    buildSummary.mockResolvedValue(PICTURE);
    publish(TRAP);
    click(q('bridge-hidden-together')!);
    await flush();
    expect(q('bridge-hidden-picture')).not.toBeNull();
    publish(undefined);
    expect(q('bridge-hidden-card')).toBeNull();
    publish(TRAP);
    expect(q('bridge-hidden-picture')).toBeNull();
  });
});
