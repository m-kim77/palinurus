import { describe, expect, it } from 'vitest';
import { projectsForBackup } from '../../src/lib/projects/backup';
import { addFolder, addProject, deleteProject, folderLabels, removeFolder, renameFolder } from '../../src/lib/projects/registry';
import { forgetLost, nextSessionRights, prefillRights, rememberApplied, sanitizeRights } from '../../src/lib/projects/rights';
import { EMPTY_PROJECTS, type FolderConnections, type ProjectsState } from '../../src/lib/projects/types';
import { validProjectsState } from '../../src/lib/projects/validate';

const ok = (...ids: string[]): FolderConnections => Object.fromEntries(ids.map((id) => [id, 'ok' as const]));

function shop(): ProjectsState {
  let s = addProject(EMPTY_PROJECTS, 'p1', 'Shop');
  s = addFolder(s, 'p1', { id: 'f1', name: 'docs' });
  s = addFolder(s, 'p1', { id: 'f2', name: 'photos', path: '/Users/me/photos' });
  return s;
}

describe('new projects and folders', () => {
  it('start with every folder off', () => {
    expect(prefillRights(shop(), 'p1', ok('f1', 'f2'), 'session')).toEqual({ f1: 'off', f2: 'off' });
    expect(addProject(EMPTY_PROJECTS, 'p9', 'Empty').projects[0].folders).toEqual([]);
  });

  it('give a folder added later no right, even when others have some', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    const more = addFolder(s, 'p1', { id: 'f3', name: 'orders' });
    expect(prefillRights(more, 'p1', ok('f1', 'f2', 'f3'), 'session')).toEqual({ f1: 'rw', f2: 'ro', f3: 'off' });
  });

  it('refuse bad input without touching the state', () => {
    const s = shop();
    expect(() => addProject(s, 'p1', 'Again')).toThrow();
    expect(() => addProject(s, 'p2', '  ')).toThrow();
    expect(() => addFolder(s, 'p1', { id: 'f1', name: 'dup' })).toThrow();
    expect(() => addFolder(s, 'nope', { id: 'x', name: 'x' })).toThrow();
    expect(s).toEqual(shop());
  });
});

describe('prefill', () => {
  it('uses what was last applied for the project and folder id', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    expect(prefillRights(s, 'p1', ok('f1', 'f2'), 'session')).toEqual({ f1: 'rw', f2: 'ro' });
  });

  it('does not read one project\'s memory in another', () => {
    let s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'rw' });
    s = addFolder(addProject(s, 'p2', 'Blog'), 'p2', { id: 'f1', name: 'docs' });
    expect(prefillRights(s, 'p2', ok('f1'), 'session')).toEqual({ f1: 'off' });
  });

  it('is empty for an unknown project, a delegation and external MCP', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'rw' });
    expect(prefillRights(s, 'zz', ok('f1'), 'session')).toEqual({});
    expect(prefillRights(s, 'p1', ok('f1', 'f2'), 'delegation')).toEqual({});
    expect(prefillRights(s, 'p1', ok('f1', 'f2'), 'external-mcp')).toEqual({});
  });

  it('does not change the state it reads', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    const before = structuredClone(s);
    prefillRights(s, 'p1', {}, 'session');
    expect(s).toEqual(before);
  });
});

