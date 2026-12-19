// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { laneGrantOf, setLaneGrant } from '../../src/lib/files/rights';
import type { FolderSource } from '../../src/lib/files/store';
import { setLang } from '../../src/lib/i18n';
import { createProject, loadProjects, registerFolder } from '../../src/lib/projects/store';
import { ProjectRow } from '../../src/sidepanel/sessions/ProjectRow';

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

interface FakeHandle extends FileSystemDirectoryHandle {
  entry: string;
}
const fakeHandle = (name: string, entry = name) =>
  ({ kind: 'directory', name, entry, isSameEntry: async (o: FileSystemHandle) => (o as FakeHandle).entry === entry }) as unknown as FakeHandle;

interface Stored {
  handle: FakeHandle;
  permission: 'granted' | 'prompt';
  projectOnly: boolean;
}
const handles = new Map<string, Stored>();
const saveProjectHandle = vi.fn(async (h: FakeHandle) => {
  const id = `h${handles.size + 1}`;
  handles.set(id, { handle: h, permission: 'granted', projectOnly: true });
  return id;
});
const refreshProjectFolders = vi.fn(async () => {});
const showDirectoryPicker = vi.fn<() => Promise<FileSystemDirectoryHandle>>();
vi.stubGlobal('showDirectoryPicker', showDirectoryPicker);

vi.mock('../../src/lib/files/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/files/store')>()),
  supportsDirectoryPicker: () => true,
  saveProjectHandle: (h: FakeHandle) => saveProjectHandle(h),
  loadStoredHandle: async (id: string) => handles.get(id),
  dropProjectHandle: async (id: string) => void handles.delete(id),
  requestHandlePermission: async () => true,
  refreshProjectFolders: () => refreshProjectFolders(),
}));

let host: HTMLDivElement;
let root: Root;
const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const all = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];

