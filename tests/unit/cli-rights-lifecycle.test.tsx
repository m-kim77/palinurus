// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { laneGrantOf, setLaneGrant } from '../../src/lib/files/rights';
import { grantProvenTerminalLane, setTerminalGrant, terminalGrantOf } from '../../src/lib/files/terminal-grants';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import { createProject, loadProjects, repickFolderPath, prepareSessionRights, registerFolder, rememberStartedRights } from '../../src/lib/projects/store';
import { loadCliStarts, parseCliStart, storedCliStartIds } from '../../src/sidepanel/sessions/cli-rights-state';
import { startedRightsFor } from '../../src/sidepanel/sessions/cli-start-rights';
import { useSessionStarts, type SessionStarts } from '../../src/sidepanel/sessions/session-starts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
const pick = (store: Record<string, unknown>, keys?: string | string[] | null) =>
  Object.fromEntries(Object.entries(store).filter(([k]) => keys == null || [keys].flat().includes(k)).map(([k, v]) => [k, structuredClone(v)]));
vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (keys?: string | string[]) => pick(local, keys),
      set: async (items: Record<string, unknown>) => void Object.assign(local, structuredClone(items)),
    },
    session: {
      get: async (keys?: string | string[] | null) => pick(session, keys),
      set: async (items: Record<string, unknown>) => void Object.assign(session, structuredClone(items)),
      remove: async (keys: string | string[]) => void [keys].flat().forEach((k) => delete session[k]),
    },
  },
});
vi.mock('../../src/lib/files/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/files/store')>()),
  refreshProjectFolders: async () => {},
}));

const S1: RunningSessionInfo = { session_id: 's1', workspace_id: 'w', agent: 'codex' };

let host: HTMLDivElement;
let root: Root;
let latest: SessionStarts;
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
function Harness({ sessions, starting = false, ready = false }: { sessions: RunningSessionInfo[]; starting?: boolean; ready?: boolean }) {
  latest = useSessionStarts(sessions, starting, ready);
  return null;
}
const render = (props: Parameters<typeof Harness>[0]) => act(async () => root.render(<Harness {...props} />));

/** A project with one folder (a path), applied at 'rw'. */
async function seed() {
  const { id: projectId } = await createProject('shop');
  const folderId = (await registerFolder(projectId, { name: 'docs', path: '/Users/me/docs' })).id;
  const state = await loadProjects();
  const session1 = await prepareSessionRights({ projectId, chosen: { [folderId]: 'rw' }, connections: { [folderId]: 'ok' } });
  return { projectId, folderId, state, applied: { projectId, session: session1 } };
}

