import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
    tabs: {
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      onReplaced: { addListener: () => {}, removeListener: () => {} },
      get: async (id: number) => ({ id, url: 'https://example.com/' }),
    },
    scripting: { executeScript: async () => [{ result: undefined }] },
  });
});

import { executeTool } from '../../src/lib/agent/tools';
import { getToolDefs } from '../../src/lib/agent/tool-defs';
import { buildSystemPrompt } from '../../src/lib/agent/agent';
import {
  getFileWithRights,
  laneFolderRights,
  laneGrant,
  laneGrantOf,
  loadingGrant,
  noGrantDefaultFor,
  releaseGrantsOnEnd,
  listFilesWithRights,
  readOnlyAll,
  setLaneGrant,
  type LaneGrant,
} from '../../src/lib/files/rights';
import { LaneStore } from '../../src/lib/lane';
import { verifyTerminalClaim } from '../../src/lib/bridge/terminal-binding';
import type { FolderSource } from '../../src/lib/files/store';
import type { Project } from '../../src/lib/projects/types';

const mem = (id: string, name: string, files: Record<string, string>): FolderSource => ({
  id,
  name,
  kind: 'memory',
  files: new Map(Object.entries(files).map(([p, c]) => [p, new File([c], p.split('/').pop()!)])),
  permission: 'granted',
  addedAt: 0,
});

const DOCS = mem('h-docs', 'docs', { 'a.txt': 'A', 'sub/b.txt': 'B' });
const DOCS2 = mem('h-docs2', 'docs2', { 'secret.txt': 'S2' });
const PRIVATE = mem('h-priv', 'private', { 'key.txt': 'KEY' });
const ALL = [DOCS, DOCS2, PRIVATE];

const project: Project = {
  id: 'p1',
  name: 'P',
  folders: [
    { id: 'f-docs', name: 'docs', handleId: 'h-docs' },
    { id: 'f-docs2', name: 'docs2', handleId: 'h-docs2' },
    { id: 'f-priv', name: 'private', handleId: 'h-priv' },
  ],
};
const grant = (rights: Record<string, 'off' | 'ro' | 'rw'>, version = 1): LaneGrant => laneGrant(project, { projectId: 'p1', rights, version });

let setting = true;
const rightsOf = (laneId: string) => laneFolderRights(laneId, { enabled: () => setting, connected: () => ALL });
const ctxOf = (laneId: string) => ({ browser: {} as never, folderRights: rightsOf(laneId), vision: false });
const ls = async (laneId: string, path = '') => (await executeTool('list_files', { path }, ctxOf(laneId))).text;

