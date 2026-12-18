import { describe, expect, it } from 'vitest';
import { withoutFolderRights, type AppliedProject } from '../../src/sidepanel/sessions/applied-project';

const applied: AppliedProject = { projectId: 'p', session: { projectId: 'p', version: 3, rights: { a: 'rw', b: 'ro', c: 'off' } } };

describe('withoutFolderRights', () => {
  it('sets the named folders to off and keeps the others, without changing the original', () => {
    const next = withoutFolderRights(applied, new Set(['a']));
    expect(next.session.rights).toEqual({ a: 'off', b: 'ro', c: 'off' });
    expect(next.session.version).toBe(4);
    expect(applied.session.rights.a).toBe('rw');
  });

  it('returns the same choice when nothing is named', () => {
    expect(withoutFolderRights(applied, new Set())).toBe(applied);
  });
});