describe('lost folders', () => {
  it('prefill off for a folder that lost its connection or permission', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    expect(prefillRights(s, 'p1', { f1: 'ok', f2: 'lost' }, 'session')).toEqual({ f1: 'rw', f2: 'off' });
    expect(prefillRights(s, 'p1', {}, 'session')).toEqual({ f1: 'off', f2: 'off' });
  });

  it('forget the old allow, so reconnecting does not restore it', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    const forgotten = forgetLost(s, 'p1', ['f2']);
    expect(prefillRights(forgotten, 'p1', ok('f1', 'f2'), 'session')).toEqual({ f1: 'rw', f2: 'off' });
    expect(forgetLost(s, 'p1', [])).toBe(s);
    expect(forgetLost(s, 'p1', ['unknown'])).toBe(s);
  });

  it('forgets only the folders named, not the ones missing from a partial list', () => {
    const s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'ro' });
    const after = forgetLost(s, 'p1', ['f1']);
    expect(after.remembered).toEqual({ p1: { f2: 'ro' } });
    expect(s.remembered).toEqual({ p1: { f1: 'rw', f2: 'ro' } });
  });

  it('never lets a lost folder be applied, whatever the sheet sent', () => {
    const project = shop().projects[0];
    expect(sanitizeRights(project, { f1: 'rw', f2: 'rw' }, { f1: 'ok', f2: 'lost' })).toEqual({ f1: 'rw', f2: 'off' });
  });

  it('drops unknown folder ids and bad values from what was chosen', () => {
    const project = shop().projects[0];
    expect(sanitizeRights(project, { f1: 'admin', ghost: 'rw' }, ok('f1', 'f2'))).toEqual({ f1: 'off', f2: 'off' });
  });
});

describe('same-name folders', () => {
  it('are distinct by id, and the display name gets a number', () => {
    let s = addFolder(addProject(EMPTY_PROJECTS, 'p', 'P'), 'p', { id: 'a', name: 'docs' });
    s = addFolder(s, 'p', { id: 'b', name: 'Docs' });
    s = addFolder(s, 'p', { id: 'c', name: 'docs' });
    expect(folderLabels(s.projects[0].folders).map((l) => l.label)).toEqual(['docs', 'Docs (2)', 'docs (3)']);
    s = rememberApplied(s, 'p', { a: 'rw', b: 'ro', c: 'off' });
    expect(prefillRights(s, 'p', ok('a', 'b', 'c'), 'session')).toEqual({ a: 'rw', b: 'ro', c: 'off' });
  });

  it('keep their own rights when one before them is removed and the numbers shift', () => {
    let s = addFolder(addProject(EMPTY_PROJECTS, 'p', 'P'), 'p', { id: 'a', name: 'docs' });
    s = addFolder(s, 'p', { id: 'b', name: 'docs' });
    s = rememberApplied(s, 'p', { a: 'off', b: 'rw' });
    s = removeFolder(s, 'p', 'a');
    expect(folderLabels(s.projects[0].folders)).toEqual([{ id: 'b', label: 'docs' }]);
    expect(prefillRights(s, 'p', ok('b'), 'session')).toEqual({ b: 'rw' });
  });
});

describe('a reused display number or id', () => {
  it('never brings back the rights of the folder that had it', () => {
    let s = addFolder(addProject(EMPTY_PROJECTS, 'p', 'P'), 'p', { id: 'a', name: 'docs' });
    s = addFolder(s, 'p', { id: 'b', name: 'docs' });
    s = rememberApplied(s, 'p', { a: 'ro', b: 'rw' });
    s = removeFolder(s, 'p', 'b');
    s = addFolder(s, 'p', { id: 'c', name: 'docs' });
    expect(folderLabels(s.projects[0].folders).map((l) => l.label)).toEqual(['docs', 'docs (2)']);
    expect(prefillRights(s, 'p', ok('a', 'c'), 'session')).toEqual({ a: 'ro', c: 'off' });
  });

  it('is wiped even if the memory still holds the id (a stale file)', () => {
    const stale: ProjectsState = { projects: addProject(EMPTY_PROJECTS, 'p', 'P').projects, remembered: { p: { b: 'rw' } } };
    const s = addFolder(stale, 'p', { id: 'b', name: 'docs' });
    expect(prefillRights(s, 'p', ok('b'), 'session')).toEqual({ b: 'off' });
  });

  it('also holds for a deleted and recreated project id', () => {
    let s = rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'rw' });
    s = deleteProject(s, 'p1');
    s = addFolder(addProject(s, 'p1', 'Shop'), 'p1', { id: 'f1', name: 'docs' });
    expect(prefillRights(s, 'p1', ok('f1'), 'session')).toEqual({ f1: 'off' });
  });
});

