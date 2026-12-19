// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { laneFolderRights, laneGrantOf, setLaneGrant } from '../../src/lib/files/rights';
import type { FolderSource } from '../../src/lib/files/store';
import { setLang } from '../../src/lib/i18n';
import { createProject, registerFolder } from '../../src/lib/projects/store';
import { dropLaneRights, laneRightsKey, loadLaneRights, parseLaneRights, saveLaneRights } from '../../src/sidepanel/sessions/lane-rights-state';
import { ProjectRow } from '../../src/sidepanel/sessions/ProjectRow';
import type { SessionRef } from '../../src/sidepanel/sessions/ui-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
/** While set, reading the session storage waits for it (a reload whose restore has not finished). */
let sessionGate: Promise<void> | undefined;
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: structuredClone(local[key]) }),
      set: async (items: Record<string, unknown>) => void Object.assign(local, structuredClone(items)),
    },
    session: {
      get: async (key: string) => {
        await sessionGate;
        return { [key]: structuredClone(session[key]) };
      },
      set: async (items: Record<string, unknown>) => void Object.assign(session, structuredClone(items)),
      remove: async (key: string) => void delete session[key],
    },
  },
});

const refreshProjectFolders = vi.fn(async (_ids: readonly string[]) => {});
const resolved = new Map<string, FolderSource>();
vi.mock('../../src/lib/files/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/files/store')>()),
  supportsDirectoryPicker: () => true,
  loadStoredHandle: async (id: string) => ({ handle: { kind: 'directory', name: id } as FileSystemDirectoryHandle, permission: 'granted', projectOnly: true }),
  refreshProjectFolders: (ids: readonly string[]) => refreshProjectFolders(ids),
  projectFolderOf: (id: string) => resolved.get(id),
}));

const ref: SessionRef = { kind: 'chat', conversationId: 'conv-1', viewId: 'v1' };
const folderSource = (id: string): FolderSource => ({ id, name: id, kind: 'handle', handle: {} as FileSystemDirectoryHandle, permission: 'granted', addedAt: 0 });

