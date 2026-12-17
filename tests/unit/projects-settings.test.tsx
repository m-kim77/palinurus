// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FolderSource } from '../../src/lib/files/store';
import { setLang } from '../../src/lib/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const local: Record<string, unknown> = {};
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: structuredClone(local[key]) }),
      set: async (items: Record<string, unknown>) => void Object.assign(local, structuredClone(items)),
    },
  },
});

/** A directory handle whose identity is its `entry`: two handles with the same entry are the same folder. */
interface FakeHandle extends FileSystemDirectoryHandle {
  entry: string;
}
function fakeHandle(name: string, entry = name): FakeHandle {
  return { kind: 'directory', name, entry, isSameEntry: async (other: FileSystemHandle) => (other as FakeHandle).entry === entry } as unknown as FakeHandle;
}

interface Stored {
  handle: FakeHandle;
  permission: 'granted' | 'prompt';
  projectOnly: boolean;
}
const handles = new Map<string, Stored>();
const requestHandlePermission = vi.fn(async (h: FileSystemDirectoryHandle) => {
  for (const s of handles.values()) if (s.handle === h) s.permission = 'granted';
  return true;
});

vi.mock('../../src/lib/files/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/files/store')>()),
  supportsDirectoryPicker: () => true,
  saveProjectHandle: async (h: FakeHandle) => {
    const id = `h${handles.size + 1}`;
    handles.set(id, { handle: h, permission: 'granted', projectOnly: true });
    return id;
  },
  loadStoredHandle: async (id: string) => handles.get(id),
  dropProjectHandle: async (id: string) => {
    if (handles.get(id)?.projectOnly) handles.delete(id);
  },
  requestHandlePermission: (h: FileSystemDirectoryHandle) => requestHandlePermission(h),
}));

const { ProjectsAndFolders } = await import('../../src/sidepanel/components/settings/ProjectsAndFolders');
const { loadProjects } = await import('../../src/lib/projects/store');

const showDirectoryPicker = vi.fn<() => Promise<FileSystemDirectoryHandle>>();
vi.stubGlobal('showDirectoryPicker', showDirectoryPicker);

let host: HTMLDivElement;
let root: Root;

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const all = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
const text = () => host.textContent ?? '';

async function render(folders: FolderSource[] = []) {
  await act(async () => root.render(<ProjectsAndFolders folders={folders} reload={async () => {}} />));
}

async function click(el: HTMLElement | null) {
  expect(el).not.toBeNull();
  await act(async () => el!.click());
}