describe('session rights version', () => {
  it('starts at 1, stays on an identical apply and goes up on every change', () => {
    const v1 = nextSessionRights(undefined, 'p1', { f1: 'ro', f2: 'off' });
    expect(v1).toEqual({ projectId: 'p1', rights: { f1: 'ro', f2: 'off' }, version: 1 });
    expect(nextSessionRights(v1, 'p1', { f1: 'ro', f2: 'off' })).toBe(v1);
    const v2 = nextSessionRights(v1, 'p1', { f1: 'rw', f2: 'off' });
    expect(v2.version).toBe(2);
    expect(nextSessionRights(v2, 'p1', { f1: 'off', f2: 'off' }).version).toBe(3);
    expect(nextSessionRights(v2, 'p2', { f1: 'rw', f2: 'off' }).version).toBe(3);
  });

  it('leaves the earlier session object as it was', () => {
    const v1 = nextSessionRights(undefined, 'p1', { f1: 'ro' });
    nextSessionRights(v1, 'p1', { f1: 'rw' });
    expect(v1).toEqual({ projectId: 'p1', rights: { f1: 'ro' }, version: 1 });
  });
});

describe('editing leaves the input alone', () => {
  it('returns new states', () => {
    const s = shop();
    const before = structuredClone(s);
    renameFolder(s, 'p1', 'f1', 'renamed');
    removeFolder(s, 'p1', 'f1');
    rememberApplied(s, 'p1', { f1: 'rw' });
    expect(s).toEqual(before);
  });

  it('forgets a removed folder', () => {
    const s = removeFolder(rememberApplied(shop(), 'p1', { f1: 'rw', f2: 'rw' }), 'p1', 'f1');
    expect(s.remembered).toEqual({ p1: { f2: 'rw' } });
  });
});

describe('input checks', () => {
  const base = () => addProject(EMPTY_PROJECTS, 'p', 'P');

  it('throw for a bad path or handleId instead of dropping it', () => {
    expect(() => addFolder(base(), 'p', { id: 'a', name: 'x', path: 'relative/dir' })).toThrow(/path/);
    expect(() => addFolder(base(), 'p', { id: 'a', name: 'x', path: '/a\0b' })).toThrow(/path/);
    expect(() => addFolder(base(), 'p', { id: 'a', name: 'x', path: '/' + 'a'.repeat(1100) })).toThrow(/path/);
    expect(() => addFolder(base(), 'p', { id: 'a', name: 'x', handleId: 'bad id!' })).toThrow(/handleId/);
    expect(() => addFolder(base(), 'p', { id: 'bad id', name: 'x' })).toThrow(/id/);
  });

  it('accept a good path and handleId unchanged, and absent fields', () => {
    const s = addFolder(base(), 'p', { id: 'a', name: 'x', path: '/Users/me/x', handleId: 'h-1' });
    expect(s.projects[0].folders).toEqual([{ id: 'a', name: 'x', path: '/Users/me/x', handleId: 'h-1' }]);
    expect(addFolder(base(), 'p', { id: 'b', name: 'y' }).projects[0].folders).toEqual([{ id: 'b', name: 'y' }]);
  });

  it('still drops a bad field when reading storage', () => {
    const s = validProjectsState({ projects: [{ id: 'p', name: 'P', folders: [{ id: 'a', name: 'x', path: 'rel', handleId: '??' }] }] });
    expect(s.projects[0].folders).toEqual([{ id: 'a', name: 'x' }]);
  });
});

