import { beforeEach, describe, expect, it, vi } from 'vitest';

// A tiny IndexedDB: the one object store the file store uses, answering its requests on a microtask.
vi.hoisted(() => {
  const req = <T,>(run: () => T) => {
    const r: { result?: T; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => {
      r.result = run();
      r.onsuccess?.();
    });
    return r;
  };
  const store = {
    getAll: () => req(() => [...(globalThis as unknown as { __recs: Map<string, unknown> }).__recs.values()]),
    get: (id: string) => req(() => (globalThis as unknown as { __recs: Map<string, unknown> }).__recs.get(id)),
    put: (rec: { id: string }) => req(() => void (globalThis as unknown as { __recs: Map<string, unknown> }).__recs.set(rec.id, rec)),
    delete: (id: string) => req(() => void (globalThis as unknown as { __recs: Map<string, unknown> }).__recs.delete(id)),
  };
  (globalThis as { __recs?: unknown }).__recs = new Map();
  vi.stubGlobal('indexedDB', {
    open: () => {
      const r: { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void } = {};
      r.result = { transaction: () => ({ objectStore: () => store }), createObjectStore: () => store };
      queueMicrotask(() => r.onsuccess?.());
      return r;
    },
  });
});

import { laneFolderRights, laneGrant, listFilesWithRights, type LaneGrant } from '../../src/lib/files/rights';
import { loadStoredHandle, projectFolderOf, refreshProjectFolders, saveProjectHandle, type FolderSource } from '../../src/lib/files/store';
import type { Project } from '../../src/lib/projects/types';

type FakeDir = FileSystemDirectoryHandle & { permission: PermissionState };
function dir(name: string, files: string[], permission: PermissionState = 'granted'): FakeDir {
  const entries = files.map((f) => ({ kind: 'file', name: f, getFile: async () => new File(['x'], f) }));
  return {
    kind: 'directory',
    name,
    permission,
    queryPermission: async () => permission,
    async *values() {
      yield* entries;
    },
  } as unknown as FakeDir;
}

const connectedOnly: FolderSource = { id: 'c1', name: 'connected', kind: 'memory', files: new Map(), permission: 'granted', addedAt: 0 };
const grantOf = (project: Project, rights: Record<string, 'off' | 'ro' | 'rw'>): LaneGrant => laneGrant(project, { projectId: project.id, rights, version: 1 });

beforeEach(() => {
  (globalThis as unknown as { __recs: Map<string, unknown> }).__recs.clear();
});

describe('a grant on a folder only a project has', () => {
  it('finds nothing until the project handle is resolved, then lists it with its right', async () => {
    const handleId = await saveProjectHandle(dir('only-here', ['a.txt']));
    const project: Project = { id: 'p', name: 'P', folders: [{ id: 'f1', name: 'only-here', handleId }] };
    const rights = laneFolderRights('lane', { enabled: () => true, connected: () => [connectedOnly], grant: () => grantOf(project, { f1: 'ro' }) });
    expect(rights()).toEqual([]);

    await refreshProjectFolders([handleId]);
    const found = rights();
    expect(found.map((g) => [g.folder.name, g.right, g.folder.permission])).toEqual([['only-here', 'ro', 'granted']]);
    expect((await listFilesWithRights(rights)).map((e) => e.path)).toContain('only-here/a.txt');
  });

  it('keeps an off folder out, and prefers the connected folder with the same stored id', async () => {
    const handleId = await saveProjectHandle(dir('p-only', []));
    const project: Project = { id: 'p', name: 'P', folders: [{ id: 'f1', name: 'p-only', handleId }, { id: 'f2', name: 'connected', handleId: 'c1' }] };
    await refreshProjectFolders([handleId]);
    const rights = laneFolderRights('lane', { enabled: () => true, connected: () => [connectedOnly], grant: () => grantOf(project, { f1: 'off', f2: 'rw' }) });
    expect(rights().map((g) => [g.folder, g.right])).toEqual([[connectedOnly, 'rw']]);
  });

  it('reports the permission Chrome has now, so a folder it took back is not read', async () => {
    const handle = dir('gone', ['a.txt'], 'prompt');
    const handleId = await saveProjectHandle(handle);
    await refreshProjectFolders([handleId]);
    expect(projectFolderOf(handleId)?.permission).toBe('prompt');
    const project: Project = { id: 'p', name: 'P', folders: [{ id: 'f1', name: 'gone', handleId }] };
    const rights = laneFolderRights('lane', { enabled: () => true, connected: () => [], grant: () => grantOf(project, { f1: 'ro' }) });
    await expect(listFilesWithRights(rights, 'gone')).rejects.toThrow(/allows it/);

    handle.permission = 'granted';
    (handle as unknown as { queryPermission: () => Promise<PermissionState> }).queryPermission = async () => 'granted';
    await refreshProjectFolders([handleId]);
    expect((await listFilesWithRights(rights, 'gone')).length).toBe(1);
  });

  it('drops a folder whose stored handle is gone', async () => {
    const handleId = await saveProjectHandle(dir('x', []));
    await refreshProjectFolders([handleId]);
    expect(projectFolderOf(handleId)).toBeDefined();
    (globalThis as unknown as { __recs: Map<string, unknown> }).__recs.delete(handleId);
    await refreshProjectFolders([handleId]);
    expect(projectFolderOf(handleId)).toBeUndefined();
    expect(await loadStoredHandle(handleId)).toBeUndefined();
  });
});
