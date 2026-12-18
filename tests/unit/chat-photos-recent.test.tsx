// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { AllSessionsMenu, type RecentChat } from '../../src/sidepanel/sessions/AllSessionsMenu';
import { photoRefusal } from '../../src/sidepanel/sessions/photos';
import { SessionPhotoRow } from '../../src/sidepanel/sessions/SessionPhotoRow';
import { Item } from '../../src/sidepanel/components/ChatItem';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('a direct chat\'s photo previews, answer header, divider and instruction items; recent conversations', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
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

  it('photos waiting in the composer show as previews that can be removed or opened large', () => {
    const onRemove = vi.fn();
    act(() => root.render(<SessionPhotoRow photos={[{ id: '0', name: 'a.png', url: 'data:image/png;base64,AA' }, { id: '2', name: 'b.png', url: 'data:image/png;base64,BB' }]} onRemove={onRemove} />));
    expect(host.querySelectorAll('.ss-photo img')).toHaveLength(2);
    act(() => void q('session-photo-remove-2')!.click());
    expect(onRemove).toHaveBeenCalledWith('2');
    act(() => void host.querySelector<HTMLElement>('.ss-photo-open')!.click());
    expect(q('session-photo-big')).not.toBeNull();
    act(() => void q('session-photo-big')!.click());
    expect(q('session-photo-big')).toBeNull();
  });

  it('chat photos follow the same limits as a CLI session\'s: 4, png jpeg webp gif, 10 MB', () => {
    expect(photoRefusal({ type: 'image/png', size: 1000 }, 3)).toBeUndefined();
    expect(photoRefusal({ type: 'image/png', size: 1000 }, 4)).toMatch(/4장/);
    expect(photoRefusal({ type: 'image/bmp', size: 1000 }, 0)).toMatch(/png, jpeg, webp, gif/);
    expect(photoRefusal({ type: 'image/webp', size: 10 * 1024 * 1024 + 1 }, 0)).toMatch(/10 MB/);
  });

  it('after a reload the pictures are gone, and the bubble says how many photos were sent instead of staying empty', () => {
    act(() => root.render(<Item item={{ id: 1, kind: 'user', text: 'look', attachments: ['a.png', 'b.png'], photoCount: 2 }} photos={[]} />));
    expect(host.querySelectorAll('[data-testid=msg-photos] img')).toHaveLength(0);
    expect(q('msg-photos-gone')?.textContent).toBe('사진 2장');
  });

  it('shows no placeholder while the pictures are held, for a text-only message, or outside the session screen', () => {
    act(() => root.render(<Item item={{ id: 1, kind: 'user', text: 'look', attachments: ['a.png'], photoCount: 1 }} photos={[{ name: 'a.png', url: 'data:image/png;base64,AA' }]} />));
    expect(q('msg-photos-gone')).toBeNull();
    act(() => root.render(<Item item={{ id: 2, kind: 'user', text: 'hi', attachments: [] }} photos={[]} />));
    expect(q('msg-photos-gone')).toBeNull();
    act(() => root.render(<Item item={{ id: 3, kind: 'user', text: 'look', attachments: ['a.png'], photoCount: 1 }} />));
    expect(q('msg-photos-gone')).toBeNull();
  });

  it('the sent bubble shows the pictures, and a click on one opens it', () => {
    const open = vi.fn();
    act(() => root.render(<Item item={{ id: 1, kind: 'user', text: 'look', attachments: ['a.png'] }} photos={[{ name: 'a.png', url: 'data:image/png;base64,AA' }]} onOpenPhoto={open} />));
    expect(host.querySelectorAll('[data-testid=msg-photos] img')).toHaveLength(1);
    act(() => void host.querySelector<HTMLElement>('.msg-photo')!.click());
    expect(open).toHaveBeenCalledWith({ name: 'a.png', url: 'data:image/png;base64,AA' });
  });

  it('an answer\'s header names the model and says API or local; a divider says where the model changed', () => {
    act(() => root.render(<Item item={{ id: 2, kind: 'assistant', text: 'hi', model: { name: 'Ollama', model: 'qwen3:14b', local: true } }} />));
    expect(q('msg-model')!.textContent).toBe('qwen3:14b로컬');
    act(() => root.render(<Item item={{ id: 3, kind: 'assistant', text: 'hi', model: { name: 'OpenAI', model: 'gpt-x', local: false } }} />));
    expect(q('msg-model')!.textContent).toBe('gpt-xAPI');
    act(() => root.render(<Item item={{ id: 4, kind: 'divider', model: { name: 'Ollama', model: 'qwen3:14b', local: true } }} />));
    expect(q('model-divider')!.textContent).toBe('여기부터 Ollama · qwen3:14b · 앞 대화를 이어받음');
    // An answer with no header (the session screen off) stays as it was.
    act(() => root.render(<Item item={{ id: 5, kind: 'assistant', text: 'hi' }} />));
    expect(q('msg-model')).toBeNull();
  });

  it('an instruction shows waiting until the run takes it up, and says plainly when it was not delivered', () => {
    for (const [state, word] of [['pending', '대기'], ['applied', '반영됨'], ['discarded', '전달 안 됨']] as const) {
      act(() => root.render(<Item item={{ id: 6, kind: 'guidance', mode: 'change', text: '가격만', state }} />));
      expect(q('guidance-state')!.textContent).toBe(word);
      expect(q('msg-guidance')!.getAttribute('data-state')).toBe(state);
    }
    expect(host.textContent).toContain('남은 작업 변경');
    expect(host.textContent).toContain('새 실행으로 보내지 않습니다');
  });

  it('the ▾ list shows the recent chats, marks the open ones and hands the choice back', () => {
    const recent: RecentChat[] = [
      { id: 'chat_a', title: '쇼핑몰 가격 비교', updatedAt: Date.UTC(2026, 11, 17), open: true },
      { id: 'chat_b', title: '두 번째 대화', updatedAt: Date.UTC(2026, 11, 16), open: false },
    ];
    const onOpenRecent = vi.fn();
    const onClose = vi.fn();
    act(() => root.render(<AllSessionsMenu tabs={[]} activeId={undefined} onSelect={() => {}} recent={recent} onOpenRecent={onOpenRecent} onClose={onClose} />));
    expect(q('recent-chat-chat_a')!.textContent).toContain('쇼핑몰 가격 비교');
    expect(q('recent-chat-chat_a')!.textContent).toContain('열림');
    expect(q('recent-chat-chat_b')!.getAttribute('data-open')).toBeNull();
    act(() => void q('recent-chat-chat_b')!.click());
    expect(onOpenRecent).toHaveBeenCalledWith('chat_b');
    expect(onClose).toHaveBeenCalled();
  });

  it('with no recent list given (the CLI row, or the screen off) the section is not there', () => {
    act(() => root.render(<AllSessionsMenu tabs={[]} activeId={undefined} onSelect={() => {}} onClose={() => {}} />));
    expect(q('recent-chats')).toBeNull();
  });
});
