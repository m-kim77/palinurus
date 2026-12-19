// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { LaneStore } from '../../src/lib/lane';
import type { PanelLanes } from '../../src/sidepanel/lanes';
import { SessionContextLine } from '../../src/sidepanel/sessions/SessionContextLine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let store: LaneStore;
let laneId: string;
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

function render(props: { needsAction?: boolean; project?: string } = {}) {
  act(() =>
    root.render(
      <SessionContextLine
        lanes={{ store } as unknown as PanelLanes}
        lane={laneId}
        needsAction={props.needsAction}
        projectRow={(onProject) => <ProjectStub name={props.project} onProject={onProject} />}
        targetBar={<div data-testid="work-target" />}
      />,
    ),
  );
}
function ProjectStub({ name, onProject }: { name?: string; onProject: (n: string | undefined) => void }) {
  useEffect(() => onProject(name), [onProject, name]);
  return <div data-testid="project-row" />;
}

beforeEach(() => {
  setLang('en');
  store = new LaneStore();
  laneId = store.open({ kind: 'mcp', session: 's', client: 'Claude Code' }).id;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('SessionContextLine', () => {
  it('is folded by default and summarizes the project and the tab count', () => {
    store.claim(laneId, 5);
    render({ project: 'Palinurus' });
    expect(q('session-context-summary')?.textContent).toBe('Palinurus · 1 tab');
    expect(q('session-context-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(q('session-context-body')?.hidden).toBe(true);
    expect(q('work-target')).toBeNull();
  });

  it('says there is no project when none is applied', () => {
    render();
    expect(q('session-context-summary')?.textContent).toBe('No project · 0 tabs');
  });

  it('unfolds to the project row and the work-target row', () => {
    render();
    act(() => void q('session-context-toggle')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(q('session-context-toggle')?.getAttribute('aria-expanded')).toBe('true');
    expect(q('session-context-body')?.hidden).toBe(false);
    expect(q('project-row')).not.toBeNull();
    expect(q('work-target')).not.toBeNull();
  });

  it('unfolds itself when the session waits for a folder', () => {
    render({ needsAction: false });
    expect(q('session-context-body')?.hidden).toBe(true);
    render({ needsAction: true });
    expect(q('session-context-body')?.hidden).toBe(false);
  });
});
