// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../src/lib/accounts';
import { setLang } from '../../src/lib/i18n';
import { NewSessionMenu } from '../../src/sidepanel/sessions/NewSessionMenu';
import { defaultAccountId, newSessionCandidates, type CandidateInput } from '../../src/sidepanel/sessions/newSessionCandidates';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const accounts: Account[] = [{ id: 'codex2', cli: 'codex', name: 'codex2', env: { CODEX_HOME: '/Users/me/.codex-second' } }];
const base: CandidateInput = {
  terminalEnabled: true,
  helperPresent: true,
  installedClis: ['codex', 'opencode'],
  accounts,
  providers: [{ id: 'p1', name: 'Ollama', model: 'qwen3:14b' }],
  open: [],
};

describe('NewSessionMenu', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onPickModel = vi.fn();
  const onPickCli = vi.fn();
  const onClose = vi.fn();
  const onOpenModelSettings = vi.fn();
  const show = (over: Partial<CandidateInput> = {}, extra: { settings?: boolean } = {}) =>
    act(() =>
      root.render(
        <NewSessionMenu
          candidates={newSessionCandidates({ ...base, ...over })}
          onPickModel={onPickModel}
          onPickCli={onPickCli}
          onClose={onClose}
          onOpenModelSettings={extra.settings ? onOpenModelSettings : undefined}
        />,
      ),
    );
  const item = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const key = (el: Element, k: string) => act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));

  beforeEach(() => {
    setLang('ko');
    [onPickModel, onPickCli, onClose, onOpenModelSettings].forEach((f) => f.mockReset());
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('lists models, then terminals grouped by CLI with the account override', () => {
    show();

    expect(host.querySelector('[role=menu]')).not.toBeNull();
    expect(item('new-model-p1').textContent).toContain('qwen3:14b');
    expect(host.querySelector('[data-testid=new-cli-codex]')!.textContent).toContain('CODEX_HOME=/Users/me/.codex-second');
    expect(item(`new-cli-${defaultAccountId('codex')}`).textContent).toContain('기본 계정');
    expect(host.textContent).toContain('새 터미널');
  });

  it('picks a model and an account', () => {
    show();

    act(() => item('new-model-p1').click());
    act(() => item('new-cli-codex2').click());

    expect(onPickModel).toHaveBeenCalledWith('p1');
    expect(onPickCli).toHaveBeenCalledWith('codex', 'codex2');
  });

  it('shows no terminal part when the helper is missing', () => {
    show({ helperPresent: false });

    expect(host.textContent).not.toContain('새 터미널');
    expect(host.querySelectorAll('[data-testid^=new-cli-]')).toHaveLength(0);
    expect(item('new-model-p1')).not.toBeNull();
  });

  it('dims a full account, says why, and does not start it', () => {
    const open = Array.from({ length: 5 }, () => ({ kind: 'cli' as const, accountId: 'codex2' }));
    show({ open });

    const full = item('new-cli-codex2');
    act(() => full.click());

    expect(full.getAttribute('aria-disabled')).toBe('true');
    expect(full.textContent).toContain('이 계정은 5개까지 열 수 있습니다');
    expect(full.getAttribute('aria-describedby')).toBeTruthy();
    expect(onPickCli).not.toHaveBeenCalled();
    expect(item(`new-cli-${defaultAccountId('codex')}`).getAttribute('aria-disabled')).toBeNull();
  });

  it('focuses the first item and walks the items with the arrow keys', () => {
    show();
    const items = [...host.querySelectorAll<HTMLElement>('[role=menuitem]')];

    expect(document.activeElement).toBe(items[0]);
    key(items[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    key(items[1]!, 'ArrowUp');
    key(items[0]!, 'ArrowUp');
    expect(document.activeElement).toBe(items.at(-1));
  });

  it('closes on Escape', () => {
    show();

    key(item('new-model-p1'), 'Escape');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers "모델 연결하기" when given a handler', () => {
    show({ providers: [] }, { settings: true });

    act(() => item('new-model-connect').click());

    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
  });

  it('says so when there is no model and no way to connect one', () => {
    show({ providers: [], terminalEnabled: false });

    expect(host.textContent).toContain('연결한 모델이 없습니다');
  });

  it('has only labelled groups and separators directly inside the menu', () => {
    show({ providers: [] }, { settings: false });

    const menu = host.querySelector('[role=menu]')!;
    const children = [...menu.children];
    expect(children.every((c) => ['group', 'separator'].includes(c.getAttribute('role') ?? ''))).toBe(true);
    for (const g of children.filter((c) => c.getAttribute('role') === 'group')) {
      const label = g.getAttribute('aria-labelledby');
      expect(label && host.querySelector(`[id="${label}"]`)?.textContent).toBeTruthy();
    }
    expect(menu.querySelector(':scope > h4, :scope > p')).toBeNull();
    expect(host.textContent).toContain('연결한 모델이 없습니다');
  });

  it('labels the model and terminal sections by their headings', () => {
    show();

    const groups = [...host.querySelectorAll<HTMLElement>('[role=menu] > [role=group]')];
    const names = groups.map((g) => host.querySelector(`[id="${g.getAttribute('aria-labelledby')}"]`)?.textContent);
    expect(names).toEqual(['연결한 모델', '새 터미널']);
  });

  it('gives Tab focus to one item only and moves it with focus', () => {
    show();
    const items = [...host.querySelectorAll<HTMLElement>('[role=menuitem]')];

    expect(items.map((i) => i.tabIndex)).toEqual([0, -1, -1, -1]);
    act(() => items[2]!.focus());
    expect(items.map((i) => i.tabIndex)).toEqual([-1, -1, 0, -1]);
  });

  it('closes on Tab and lets the browser move focus', () => {
    show();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });

    act(() => void item('new-model-p1').dispatchEvent(e));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(false);
  });

  it('goes to the last item on ArrowUp and the first on ArrowDown when nothing has focus', () => {
    show();
    const menu = host.querySelector('[role=menu]')!;
    const items = [...host.querySelectorAll<HTMLElement>('[role=menuitem]')];

    act(() => (document.activeElement as HTMLElement).blur());
    key(menu, 'ArrowUp');
    expect(document.activeElement).toBe(items.at(-1));

    act(() => (document.activeElement as HTMLElement).blur());
    key(menu, 'ArrowDown');
    expect(document.activeElement).toBe(items[0]);
  });

  it('wraps ArrowDown from the last item and uses Home and End', () => {
    show();
    const items = [...host.querySelectorAll<HTMLElement>('[role=menuitem]')];

    act(() => items.at(-1)!.focus());
    key(items.at(-1)!, 'ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    key(items[0]!, 'End');
    expect(document.activeElement).toBe(items.at(-1));
    key(items.at(-1)!, 'Home');
    expect(document.activeElement).toBe(items[0]);
  });

  it('reads a disabled reason once: as the description, hidden from the name', () => {
    const open = Array.from({ length: 5 }, () => ({ kind: 'cli' as const, accountId: 'codex2' }));
    show({ open });

    const full = item('new-cli-codex2');
    const reason = host.querySelector(`[id="${full.getAttribute('aria-describedby')}"]`)!;
    expect(reason.textContent).toBe('이 계정은 5개까지 열 수 있습니다');
    expect(reason.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps ids unique when two menus are on the page', () => {
    const open = Array.from({ length: 5 }, () => ({ kind: 'cli' as const, accountId: 'codex2' }));
    const second = document.createElement('div');
    document.body.append(second);
    const root2 = createRoot(second);
    const candidates = newSessionCandidates({ ...base, open });
    act(() => {
      root.render(<NewSessionMenu candidates={candidates} onPickModel={onPickModel} onPickCli={onPickCli} />);
      root2.render(<NewSessionMenu candidates={candidates} onPickModel={onPickModel} onPickCli={onPickCli} />);
    });

    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    act(() => root2.unmount());
    second.remove();
  });

  it('disables every terminal and says why once the helper total is reached', () => {
    const open = [...Array.from({ length: 4 }, () => ({ kind: 'cli' as const, accountId: 'codex2' })), ...Array.from({ length: 4 }, () => ({ kind: 'cli' as const, accountId: 'default:opencode' }))];
    show({ open });

    const cli = [...host.querySelectorAll<HTMLElement>('[data-testid^="new-cli-"][role=menuitem]')];
    expect(cli.length).toBe(3);
    expect(cli.every((b) => b.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(cli[0]!.textContent).toContain('터미널은 모두 합쳐 8개까지');
    act(() => cli[0]!.click());
    expect(onPickCli).not.toHaveBeenCalled();
  });

  it('marks a CLI whose folder protection failed with a red sign, and says why on hover; it can still be picked', () => {
    const red = { status: 'red' as const, reasons: ['샌드박스를 켤 수 없습니다'], needs_confirm: true };
    show({ protectionOf: { codex: red } });
    const codex = item(`new-cli-${defaultAccountId('codex')}`);
    const mark = codex.querySelector<HTMLElement>('[data-testid=new-cli-protection]')!;

    expect(mark.getAttribute('data-level')).toBe('red');
    expect(codex.title).toContain('보호 실패');
    expect(codex.title).toContain('샌드박스를 켤 수 없습니다');
    expect(codex.getAttribute('aria-description') ?? codex.getAttribute('aria-label') ?? '').toContain('보호 실패');
    expect(item('new-cli-codex2').querySelector('[data-testid=new-cli-protection]')).not.toBeNull();
    expect(item(`new-cli-${defaultAccountId('opencode')}`).querySelector('[data-testid=new-cli-protection]')).toBeNull();

    act(() => codex.click());
    expect(onPickCli).toHaveBeenCalledWith('codex', defaultAccountId('codex'));
  });
});