async function render(props: { laneId?: string; running?: boolean; connected?: FolderSource[] } = {}) {
  await act(async () => root.render(<ProjectRow laneId={props.laneId ?? 'lane-1'} running={props.running ?? false} connected={props.connected ?? []} />));
}
const click = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull();
  await act(async () => el!.click());
};
async function pickProject(id: string) {
  await act(async () => {
    const select = q<HTMLSelectElement>('[data-testid=rights-project]')!;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, id);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const option = (folder: string, level: string) => q<HTMLOptionElement>(`[data-testid="rights-${folder}-${level}"]`);
const choose = (folder: string, level: string) => act(async () => {
  const select = q<HTMLSelectElement>(`[data-testid="rights-level-${folder}"]`)!;
  select.value = level;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

/** A project "shop" with two registered folders. */
async function seed() {
  const { id: projectId } = await createProject('shop');
  const ids: string[] = [];
  for (const name of ['docs', 'photos']) {
    const handleId = await saveProjectHandle(fakeHandle(name));
    ids.push((await registerFolder(projectId, { name, handleId })).id);
  }
  saveProjectHandle.mockClear();
  return { projectId, docs: ids[0], photos: ids[1] };
}

async function openSheet(projectId?: string) {
  await click(q('[data-testid=project-row-open]'));
  await flush();
  if (projectId) {
    await pickProject(projectId);
    await flush();
  }
}

beforeEach(() => {
  setLang('ko');
  for (const k of Object.keys(local)) delete local[k];
  handles.clear();
  saveProjectHandle.mockClear();
  refreshProjectFolders.mockClear();
  showDirectoryPicker.mockReset();
  setLaneGrant('lane-1', undefined);
  setLaneGrant('lane-2', undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('the project row and the folder-rights sheet', () => {
  it('says "프로젝트 없음" before a project is applied', async () => {
    await render();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('프로젝트 없음');
    expect(laneGrantOf('lane-1')).toBeUndefined();
  });

  it('applies the picked rights as the lane grant, shows them on the row and remembers them', async () => {
    const { projectId, docs, photos } = await seed();
    await render();
    await openSheet(projectId);
    expect(option(docs, 'off')?.selected).toBe(true);
    await choose(docs, 'rw');
    await choose(photos, 'ro');
    await click(q('[data-testid=rights-apply]'));
    await flush();

    expect(q('[data-testid=rights-sheet]')).toBeNull();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('shop · 폴더 2개');
    expect(q('[data-testid=project-row-rights]')?.textContent).toContain('docs 읽기 및 쓰기');
    expect(laneGrantOf('lane-1')?.folders.map((f) => [f.sourceId, f.level])).toEqual([['h1', 'rw'], ['h2', 'ro']]);
    expect(refreshProjectFolders).toHaveBeenCalled();
    expect((await loadProjects()).remembered[projectId]).toEqual({ [docs]: 'rw', [photos]: 'ro' });
  });

  it('prefills a second session of the same project with what was last applied', async () => {
    const { projectId, docs, photos } = await seed();
    await render();
    await openSheet(projectId);
    await choose(docs, 'rw');
    await choose(photos, 'ro');
    await click(q('[data-testid=rights-apply]'));
    await flush();

    // Another conversation tab: a fresh row, same project.
    await act(async () => root.render(<ProjectRow key="second" laneId="lane-2" running={false} connected={[]} />));
    await openSheet(projectId);
    expect(option(docs, 'rw')?.selected).toBe(true);
    expect(option(photos, 'ro')?.selected).toBe(true);
    // The first session keeps its own, and the second has none until it applies.
    expect(laneGrantOf('lane-1')?.folders.map((f) => f.level)).toEqual(['rw', 'ro']);
    expect(laneGrantOf('lane-2')).toBeUndefined();
  });

  it('leaves no trace on cancel: nothing stored, no grant, no handle kept', async () => {
    const { projectId, docs } = await seed();
    const before = structuredClone(local);
    const handlesBefore = handles.size;
    await render();
    await openSheet(projectId);
    await choose(docs, 'rw');
    showDirectoryPicker.mockResolvedValueOnce(fakeHandle('extra'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect(all('[data-testid=rights-folder]')).toHaveLength(3);
    await click(q('[data-testid=rights-cancel]'));

    expect(q('[data-testid=rights-sheet]')).toBeNull();
    expect(local).toEqual(before);
    expect(handles.size).toBe(handlesBefore);
    expect(saveProjectHandle).not.toHaveBeenCalled();
    expect(laneGrantOf('lane-1')).toBeUndefined();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('프로젝트 없음');
  });

  it('treats a cancelled folder picker as nothing happening', async () => {
    const { projectId } = await seed();
    await render();
    await openSheet(projectId);
    showDirectoryPicker.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect(q('[data-testid=rights-error]')).toBeNull();
    expect(all('[data-testid=rights-folder]')).toHaveLength(2);
  });

  it('refuses a folder the project already has, and one picked twice', async () => {
    const { projectId } = await seed();
    await render();
    await openSheet(projectId);
    showDirectoryPicker.mockResolvedValueOnce(fakeHandle('docs-again', 'docs'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect(q('[data-testid=rights-error]')?.textContent).toContain('이미 이 프로젝트에 있는 폴더');

    showDirectoryPicker.mockResolvedValueOnce(fakeHandle('new'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect(q('[data-testid=rights-error]')).toBeNull();
    showDirectoryPicker.mockResolvedValueOnce(fakeHandle('new-too', 'new'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect(all('[data-testid=rights-folder]')).toHaveLength(3);
    expect(q('[data-testid=rights-error]')?.textContent).toContain('이미 이 프로젝트에 있는 폴더');
  });

  it('registers a picked folder only on Apply, reusing the stored handle of a connected folder', async () => {
    const { projectId } = await seed();
    const connectedHandle = fakeHandle('shared');
    handles.set('conn-1', { handle: connectedHandle, permission: 'granted', projectOnly: false });
    const connected: FolderSource[] = [{ id: 'conn-1', name: 'shared', kind: 'handle', handle: connectedHandle, permission: 'granted', addedAt: 0 }];
    await render({ connected });
    await openSheet(projectId);
    showDirectoryPicker.mockResolvedValueOnce(fakeHandle('shared-picked', 'shared'));
    await click(q('[data-testid=rights-add-folder]'));
    await flush();
    expect((await loadProjects()).projects[0].folders).toHaveLength(2);
    await choose('new-1', 'ro');
    await click(q('[data-testid=rights-apply]'));
    await flush();

    const folders = (await loadProjects()).projects[0].folders;
    expect(folders.map((f) => f.handleId)).toEqual(['h1', 'h2', 'conn-1']);
    expect(saveProjectHandle).not.toHaveBeenCalled();
    expect(laneGrantOf('lane-1')?.folders.map((f) => [f.sourceId, f.level])).toEqual([['h1', 'off'], ['h2', 'off'], ['conn-1', 'ro']]);
  });

  it('while running, offers no higher choice and applies a lowering at once', async () => {
    const { projectId, docs, photos } = await seed();
    await render();
    await openSheet(projectId);
    await choose(docs, 'rw');
    await choose(photos, 'ro');
    await click(q('[data-testid=rights-apply]'));
    await flush();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('shop · 폴더 2개');

    await render({ running: true });
    await openSheet();
    expect(q('[data-testid=rights-running-note]')).not.toBeNull();
    expect(q<HTMLSelectElement>('[data-testid=rights-project]')?.disabled).toBe(true);
    expect(option(photos, 'rw')?.disabled).toBe(true);
    expect(option(photos, 'ro')?.disabled).toBe(false);
    expect(option(docs, 'rw')?.disabled).toBe(false);
    expect(q('[data-testid=rights-add-folder]')).toBeNull();
    await choose(docs, 'ro');
    await choose(photos, 'off');
    await click(q('[data-testid=rights-apply]'));
    await flush();
    expect(laneGrantOf('lane-1')?.folders.map((f) => f.level)).toEqual(['ro', 'off']);
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('shop · 폴더 1개');
  });

  it('holds a growth back if the run started while the sheet was open', async () => {
    const { projectId, docs, photos } = await seed();
    await render();
    await openSheet(projectId);
    await choose(docs, 'ro');
    await choose(photos, 'rw');
    // The run starts now: the sheet is still open when Apply is pressed.
    await render({ running: true });
    await click(q('[data-testid=rights-apply]'));
    await flush();
    expect(laneGrantOf('lane-1')?.folders.map((f) => f.level)).toEqual(['off', 'off']);
  });
});

describe('taking the project away', () => {
  it('"프로젝트 없음" over an applied project clears the lane grant and the row', async () => {
    const { projectId, docs } = await seed();
    await render();
    await openSheet(projectId);
    await choose(docs, 'ro');
    await click(q('[data-testid=rights-apply]'));
    await flush();
    expect(laneGrantOf('lane-1')).toBeDefined();

    await openSheet();
    await pickProject('');
    expect(q<HTMLButtonElement>('[data-testid=rights-apply]')?.disabled).toBe(false);
    await click(q('[data-testid=rights-apply]'));
    await flush();
    expect(q('[data-testid=rights-sheet]')).toBeNull();
    expect(laneGrantOf('lane-1')).toBeUndefined();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('프로젝트 없음');
  });

  it('keeps Apply off when there is nothing to take away', async () => {
    await render();
    await openSheet();
    expect(q<HTMLButtonElement>('[data-testid=rights-apply]')?.disabled).toBe(true);
  });
});