async function type(el: HTMLInputElement | null, value: string) {
  expect(el).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function create(name: string) {
  await type(q<HTMLInputElement>('[data-testid=project-create-input]'), name);
  await click(q('[data-testid=project-create-submit]'));
}

async function addFolder(h: FileSystemDirectoryHandle, card = 0) {
  showDirectoryPicker.mockResolvedValueOnce(h);
  await click(all('[data-testid=project-add-folder]')[card]);
}

beforeEach(async () => {
  setLang('ko');
  for (const k of Object.keys(local)) delete local[k];
  handles.clear();
  showDirectoryPicker.mockReset();
  requestHandlePermission.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await render();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('프로젝트와 폴더 settings', () => {
  it('says registering is not allowing, and that access is chosen when a session starts', () => {
    expect(q('[data-testid=projects-hint]')?.textContent).toContain('읽을 수 있게 되지는 않습니다');
    expect(q('[data-testid=projects-hint]')?.textContent).toContain('세션을 시작할 때');
    expect(text()).toContain('프로젝트가 없습니다.');
  });

  it('creates a project and keeps it in storage', async () => {
    await create('  쇼핑몰  ');
    expect(all('[data-testid=project-name]').map((e) => e.textContent)).toEqual(['쇼핑몰']);
    expect((await loadProjects()).projects.map((p) => p.name)).toEqual(['쇼핑몰']);
    expect(q<HTMLInputElement>('[data-testid=project-create-input]')!.value).toBe('');
  });

  it('shows a name the model refuses next to the field and creates nothing', async () => {
    await create('   ');
    expect(q('[data-testid=project-create-error]')?.textContent).toContain('프로젝트 이름');
    await create('x'.repeat(81));
    expect(q('[data-testid=project-create-error]')?.textContent).toContain('80자');
    await create('a\u202eb');
    expect(q('[data-testid=project-create-error]')).not.toBeNull();
    expect((await loadProjects()).projects).toEqual([]);
  });

  it('refuses a second project with the same name', async () => {
    await create('Shop');
    await create('shop');
    expect(q('[data-testid=project-create-error]')?.textContent).toContain('같은 이름');
    expect(all('[data-testid=project-card]')).toHaveLength(1);
  });

  it('renames a project, and keeps the form with a message when the name is bad', async () => {
    await create('Shop');
    await click(q('[data-testid=project-rename]'));
    await type(q<HTMLInputElement>('[data-testid=project-rename-input]'), '');
    await click(q('[data-testid=project-rename-submit]'));
    expect(q('[data-testid=project-rename-error]')?.textContent).toContain('프로젝트 이름');
    expect((await loadProjects()).projects[0].name).toBe('Shop');

    await type(q<HTMLInputElement>('[data-testid=project-rename-input]'), 'Store');
    await click(q('[data-testid=project-rename-submit]'));
    expect(q('[data-testid=project-name]')?.textContent).toBe('Store');
    expect(q('[data-testid=project-rename-form]')).toBeNull();
    expect((await loadProjects()).projects[0].name).toBe('Store');
  });

  it('adds a picked folder as "사용 안 함" and stores its handle id, not a path', async () => {
    await create('Shop');
    await addFolder(fakeHandle('docs'));
    expect(all('[data-testid=project-folder]')).toHaveLength(1);
    expect(q('[data-testid=project-folder]')?.textContent).toContain('docs');
    expect(q('[data-testid=project-folder-rights]')?.textContent).toBe('사용 안 함');
    const folder = (await loadProjects()).projects[0].folders[0];
    expect(folder).toMatchObject({ name: 'docs', handleId: 'h1' });
    expect(folder.path).toBeUndefined();
    expect(showDirectoryPicker).toHaveBeenCalledWith(expect.objectContaining({ mode: 'read' }));
  });

  it('does not add the same folder twice to one project, but allows it in another', async () => {
    await create('Shop');
    await create('Blog');
    await addFolder(fakeHandle('docs', 'same'), 0);
    await addFolder(fakeHandle('docs-again', 'same'), 0);
    expect(all('[data-testid=project-card]')[0].querySelectorAll('[data-testid=project-folder]')).toHaveLength(1);
    expect(q('[data-testid=project-error]')?.textContent).toContain('이미 이 프로젝트에 있는 폴더');
    expect(handles.size).toBe(1);

    await addFolder(fakeHandle('docs', 'same'), 1);
    expect(all('[data-testid=project-card]')[1].querySelectorAll('[data-testid=project-folder]')).toHaveLength(1);
  });

  it('numbers folders that share a name but are different folders', async () => {
    await create('Shop');
    await addFolder(fakeHandle('docs', 'a'));
    await addFolder(fakeHandle('docs', 'b'));
    await addFolder(fakeHandle('Docs', 'c'));
    expect(all('.proj-folder-name').map((e) => e.textContent)).toEqual(['📁 docs', '📁 docs (2)', '📁 Docs (3)']);
    expect((await loadProjects()).projects[0].folders.map((f) => f.name)).toEqual(['docs', 'docs', 'Docs']);
  });

  it('leaves no trace when the picker is cancelled', async () => {
    await create('Shop');
    showDirectoryPicker.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    await click(q('[data-testid=project-add-folder]'));
    expect(q('[data-testid=project-error]')).toBeNull();
    expect(all('[data-testid=project-folder]')).toHaveLength(0);
    expect(handles.size).toBe(0);
  });

  it('shows a picker failure inline', async () => {
    await create('Shop');
    showDirectoryPicker.mockRejectedValueOnce(new Error('폴더를 열 수 없습니다'));
    await click(q('[data-testid=project-add-folder]'));
    expect(q('[data-testid=project-error]')?.textContent).toContain('폴더를 열 수 없습니다');
  });

  it('refuses a folder name the model rejects and does not keep its handle', async () => {
    await create('Shop');
    await addFolder(fakeHandle(''));
    expect(q('[data-testid=project-error]')?.textContent).toContain('폴더 이름');
    expect(all('[data-testid=project-folder]')).toHaveLength(0);
    expect(handles.size).toBe(0);
  });

  it('removes a folder and drops the handle only this project used', async () => {
    await create('Shop');
    await addFolder(fakeHandle('docs'));
    await click(q('[data-testid=project-folder-remove]'));
    expect(all('[data-testid=project-folder]')).toHaveLength(0);
    expect((await loadProjects()).projects[0].folders).toEqual([]);
    expect(handles.size).toBe(0);
  });

  it('asks before deleting a project, and a cancel keeps everything', async () => {
    await create('Shop');
    await addFolder(fakeHandle('docs'));
    await click(q('[data-testid=project-delete]'));
    expect(q('[data-testid=project-delete-confirm]')?.textContent).toContain('"Shop"');
    expect((await loadProjects()).projects).toHaveLength(1);

    await click(q('[data-testid=project-delete-no]'));
    expect(q('[data-testid=project-delete-confirm]')).toBeNull();
    expect(all('[data-testid=project-card]')).toHaveLength(1);

    await click(q('[data-testid=project-delete]'));
    await click(q('[data-testid=project-delete-yes]'));
    expect(all('[data-testid=project-card]')).toHaveLength(0);
    expect((await loadProjects()).projects).toEqual([]);
    expect(handles.size).toBe(0);
    expect(text()).toContain('프로젝트가 없습니다.');
  });

  it('offers "다시 허용" for a folder whose permission was lost, and shows a vanished one as disconnected', async () => {
    await create('Shop');
    await addFolder(fakeHandle('docs', 'a'));
    await addFolder(fakeHandle('photos', 'b'));
    handles.get('h1')!.permission = 'prompt';
    handles.delete('h2');
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(all('[data-testid=project-folder-allow]')).toHaveLength(1);
    expect(q('[data-testid=project-folder-allow]')?.textContent).toBe('다시 허용');
    expect(q('[data-testid=project-folder-lost]')?.textContent).toBe('연결 끊김');

    await click(q('[data-testid=project-folder-allow]'));
    expect(requestHandlePermission).toHaveBeenCalledTimes(1);
    expect(all('[data-testid=project-folder-allow]')).toHaveLength(0);
  });

  it('puts a connected folder into a project without migrating anything by itself', async () => {
    const legacyHandle = fakeHandle('notes', 'n');
    handles.set('legacy1', { handle: legacyHandle, permission: 'granted', projectOnly: false });
    const folder: FolderSource = { id: 'legacy1', name: 'notes', kind: 'handle', handle: legacyHandle, permission: 'granted', addedAt: 1 };

    await render([folder]);
    expect(all('[data-testid=folder-card]')).toHaveLength(1);
    expect((await loadProjects()).projects).toEqual([]);
    expect(q<HTMLSelectElement>('[data-testid=folder-to-project]')!.disabled).toBe(true);

    await create('Shop');
    const select = q<HTMLSelectElement>('[data-testid=folder-to-project]')!;
    expect(select.disabled).toBe(false);
    await act(async () => {
      select.value = (await loadProjects()).projects[0].id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(q('[data-testid=folder-to-project-note]')?.textContent).toContain('사용 안 함');
    expect((await loadProjects()).projects[0].folders[0]).toMatchObject({ name: 'notes', handleId: 'legacy1' });
    expect(all('[data-testid=project-folder]')).toHaveLength(1);
    expect(all('[data-testid=folder-card]')).toHaveLength(1);

    await click(q('[data-testid=project-folder-remove]'));
    expect(handles.has('legacy1')).toBe(true);
  });

  it('does not put a connected folder into the same project twice', async () => {
    const legacyHandle = fakeHandle('notes', 'n');
    handles.set('legacy1', { handle: legacyHandle, permission: 'granted', projectOnly: false });
    const folder: FolderSource = { id: 'legacy1', name: 'notes', kind: 'handle', handle: legacyHandle, permission: 'granted', addedAt: 1 };
    await render([folder]);
    await create('Shop');
    const projectId = (await loadProjects()).projects[0].id;
    for (let i = 0; i < 2; i++) {
      const select = q<HTMLSelectElement>('[data-testid=folder-to-project]')!;
      await act(async () => {
        select.value = projectId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    expect(q('[data-testid=folder-to-project-error]')?.textContent).toContain('이미 "Shop"');
    expect((await loadProjects()).projects[0].folders).toHaveLength(1);
  });
});