describe('file tools check the rights of their lane', () => {
  it('shows only folders that are not off', async () => {
    setLaneGrant('a', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    const text = await ls('a');
    expect(text).toContain('docs/a.txt');
    expect(text).not.toContain('docs2');
    expect(text).not.toContain('private');
  });

  it('treats an off folder like one that does not exist, by name or by path', async () => {
    setLaneGrant('a', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    expect((await executeTool('read_file', { path: 'private/key.txt' }, ctxOf('a'))).text).toMatch(/not connected/);
    expect((await executeTool('list_files', { path: 'private' }, ctxOf('a'))).text).toMatch(/not connected/);
    expect(getToolDefs({ ...ctxOf('a') }).some((d) => d.name === 'list_files')).toBe(true);
    expect(buildSystemPrompt(ctxOf('a'))).not.toContain('private');
  });

  it('gives two sessions of one project their own rights', async () => {
    setLaneGrant('codex', grant({ 'f-docs': 'rw', 'f-docs2': 'off', 'f-priv': 'ro' }));
    setLaneGrant('agy', grant({ 'f-docs': 'ro', 'f-docs2': 'ro', 'f-priv': 'off' }));
    expect(await ls('codex')).toContain('private/key.txt');
    expect(await ls('codex')).not.toContain('docs2');
    expect(await ls('agy')).toContain('docs2/secret.txt');
    expect(await ls('agy')).not.toContain('private');
    await expect(getFileWithRights(rightsOf('agy'), 'docs/a.txt', 'rw')).rejects.toThrow(/read-only/);
    expect((await getFileWithRights(rightsOf('codex'), 'docs/a.txt', 'rw')).name).toBe('a.txt');
  });

  it('applies rights taken back during a run at the next call', async () => {
    setLaneGrant('run', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'ro' }));
    const ctx = ctxOf('run'); // built once, as at the start of a run
    expect((await executeTool('read_file', { path: 'private/key.txt' }, ctx)).text).toContain('KEY');
    setLaneGrant('run', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }, 2));
    expect((await executeTool('read_file', { path: 'private/key.txt' }, ctx)).text).toMatch(/not connected/);
    expect((await executeTool('read_file', { path: 'docs/a.txt' }, ctx)).text).toContain('A');
  });

  it('refuses an upload from a folder that is off, and allows one from ro', async () => {
    setLaneGrant('u', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    const sent: string[] = [];
    const browser = {
      tabId: 1,
      lastTarget: undefined,
      setFile: vi.fn(async (_ref: number, f: File) => (sent.push(f.name), `Attached ${f.name}`)),
      settle: vi.fn(async () => {}),
      snapshotText: vi.fn(async () => '<page_snapshot></page_snapshot>'),
      describe: vi.fn(async () => ({ role: 'file-input', name: 'Upload', tag: 'input' })),
      snapshot: vi.fn(async () => ({ url: 'https://example.com/', title: 'T', elements: [] })),
      tab: vi.fn(async () => ({ id: 1, url: 'https://example.com/', title: 'T' })),
    };
    const run = (path: string) => executeTool('upload_file', { ref: 1, path }, { ...ctxOf('u'), browser: browser as never, confirmUpload: async () => true });
    await run('docs/a.txt');
    const refused = await run('private/key.txt');
    expect(sent).toEqual(['a.txt']);
    expect(refused.text).toMatch(/not connected/);
  });

  it('keeps every path inside its folder', async () => {
    setLaneGrant('e', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    const r = rightsOf('e');
    for (const p of ['docs/../private/key.txt', 'docs/sub/../../docs2/secret.txt', '../private/key.txt', 'docs\\..\\private\\key.txt', '/docs/../private/key.txt']) {
      await expect(getFileWithRights(r, p)).rejects.toThrow();
      await expect(listFilesWithRights(r, p)).rejects.toThrow();
    }
    // another folder's name is not a prefix match, and an absolute path is not special
    await expect(getFileWithRights(r, 'docs2/secret.txt')).rejects.toThrow(/not connected/);
    await expect(getFileWithRights(r, '/Users/me/private/key.txt')).rejects.toThrow(/not connected/);
    await expect(listFilesWithRights(r, 'doc')).rejects.toThrow(/not connected/);
  });

  it('keeps the old behaviour (every folder, read only) with the setting off or without a project', async () => {
    setLaneGrant('old', grant({ 'f-docs': 'off', 'f-docs2': 'off', 'f-priv': 'off' }));
    setting = false;
    try {
      const text = await ls('old');
      expect(text).toContain('docs/a.txt');
      expect(text).toContain('private/key.txt');
      await expect(getFileWithRights(rightsOf('old'), 'docs/a.txt', 'rw')).rejects.toThrow(/read-only/);
    } finally {
      setting = true;
    }
    expect(await ls('no-project-yet')).toContain('private/key.txt');
  });

  it('drops a folder the project lists but that is no longer connected', async () => {
    setLaneGrant('gone', grant({ 'f-docs': 'ro', 'f-docs2': 'ro', 'f-priv': 'ro' }));
    const rights = laneFolderRights('gone', { enabled: () => true, connected: () => [DOCS] });
    expect((await listFilesWithRights(rights)).map((e) => e.path)).not.toContain('private');
  });

  it('gives a tool with no rights no folders', async () => {
    expect((await executeTool('list_files', {}, { browser: {} as never, vision: false })).text).toBe('No files.');
    expect((await listFilesWithRights(readOnlyAll(() => []))).length).toBe(0);
  });
});