describe('names', () => {
  const bad = ['line\nbreak', 'tab\tname', 'a\u202Eb', 'zero\u200Bwidth', 'sep\u2028x', 'sep\u2029x', 'nul\0', 'x'.repeat(121)];

  it('refuse control and format characters and long folder names', () => {
    for (const name of bad) expect(() => addFolder(addProject(EMPTY_PROJECTS, 'p', 'P'), 'p', { id: 'a', name }), JSON.stringify(name)).toThrow();
  });

  it('refuse them in project names and renames', () => {
    for (const name of [...bad.slice(0, 7), 'x'.repeat(81)]) expect(() => addProject(EMPTY_PROJECTS, 'p', name), JSON.stringify(name)).toThrow();
    const s = shop();
    expect(() => renameFolder(s, 'p1', 'f1', 'a\u202Eb')).toThrow();
  });

  it('keep ordinary names, including Korean and emoji', () => {
    const s = addFolder(addProject(EMPTY_PROJECTS, 'p', '쇼핑몰 🛒'), 'p', { id: 'a', name: '상품 사진 (2)' });
    expect(s.projects[0].name).toBe('쇼핑몰 🛒');
  });

  it('drop a stored name that has such characters', () => {
    const s = validProjectsState({ projects: [{ id: 'p', name: 'ok', folders: [{ id: 'a', name: 'x\u202Ey' }, { id: 'b', name: 'fine' }] }, { id: 'q', name: 'a\nb', folders: [] }] });
    expect(s.projects).toEqual([{ id: 'p', name: 'ok', folders: [{ id: 'b', name: 'fine' }] }]);
  });
});

describe('validProjectsState', () => {
  it('keeps what fits, and rights only for folders that still exist', () => {
    const s = validProjectsState({
      projects: [
        { id: 'p1', name: ' Shop ', folders: [{ id: 'f1', name: 'docs', path: '/a/b' }, { id: 'f1', name: 'dup' }, { id: 'f2', name: 'x', path: 'relative' }, { id: 'bad id', name: 'x' }] },
        { id: 'p1', name: 'twin', folders: [] },
        { name: 'no id' },
      ],
      remembered: { p1: { f1: 'rw', f2: 'ro', gone: 'rw' }, other: { f1: 'rw' } },
    });
    expect(s.projects).toEqual([{ id: 'p1', name: 'Shop', folders: [{ id: 'f1', name: 'docs', path: '/a/b' }, { id: 'f2', name: 'x' }] }]);
    expect(s.remembered).toEqual({ p1: { f1: 'rw', f2: 'ro' } });
  });

  it('is empty for anything else, and survives hostile keys', () => {
    expect(validProjectsState(undefined)).toEqual(EMPTY_PROJECTS);
    expect(validProjectsState('x')).toEqual(EMPTY_PROJECTS);
    const hostile = JSON.parse('{"projects":[{"id":"__proto__","name":"x","folders":[{"id":"constructor","name":"y"}]}],"remembered":{"__proto__":{"constructor":"rw"}}}');
    const s = validProjectsState(hostile);
    expect(prefillRights(s, '__proto__', ok('constructor'), 'session')).toEqual({ constructor: 'rw' });
    expect(prefillRights(addProject(s, 'p', 'P'), 'p', {}, 'session')).toEqual({});
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
  });

  it('drops invalid levels', () => {
    const s = validProjectsState({ projects: [{ id: 'p', name: 'P', folders: [{ id: 'a', name: 'a' }] }], remembered: { p: { a: 'root' } } });
    expect(s.remembered).toEqual({});
  });
});

describe('export', () => {
  it('carries names and ids only: no path, no handle key, no remembered right', () => {
    let s = addFolder(shop(), 'p1', { id: 'f3', name: 'handle one', handleId: 'h-1' });
    s = rememberApplied(s, 'p1', { f1: 'rw', f2: 'rw', f3: 'ro' });
    const json = JSON.stringify(projectsForBackup(s));
    expect(json).not.toContain('/Users/me');
    expect(json).not.toContain('path');
    expect(json).not.toContain('h-1');
    expect(json).not.toContain('rw');
    expect(projectsForBackup(s)[0].folders.map((f) => f.name)).toEqual(['docs', 'photos', 'handle one']);
  });
});
