import { beforeEach, describe, expect, it, vi } from 'vitest';

const local: Record<string, unknown> = {};
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: structuredClone(local[key]) }),
      set: async (items: Record<string, unknown>) => void Object.assign(local, structuredClone(items)),
    },
  },
});

const store = await import('../../src/lib/projects/store');

const ok = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, 'ok' as const]));

async function setup() {
  const { id: projectId } = await store.createProject('Shop');
  const a = await store.registerFolder(projectId, { name: 'docs', path: '/Users/me/docs' });
  const b = await store.registerFolder(projectId, { name: 'photos', handleId: 'h1' });
  return { projectId, a: a.id, b: b.id };
}

beforeEach(() => {
  for (const k of Object.keys(local)) delete local[k];
});

describe('project store', () => {
  it('keeps paths in chrome.storage.local and loads them back validated', async () => {
    const { projectId, a } = await setup();
    const state = await store.loadProjects();
    expect(state.projects[0].folders.find((f) => f.id === a)?.path).toBe('/Users/me/docs');
    expect(Object.keys(local)).toEqual([store.PROJECTS_KEY]);
    expect(await store.loadPrefill(projectId, ok(a), 'session')).toEqual({ [a]: 'off', [state.projects[0].folders[1].id]: 'off' });
  });

  it('remembers rights only after start succeeds, then prefills the next session', async () => {
    const { projectId, a, b } = await setup();
    const start = vi.fn(async () => {});
    const session = await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'ro' }, connections: ok(a, b), start });
    expect(session).toEqual({ projectId, rights: { [a]: 'rw', [b]: 'ro' }, version: 1 });
    expect(start).toHaveBeenCalledWith(session);
    expect(await store.loadPrefill(projectId, ok(a, b), 'session')).toEqual({ [a]: 'rw', [b]: 'ro' });
  });

  it('leaves the memory alone when the start fails', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'ro' }, connections: ok(a, b), start: async () => {} });
    await expect(
      store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a, b), start: async () => Promise.reject(new Error('helper down')) }),
    ).rejects.toThrow('helper down');
    expect(await store.loadPrefill(projectId, ok(a, b), 'session')).toEqual({ [a]: 'ro', [b]: 'off' });
  });

  it('writes nothing when the sheet is only opened and cancelled', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'ro' }, connections: ok(a, b), start: async () => {} });
    const before = structuredClone(local);
    await store.loadPrefill(projectId, ok(a, b), 'session');
    expect(local).toEqual(before);
  });

  it('bumps the version only when an apply changes the rights', async () => {
    const { projectId, a, b } = await setup();
    const start = async () => {};
    const s1 = await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'ro' }, connections: ok(a, b), start });
    const same = await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'ro' }, connections: ok(a, b), prev: s1, start });
    expect(same.version).toBe(1);
    const s2 = await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw' }, connections: ok(a, b), prev: s1, start });
    expect(s2.version).toBe(2);
  });

  it('does not apply a lost folder even if the sheet sent rw', async () => {
    const { projectId, a, b } = await setup();
    const session = await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a), start: async () => {} });
    expect(session.rights).toEqual({ [a]: 'rw', [b]: 'off' });
    expect(await store.loadPrefill(projectId, ok(a, b), 'session')).toEqual({ [a]: 'rw', [b]: 'off' });
  });

  it('forgets a lost folder\'s allow for good', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a, b), start: async () => {} });
    await store.forgetLostFolders(projectId, [b]);
    expect(await store.loadPrefill(projectId, ok(a, b), 'session')).toEqual({ [a]: 'rw', [b]: 'off' });
  });

  it('gives no folders to a delegation or external MCP', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a, b), start: async () => {} });
    expect(await store.loadPrefill(projectId, ok(a, b), 'delegation')).toEqual({});
    expect(await store.loadPrefill(projectId, ok(a, b), 'external-mcp')).toEqual({});
  });

  it('never remembers rights given to a delegation or external MCP', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'ro' }, connections: ok(a, b), start: async () => {} });
    for (const target of ['delegation', 'external-mcp'] as const) {
      const start = vi.fn(async () => {});
      const session = await store.startWithRights({ projectId, target, chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a, b), start });
      expect(start).toHaveBeenCalledWith(session);
      expect(session.rights).toEqual({ [a]: 'rw', [b]: 'rw' });
    }
    expect(await store.loadPrefill(projectId, ok(a, b), 'session')).toEqual({ [a]: 'ro', [b]: 'off' });
  });

  it('refuses a bad path or name when registering, and stores nothing', async () => {
    const { projectId } = await setup();
    const before = structuredClone(local);
    await expect(store.registerFolder(projectId, { name: 'x', path: 'not/absolute' })).rejects.toThrow(/path/);
    await expect(store.registerFolder(projectId, { name: 'x', handleId: '???' })).rejects.toThrow(/handleId/);
    await expect(store.registerFolder(projectId, { name: 'x\u202Ey' })).rejects.toThrow();
    expect(local).toEqual(before);
  });

  it('removes a folder and its memory, and a new folder after it starts off', async () => {
    const { projectId, a, b } = await setup();
    await store.startWithRights({ projectId, target: 'session', chosen: { [a]: 'rw', [b]: 'rw' }, connections: ok(a, b), start: async () => {} });
    await store.unregisterFolder(projectId, b);
    const c = await store.registerFolder(projectId, { name: 'photos' });
    expect(await store.loadPrefill(projectId, ok(a, c.id), 'session')).toEqual({ [a]: 'rw', [c.id]: 'off' });
  });

  it('keeps two edits made at the same time', async () => {
    const { projectId } = await setup();
    await Promise.all([store.registerFolder(projectId, { name: 'x' }), store.registerFolder(projectId, { name: 'y' })]);
    expect((await store.loadProjects()).projects[0].folders).toHaveLength(4);
  });

  it('reads damaged storage as empty', async () => {
    local[store.PROJECTS_KEY] = { projects: 'nope' };
    expect((await store.loadProjects()).projects).toEqual([]);
  });
});