describe('a lane without a grant, with the session screen on', () => {
  const OWN = ['term-1'];
  const list = async (verified: string | undefined, laneId = 'nogrant') =>
    (await listFilesWithRights(laneFolderRights(laneId, { enabled: () => true, connected: () => ALL, defaultWhenNoGrant: noGrantDefaultFor(verified, OWN) }))).map((e) => e.path);

  it('gives an external MCP session no folders', async () => {
    expect(await list(undefined)).toEqual([]);
    expect(await list('some-other-id')).toEqual([]);
  });

  it("gives the panel's own CLI session every folder, read only", async () => {
    const verified = verifyTerminalClaim('term-1', 'term-1', OWN);
    expect(verified.refused).toBeUndefined();
    expect(await list(verified.sessionId, 'lane-own')).toContain('private/key.txt');
    const rights = laneFolderRights('lane-own', { enabled: () => true, connected: () => ALL, defaultWhenNoGrant: noGrantDefaultFor(verified.sessionId, OWN) });
    await expect(getFileWithRights(rights, 'docs/a.txt', 'rw')).rejects.toThrow(/read-only/);
  });

  it('counts a refused (spoofed) terminal claim as external', async () => {
    expect(verifyTerminalClaim('term-1', 'term-1', OWN).refused).toBeUndefined();
    // The spoofing lane has no proof for the id it names.
    const spoof = verifyTerminalClaim(undefined, 'term-1', OWN);
    expect(spoof.refused).toBeTruthy();
    expect(spoof.sessionId).toBeUndefined();
    expect(await list(spoof.sessionId, 'lane-spoof')).toEqual([]);
  });

  it('is unchanged with the setting off: every folder for everyone', async () => {
    const rights = laneFolderRights('x', { enabled: () => false, connected: () => ALL, defaultWhenNoGrant: 'none' });
    expect((await listFilesWithRights(rights)).map((e) => e.path)).toContain('private/key.txt');
  });

  it('a grant still wins over the default', async () => {
    setLaneGrant('granted', grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    expect(await list(undefined, 'granted')).toContain('docs/a.txt');
  });
});

describe('a lane takes its grant with it when it ends', () => {
  it('clears the registry entry at the lane end', () => {
    const store = new LaneStore();
    const off = releaseGrantsOnEnd(store);
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    setLaneGrant(lane.id, grant({ 'f-docs': 'ro', 'f-docs2': 'off', 'f-priv': 'off' }));
    expect(laneGrantOf(lane.id)).toBeDefined();
    store.end(lane.id);
    expect(laneGrantOf(lane.id)).toBeUndefined();
    off();
  });
});

describe('names and rights are decided together', () => {
  const a = mem('same-1', 'Notes', { 'x.txt': 'one' });
  const b = mem('same-2', 'notes', { 'x.txt': 'two' });
  const hidden = mem('same-3', 'Notes', { 'x.txt': 'hidden' });
  const rights = (ra: 'ro' | 'rw', rb: 'ro' | 'rw') => () => [
    { folder: a, right: ra },
    { folder: b, right: rb },
  ];

  it('asks the same folder for the ro and the rw check, even when two raw names differ only in case', async () => {
    const r = rights('rw', 'ro');
    // the first answers to "Notes", the second to "notes (2)": the rw check must not mix them up
    expect(await (await getFileWithRights(r, 'Notes/x.txt', 'rw')).text()).toBe('one');
    await expect(getFileWithRights(r, 'notes (2)/x.txt', 'rw')).rejects.toThrow(/read-only/);
    expect(await (await getFileWithRights(r, 'notes (2)/x.txt')).text()).toBe('two');
  });

  it('refuses rw through a case-different spelling of a read-only folder', async () => {
    const r = rights('ro', 'rw');
    await expect(getFileWithRights(r, 'NOTES/x.txt', 'rw')).rejects.toThrow(/read-only/);
    expect(await (await getFileWithRights(r, 'notes (2)/x.txt', 'rw')).text()).toBe('two');
  });

  it('does not number a folder because a hidden one shares its name', async () => {
    const r = () => [{ folder: a, right: 'ro' as const }];
    void hidden; // off folders are not in the list at all
    expect((await listFilesWithRights(r)).map((e) => e.path)).toEqual(['Notes', 'Notes/x.txt']);
  });
});

describe('a new lane store does not inherit grants', () => {
  it('clears the registry when a store is bound', () => {
    const first = new LaneStore();
    releaseGrantsOnEnd(first);
    setLaneGrant(first.open({ kind: 'mcp', session: 'a', client: 'X' }).id, grant({ 'f-docs': 'ro', 'f-docs2': 'ro', 'f-priv': 'ro' }));
    const second = new LaneStore();
    const lane = second.open({ kind: 'mcp', session: 'a', client: 'X' });
    releaseGrantsOnEnd(second);
    expect(laneGrantOf(lane.id)).toBeUndefined();
  });
});

describe('a lane whose saved rights are still being read back', () => {
  it('sees no folder, also with the old all-read-only default, and a real grant replaces the marker', async () => {
    setLaneGrant('lane-loading', loadingGrant());
    const rights = laneFolderRights('lane-loading', { enabled: () => true, connected: () => ALL });
    expect(rights()).toEqual([]);
    expect(await listFilesWithRights(rights)).toEqual([]);
    setLaneGrant('lane-loading', grant({ 'f-docs': 'ro' }));
    expect(rights().map((r) => r.folder.id)).toEqual(['h-docs']);
    setLaneGrant('lane-loading', undefined);
  });

  it('does not change a lane while the setting is off', () => {
    setLaneGrant('lane-loading', loadingGrant());
    expect(laneFolderRights('lane-loading', { enabled: () => false, connected: () => ALL })().map((r) => r.folder.id)).toEqual(['h-docs', 'h-docs2', 'h-priv']);
    setLaneGrant('lane-loading', undefined);
  });
});

describe('the file tools offered to MCP clients follow lane grants', () => {
  const only = mem('h-proj', 'proj', { 'a.txt': 'a' });
  const grant: LaneGrant = { projectId: 'p', version: 1, folders: [{ sourceId: 'h-proj', level: 'ro' }] };

  it('offers them while a lane has a grant on a project-only folder, though no folder is connected', async () => {
    const { offeredFolderRights, hasFolders } = await import('../../src/lib/files/rights');
    releaseGrantsOnEnd(new LaneStore());
    const resolve = (id: string) => (id === 'h-proj' ? only : undefined);
    expect(hasFolders(offeredFolderRights(() => [], resolve))).toBe(false);
    setLaneGrant('lane-1', grant);
    expect(hasFolders(offeredFolderRights(() => [], resolve))).toBe(true);
    // A grant with every folder off, or still loading, offers nothing.
    setLaneGrant('lane-1', { ...grant, folders: [{ sourceId: 'h-proj', level: 'off' }] });
    expect(hasFolders(offeredFolderRights(() => [], resolve))).toBe(false);
    setLaneGrant('lane-1', loadingGrant());
    expect(hasFolders(offeredFolderRights(() => [], resolve))).toBe(false);
    setLaneGrant('lane-1', undefined);
  });
});
