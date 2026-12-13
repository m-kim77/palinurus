// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserRulesList } from '../../src/sidepanel/components/autoallow/UserRulesList';
import type { UserRule } from '../../src/lib/autoallow/user-rules';
import { setLang } from '../../src/lib/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rule: UserRule = { id: 'r1', site: 'https://shop.example.com', text: 'Subscribe', effect: 'allow' };

/** Sets a controlled input's value the way typing does, so React sees it. */
function typeInto(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

describe('UserRulesList', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = <T extends Element>(id: string) => host.querySelector<T>(`[data-testid=${id}]`)!;

  beforeEach(() => {
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('lists each rule with its site, text and effect', () => {
    act(() => root.render(<UserRulesList rules={[rule, { ...rule, id: 'r2', effect: 'refuse', site: '*.example.com', text: 'Delete' }]} onSave={vi.fn()} onRemove={vi.fn()} />));
    const rows = host.querySelectorAll('[data-testid=rule-row]');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('https://shop.example.com');
    expect(rows[0].textContent).toContain('Subscribe');
    expect(rows[0].textContent).toContain('바로 실행');
    expect(rows[1].textContent).toContain('항상 거절');
  });

  it('adds a rule from the form', async () => {
    const onSave = vi.fn(async () => ({ ok: true as const, rule }));
    act(() => root.render(<UserRulesList rules={[]} onSave={onSave} onRemove={vi.fn()} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    act(() => typeInto(q('rule-site'), '*.example.com'));
    act(() => typeInto(q('rule-text'), 'Subscribe'));
    act(() => typeInto(q('rule-effect'), 'ask'));
    await act(async () => q<HTMLButtonElement>('rule-save').click());
    expect(onSave).toHaveBeenCalledWith({ site: '*.example.com', text: 'Subscribe', effect: 'ask' });
    expect(host.querySelector('[data-testid=rule-site]')).toBeNull();
  });

  it('shows why a rule was not saved and keeps the form', async () => {
    const onSave = vi.fn(async () => ({ ok: false as const, error: 'nope' }));
    act(() => root.render(<UserRulesList rules={[]} onSave={onSave} onRemove={vi.fn()} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    await act(async () => q<HTMLButtonElement>('rule-save').click());
    expect(q('rule-error').textContent).toBe('nope');
    expect(q('rule-site')).not.toBeNull();
  });

  it('edits a rule in place, keeping its id', async () => {
    const onSave = vi.fn(async () => ({ ok: true as const, rule }));
    act(() => root.render(<UserRulesList rules={[rule]} onSave={onSave} onRemove={vi.fn()} />));
    act(() => q<HTMLButtonElement>('rule-edit').click());
    expect(q<HTMLInputElement>('rule-text').value).toBe('Subscribe');
    act(() => typeInto(q('rule-effect'), 'refuse'));
    await act(async () => q<HTMLButtonElement>('rule-save').click());
    expect(onSave).toHaveBeenCalledWith({ id: 'r1', site: 'https://shop.example.com', text: 'Subscribe', effect: 'refuse' });
  });

  it('fills the site with the current tab\'s site', async () => {
    const currentSite = vi.fn(async () => 'https://shop.example.com');
    act(() => root.render(<UserRulesList rules={[]} onSave={vi.fn()} onRemove={vi.fn()} currentSite={currentSite} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    await act(async () => q<HTMLButtonElement>('rule-site-current').click());
    expect(q<HTMLInputElement>('rule-site').value).toBe('https://shop.example.com');
    expect(host.querySelector('[data-testid=rule-error]')).toBeNull();
  });

  it('says so and keeps what was typed when the current tab is not a website', async () => {
    act(() => root.render(<UserRulesList rules={[]} onSave={vi.fn()} onRemove={vi.fn()} currentSite={async () => ''} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    act(() => typeInto(q('rule-site'), 'example.com'));
    await act(async () => q<HTMLButtonElement>('rule-site-current').click());
    expect(q<HTMLInputElement>('rule-site').value).toBe('example.com');
    expect(q('rule-error').textContent).toContain('웹사이트');
  });

  it('says so when the current tab cannot be read', async () => {
    act(() => root.render(<UserRulesList rules={[]} onSave={vi.fn()} onRemove={vi.fn()} currentSite={async () => Promise.reject(new Error('no tab'))} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    await act(async () => q<HTMLButtonElement>('rule-site-current').click());
    expect(q('rule-error').textContent).toContain('no tab');
  });

  it('offers no current-tab button when nothing can tell the current tab', () => {
    act(() => root.render(<UserRulesList rules={[]} onSave={vi.fn()} onRemove={vi.fn()} />));
    act(() => q<HTMLButtonElement>('rule-add').click());
    expect(host.querySelector('[data-testid=rule-site-current]')).toBeNull();
  });

  it('deletes a rule', async () => {
    const onRemove = vi.fn(async () => undefined);
    act(() => root.render(<UserRulesList rules={[rule]} onSave={vi.fn()} onRemove={onRemove} />));
    await act(async () => q<HTMLButtonElement>('rule-delete').click());
    expect(onRemove).toHaveBeenCalledWith('r1');
  });
});

describe('UserRulesList, reviewed', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('names the rule on its edit and delete buttons, marks whole-name rules and shows no control characters', () => {
    act(() => root.render(<UserRulesList rules={[{ ...rule, text: 'Sub‮scribe', exact: true }]} onSave={vi.fn()} onRemove={vi.fn()} />));
    expect(host.querySelector('[data-testid=rule-delete]')!.getAttribute('aria-label')).toContain('Subscribe');
    expect(host.querySelector('[data-testid=rule-edit]')!.getAttribute('aria-label')).toContain('Subscribe');
    expect(host.querySelector('[data-testid=rule-row]')!.textContent).toContain('이름 전체');
    expect(host.querySelector('[data-testid=rule-row]')!.textContent).not.toContain('‮');
  });

  it('saves with Enter from a field', async () => {
    const onSave = vi.fn(async () => ({ ok: true as const, rule }));
    act(() => root.render(<UserRulesList rules={[rule]} onSave={onSave} onRemove={vi.fn()} />));
    act(() => host.querySelector<HTMLButtonElement>('[data-testid=rule-edit]')!.click());
    await act(async () => host.querySelector('form[data-testid=rule-form]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