beforeEach(() => {
  for (const k of Object.keys(local)) delete local[k];
  for (const k of Object.keys(session)) delete session[k];
  setTerminalGrant('s1', undefined);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('rights of a CLI start', () => {
  it('prepares the session rights without remembering them, and remembers them only when asked', async () => {
    const { projectId, folderId, applied } = await seed();
    expect(applied.session.rights).toEqual({ [folderId]: 'rw' });
    expect((await loadProjects()).remembered[projectId]).toBeUndefined();
    await rememberStartedRights(projectId, applied.session.rights);
    expect((await loadProjects()).remembered[projectId]).toEqual({ [folderId]: 'rw' });
  });

  it('remembers them when the session shows up, not before, and keeps them for a reload under the session id', async () => {
    const { projectId, folderId, state, applied } = await seed();
    const started = { ...startedRightsFor(state, applied, true), effort: 'high' };
    await render({ sessions: [], starting: false });
    act(() => latest.expectStarted('codex', started));
    // The start is sent and has not produced a session (refused, or still waiting): nothing is remembered.
    await render({ sessions: [], starting: true });
    await flush();
    expect((await loadProjects()).remembered[projectId]).toBeUndefined();
    expect(await storedCliStartIds()).toEqual([]);

    await render({ sessions: [S1], starting: true });
    await flush();
    expect((await loadProjects()).remembered[projectId]).toEqual({ [folderId]: 'rw' });
    expect(latest.startedOf.get('s1')?.projectName).toBe('shop');
    expect(terminalGrantOf('s1')?.folders).toEqual([{ sourceId: folderId, level: 'rw' }]);
    const stored = await loadCliStarts(['s1']);
    expect(stored.get('s1')).toMatchObject({ internet: true, effort: 'high', applied: { projectId } });
    // What was sent is kept as it was sent (session storage lives in memory and ends with the browser).
    expect(stored.get('s1')?.sent).toEqual([{ path: '/Users/me/docs', access: 'rw' }]);
  });

  it('brings a running session’s rights back after a panel reload, and its lane takes them once proven', async () => {
    const { projectId, folderId, state, applied } = await seed();
    await render({ sessions: [] });
    act(() => latest.expectStarted('codex', startedRightsFor(state, applied, false)));
    await render({ sessions: [], starting: true });
    await render({ sessions: [S1], starting: true });
    await flush();
    expect(await storedCliStartIds()).toEqual(['s1']);

    // The panel reloads: a new hook, no memory, and the grant registry is empty.
    act(() => root.unmount());
    setTerminalGrant('s1', undefined);
    root = createRoot(host);
    await render({ sessions: [S1] });
    await flush();
    expect(latest.startedOf.get('s1')).toMatchObject({ projectName: 'shop', rights: { internet: false, folders: [{ path: '/Users/me/docs', access: 'rw' }] } });
    expect(laneGrantOf('lane-new')).toBeUndefined();
    grantProvenTerminalLane('lane-new', 's1');
    expect(laneGrantOf('lane-new')?.folders).toEqual([{ sourceId: folderId, level: 'rw' }]);
    expect(projectId).toBeTruthy();
    setLaneGrant('lane-new', undefined);
  });

  it('restores what the sandbox was sent after a reload, not the project as it is now', async () => {
    const { projectId, folderId, state, applied } = await seed();
    await render({ sessions: [] });
    act(() => latest.expectStarted('codex', startedRightsFor(state, applied, false)));
    await render({ sessions: [], starting: true });
    await render({ sessions: [S1], starting: true });
    await flush();
    // The project changes after the start: the folder is pointed elsewhere.
    await repickFolderPath(projectId, folderId, '/Users/me/elsewhere');

    act(() => root.unmount());
    setTerminalGrant('s1', undefined);
    root = createRoot(host);
    await render({ sessions: [S1] });
    await flush();
    expect(latest.startedOf.get('s1')?.rights.folders).toEqual([{ path: '/Users/me/docs', access: 'rw' }]);
  });

  it('drops the entry of a session that ended, and of one that ended while the panel was closed', async () => {
    const { state, applied } = await seed();
    await render({ sessions: [] });
    act(() => latest.expectStarted('codex', startedRightsFor(state, applied, false)));
    await render({ sessions: [], starting: true });
    await render({ sessions: [S1], starting: true });
    await flush();
    expect(await storedCliStartIds()).toEqual(['s1']);
    await render({ sessions: [], starting: false });
    await flush();
    expect(await storedCliStartIds()).toEqual([]);

    // An entry left for a session the connected helper no longer lists goes once the list is the real one, and not before.
    session['cli-rights:gone'] = { version: 1, projectId: 'p', rights: {}, sessionVersion: 1, internet: false };
    await render({ sessions: [], ready: false });
    await flush();
    expect(await storedCliStartIds()).toEqual(['gone']);
    await render({ sessions: [], ready: true });
    await flush();
    expect(await storedCliStartIds()).toEqual([]);
    expect(terminalGrantOf('s1')).toBeUndefined();
  });

  it('stores nothing for a start without a project, and refuses an entry that is not valid', async () => {
    const { state } = await seed();
    await render({ sessions: [] });
    act(() => latest.expectStarted('codex', startedRightsFor(state, undefined, false)));
    await render({ sessions: [], starting: true });
    await render({ sessions: [S1], starting: true });
    await flush();
    expect(await storedCliStartIds()).toEqual([]);
    expect(latest.startedOf.get('s1')?.rights.folders).toEqual([]);
    // "No project" is an explicit, empty grant: the session's lane sees no folder, not every connected one.
    expect(terminalGrantOf('s1')).toMatchObject({ folders: [] });
    grantProvenTerminalLane('lane-none', 's1');
    expect(laneGrantOf('lane-none')).toMatchObject({ folders: [] });
    expect(laneGrantOf('lane-none')?.loading).toBeUndefined();
    setLaneGrant('lane-none', undefined);

    expect(parseCliStart({ version: 2, projectId: 'p', rights: {}, sessionVersion: 1, internet: true })).toBeNull();
    expect(parseCliStart({ version: 1, projectId: 'p', rights: { a: 'root' }, sessionVersion: 1, internet: true })).toBeNull();
    expect(parseCliStart({ version: 1, projectId: 'p', rights: {}, sessionVersion: 1, internet: 'yes' })).toBeNull();
  });
});