let host: HTMLDivElement;
let root: Root;
const q = (sel: string) => host.querySelector<HTMLElement>(sel);
const chooseLevel = (id: string, level: string) => act(async () => {
  const select = q(`[data-testid="rights-level-${id}"]`) as HTMLSelectElement;
  select.value = level;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const render = (props: { laneId?: string; keepAs?: SessionRef | null; external?: boolean; running?: boolean }) =>
  act(async () => root.render(<ProjectRow laneId={props.laneId ?? 'lane-1'} running={props.running ?? false} connected={[]} keepAs={props.keepAs} external={props.external} />));
const rightsOf = (lane: string, connected: FolderSource[] = []) => laneFolderRights(lane, { enabled: () => true, connected: () => connected })();

/** Registers project "shop" with folders docs (h-docs, read only saved) and photos (h-photos, off). */
async function seedSaved() {
  const { id: projectId } = await createProject('shop');
  const docs = (await registerFolder(projectId, { name: 'docs', handleId: 'h-docs' })).id;
  const photos = (await registerFolder(projectId, { name: 'photos', handleId: 'h-photos' })).id;
  resolved.set('h-docs', folderSource('h-docs'));
  resolved.set('h-photos', folderSource('h-photos'));
  await saveLaneRights(ref, { projectId, session: { projectId, rights: { [docs]: 'ro', [photos]: 'off' }, version: 2 } });
  return { projectId, docs, photos };
}

beforeEach(() => {
  setLang('ko');
  for (const k of Object.keys(local)) delete local[k];
  for (const k of Object.keys(session)) delete session[k];
  sessionGate = undefined;
  resolved.clear();
  refreshProjectFolders.mockClear();
  setLaneGrant('lane-1', undefined);
  setLaneGrant('lane-2', undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('the stored rights of a chat view', () => {
  it('keys a view by its conversation and view, apart from the draft entry', () => {
    expect(laneRightsKey(ref)).toBe('rights:chat:conv-1:v1');
    expect(laneRightsKey({ kind: 'cli', sessionId: 's' })).toBeNull();
    expect(laneRightsKey({ kind: 'chat', conversationId: '', viewId: 'v1' })).toBeNull();
  });

  it('keeps only ids and levels, and reads them back', async () => {
    await saveLaneRights(ref, { projectId: 'p1', session: { projectId: 'p1', rights: { f1: 'rw' }, version: 3 } });
    expect(session['rights:chat:conv-1:v1']).toEqual({ version: 1, projectId: 'p1', rights: { f1: 'rw' }, sessionVersion: 3 });
    expect(await loadLaneRights(ref)).toEqual({ projectId: 'p1', session: { projectId: 'p1', rights: { f1: 'rw' }, version: 3 } });
    await dropLaneRights(ref);
    expect(await loadLaneRights(ref)).toBeNull();
  });

  it('refuses an entry of the wrong shape, version, level or size', () => {
    const ok = { version: 1, projectId: 'p1', rights: { f1: 'ro' }, sessionVersion: 0 };
    expect(parseLaneRights(ok)).not.toBeNull();
    expect(parseLaneRights({ ...ok, version: 2 })).toBeNull();
    expect(parseLaneRights({ ...ok, projectId: 'not a valid id!' })).toBeNull();
    expect(parseLaneRights({ ...ok, rights: { f1: 'admin' } })).toBeNull();
    expect(parseLaneRights({ ...ok, rights: { 'bad id': 'ro' } })).toBeNull();
    expect(parseLaneRights({ ...ok, rights: [] })).toBeNull();
    expect(parseLaneRights({ ...ok, sessionVersion: -1 })).toBeNull();
    expect(parseLaneRights({ ...ok, rights: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, 'ro'])) })).toBeNull();
    expect(parseLaneRights(null)).toBeNull();
  });
});

describe('a chat lane after a panel reload', () => {
  it('sees no folder until the saved rights are granted again, then only what was granted', async () => {
    const { docs } = await seedSaved();
    const connected = [folderSource('c-1')];
    let release!: () => void;
    sessionGate = new Promise((r) => (release = r));
    await render({ keepAs: ref });
    // The restore has not finished: not every connected folder, none.
    expect(rightsOf('lane-1', connected)).toEqual([]);
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('프로젝트 없음');

    release();
    await flush();
    await flush();
    expect(rightsOf('lane-1', connected).map((r) => [r.folder.id, r.right])).toEqual([['h-docs', 'ro']]);
    expect(refreshProjectFolders).toHaveBeenCalledWith(['h-docs', 'h-photos']);
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('shop · 폴더 1개');
    expect(laneGrantOf('lane-1')?.version).toBe(2);
    expect(docs).toBeTruthy();
  });

  it('goes back to the no-project default when nothing was saved', async () => {
    const connected = [folderSource('c-1')];
    let release!: () => void;
    sessionGate = new Promise((r) => (release = r));
    await render({ keepAs: ref });
    expect(rightsOf('lane-1', connected)).toEqual([]);
    release();
    await flush();
    expect(laneGrantOf('lane-1')).toBeUndefined();
    expect(rightsOf('lane-1', connected).map((r) => [r.folder.id, r.right])).toEqual([['c-1', 'ro']]);
  });

  it('waits with no folder while the view\'s identity is not known yet', async () => {
    await seedSaved();
    await render({ keepAs: null });
    await flush();
    expect(rightsOf('lane-1', [folderSource('c-1')])).toEqual([]);
    await render({ keepAs: ref });
    await flush();
    await flush();
    expect(rightsOf('lane-1').map((r) => r.folder.id)).toEqual(['h-docs']);
  });

  it('drops an entry whose project is gone, and leaves the lane at the default', async () => {
    await saveLaneRights(ref, { projectId: 'gone', session: { projectId: 'gone', rights: { f: 'rw' }, version: 1 } });
    await render({ keepAs: ref });
    await flush();
    await flush();
    expect(await loadLaneRights(ref)).toBeNull();
    expect(laneGrantOf('lane-1')).toBeUndefined();
  });

  it('keeps the lane at no folder when the saved rights cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = chrome.storage.session.get;
    chrome.storage.session.get = (async () => {
      throw new Error('storage broke');
    }) as typeof failing;
    try {
      await render({ keepAs: ref });
      await flush();
      expect(rightsOf('lane-1', [folderSource('c-1')])).toEqual([]);
    } finally {
      chrome.storage.session.get = failing;
    }
  });

  it('does not let a late restore undo rights the user applied meanwhile', async () => {
    await seedSaved();
    let release!: () => void;
    sessionGate = new Promise((r) => (release = r));
    await render({ keepAs: ref });
    // The user applies something else before the saved rights come back.
    setLaneGrant('lane-1', { projectId: 'other', version: 9, folders: [{ sourceId: 'h-photos', level: 'rw' }] });
    release();
    await flush();
    await flush();
    expect(laneGrantOf('lane-1')?.projectId).toBe('other');
  });

  it('saves the rights the user applies, so the next reload restores them', async () => {
    const { id: projectId } = await createProject('shop');
    const docs = (await registerFolder(projectId, { name: 'docs', handleId: 'h-docs' })).id;
    resolved.set('h-docs', folderSource('h-docs'));
    await render({ keepAs: ref });
    await flush();
    await act(async () => q('[data-testid=project-row-open]')!.click());
    await flush();
    await act(async () => {
      const select = q('[data-testid=rights-project]') as HTMLSelectElement;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, projectId);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await chooseLevel(docs, 'ro');
    await act(async () => q('[data-testid=rights-apply]')!.click());
    await flush();
    await flush();
    expect(await loadLaneRights(ref)).toMatchObject({ projectId, session: { rights: { [docs]: 'ro' } } });
  });
});

describe('the rights sheet on an external session', () => {
  it('starts with no folder, keeps nothing for a reload, and shows rights already in force when the screen is opened again', async () => {
    const { id: projectId } = await createProject('shop');
    const docs = (await registerFolder(projectId, { name: 'docs', handleId: 'h-docs' })).id;
    resolved.set('h-docs', folderSource('h-docs'));
    await render({ laneId: 'lane-2', external: true });
    await flush();
    expect(q('[data-testid=project-row-none]')?.textContent).toBe('폴더를 볼 수 없음');
    expect(laneGrantOf('lane-2')).toBeUndefined();

    // Granted through the sheet: nothing is written to the session storage (its lane ends with the panel).
    await act(async () => q('[data-testid=project-row-open]')!.click());
    await flush();
    await act(async () => {
      const select = q('[data-testid=rights-project]') as HTMLSelectElement;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, projectId);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await chooseLevel(docs, 'ro');
    await act(async () => q('[data-testid=rights-apply]')!.click());
    await flush();
    await flush();
    expect(rightsOf('lane-2').map((r) => [r.folder.id, r.right])).toEqual([['h-docs', 'ro']]);
    expect(Object.keys(session)).toEqual([]);

    // The screen is closed and opened again: the row shows what the lane has.
    await act(async () => root.render(null));
    await render({ laneId: 'lane-2', external: true });
    await flush();
    await flush();
    expect(q('[data-testid=project-row-summary]')?.textContent).toBe('shop · 폴더 1개');
    expect(q('[data-testid=project-row-none]')).toBeNull();
  });

  it('only lowers rights while a run is in progress', async () => {
    const { id: projectId } = await createProject('shop');
    const docs = (await registerFolder(projectId, { name: 'docs', handleId: 'h-docs' })).id;
    resolved.set('h-docs', folderSource('h-docs'));
    setLaneGrant('lane-2', { projectId, version: 1, folders: [{ sourceId: 'h-docs', level: 'ro' }] });
    await render({ laneId: 'lane-2', external: true, running: true });
    await flush();
    await flush();
    await act(async () => q('[data-testid=project-row-open]')!.click());
    await flush();
    // Raising is not offered; lowering is.
    expect(q(`[data-testid="rights-${docs}-rw"]`)?.hasAttribute('disabled')).toBe(true);
    await chooseLevel(docs, 'off');
    await act(async () => q('[data-testid=rights-apply]')!.click());
    await flush();
    await flush();
    expect(rightsOf('lane-2')).toEqual([]);
  });
});
