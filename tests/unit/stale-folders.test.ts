import { describe, expect, it } from 'vitest';
import { addFolder, addProject, repathFolder } from '../../src/lib/projects/registry';
import { rememberApplied } from '../../src/lib/projects/rights';
import { EMPTY_PROJECTS } from '../../src/lib/projects/types';
import { staleFolders } from '../../src/sidepanel/sessions/stale-folders';

const folders = [
  { id: 'f1', name: 'docs', path: '/Users/me/work/docs' },
  { id: 'f2', name: 'app', path: '/Users/me/work/app' },
  { id: 'f3', name: 'chat only' },
];

describe('staleFolders', () => {
  it('finds the folder the helper says moved or was deleted, by the last segment of its stored path', () => {
    expect(staleFolders(folders, ['‘docs’ 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.'])).toEqual([{ id: 'f1', name: 'docs' }]);
  });

  it('also finds a folder that is a file now', () => {
    expect(staleFolders(folders, ['‘app’은(는) 폴더가 아닙니다.'])).toEqual([{ id: 'f2', name: 'app' }]);
  });

  it('leaves out reasons that are not about a missing folder, or name nothing the project has', () => {
    expect(staleFolders(folders, ['‘docs’ 폴더를 읽을 수 없습니다. 폴더 권한을 확인해 주세요.', '샌드박스를 만들지 못했습니다.'])).toEqual([]);
    expect(staleFolders(folders, ['‘other’ 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.'])).toEqual([]);
  });

  it('lists every folder that shares the name, since the helper does not say which', () => {
    const twins = [{ id: 'a', name: 'src', path: '/x/src' }, { id: 'b', name: 'src', path: '/y/src' }];
    expect(staleFolders(twins, ['‘src’ 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.']).map((f) => f.id)).toEqual(['a', 'b']);
  });
});

describe('staleFolders with the helper\'s own list', () => {
  it('matches the exact stored path, not the last segment', () => {
    const twins = [{ id: 'a', name: 'src', path: '/x/src' }, { id: 'b', name: 'src', path: '/y/src' }, { id: 'c', name: 'chat only' }];
    expect(staleFolders(twins, [], ['/y/src'])).toEqual([{ id: 'b', name: 'src' }]);
    expect(staleFolders(twins, [], ['/nowhere'])).toEqual([]);
  });

  it('keeps a folder listed once it was picked again, though its stored path is new', () => {
    const now = [{ id: 'a', name: 'src', path: '/new/src' }, { id: 'b', name: 'lib', path: '/y/lib' }];
    expect(staleFolders(now, [], ['/old/src', '/y/lib'], new Set(['a']))).toEqual([{ id: 'a', name: 'src' }, { id: 'b', name: 'lib' }]);
    expect(staleFolders(now, [], ['/old/src'], new Set())).toEqual([]);
  });

  it('does not read the reasons once a list is given (an empty list means none are stale)', () => {
    expect(staleFolders(folders, ['‘docs’ 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.'], [])).toEqual([]);
  });
});

describe('repathFolder', () => {
  const base = () => {
    let s = addProject(EMPTY_PROJECTS, 'p1', 'P');
    s = addFolder(s, 'p1', { id: 'f1', name: 'docs', path: '/a/docs' });
    s = addFolder(s, 'p1', { id: 'f2', name: 'app', path: '/a/app' });
    return rememberApplied(s, 'p1', { f1: 'rw', f2: 'ro' });
  };

  it('gives the folder its new path, keeps its id and name, and forgets what was remembered for it only', () => {
    const before = base();
    const next = repathFolder(before, 'p1', 'f1', '/b/docs');
    expect(next.projects[0]!.folders[0]).toEqual({ id: 'f1', name: 'docs', path: '/b/docs' });
    expect(next.remembered.p1).toEqual({ f2: 'ro' });
    // The state it came from is unchanged.
    expect(before.projects[0]!.folders[0]!.path).toBe('/a/docs');
    expect(before.remembered.p1).toEqual({ f1: 'rw', f2: 'ro' });
  });

  it('refuses a path another folder of the project has, a bad path and an unknown folder', () => {
    const s = base();
    expect(() => repathFolder(s, 'p1', 'f1', '/a/app')).toThrow(/already/);
    expect(() => repathFolder(s, 'p1', 'f1', 'relative/path')).toThrow();
    expect(() => repathFolder(s, 'p1', 'nope', '/b')).toThrow(/Unknown/);
  });
});
