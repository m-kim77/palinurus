// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { GITHUB_SPONSORS_URL, KAKAOPAY_URL, KOFI_URL, SupportSection } from '../../src/sidepanel/components/settings/SupportSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the support section at the bottom of Settings', () => {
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

  it('links to GitHub Sponsors, Ko-fi and KakaoPay in a new tab and shows the KakaoPay QR', () => {
    act(() => root.render(<SupportSection />));
    const kofi = host.querySelector<HTMLAnchorElement>('[data-testid="support-kofi"]')!;
    const kakao = host.querySelector<HTMLAnchorElement>('[data-testid="support-kakaopay"]')!;
    const github = host.querySelector<HTMLAnchorElement>('[data-testid="support-github"]')!;
    expect(github.href).toBe(GITHUB_SPONSORS_URL);
    expect(kofi.href).toBe(KOFI_URL);
    expect(kakao.href).toBe(KAKAOPAY_URL);
    for (const a of [github, kofi, kakao]) {
      expect(a.target).toBe('_blank');
      expect(a.rel).toBe('noreferrer');
    }
    const qr = host.querySelector<HTMLImageElement>('img.support-qr')!;
    expect(qr.alt).toBe('카카오페이 송금 QR 코드');
    expect(qr.getAttribute('src')).toMatch(/kakaopay-qr/);
  });
});
