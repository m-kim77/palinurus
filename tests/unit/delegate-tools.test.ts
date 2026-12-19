import { describe, expect, it, vi } from 'vitest';
import type { ToolDef } from '../../src/lib/providers/types';
import { DELEGATE_TOOL_NAMES } from '../../src/lib/agent/delegated';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});

const fakeDef = (name: string): ToolDef => ({ name, description: `fake ${name}`, parameters: { type: 'object', properties: {} } });

// Another module adds the delegation tools to a list getToolDefs builds (here through the recon group),
// so the test does not pass merely because no such tool exists yet.
vi.mock('../../src/lib/agent/recon-defs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/lib/agent/recon-defs')>();
  return { ...real, RECON_TOOLS: [...real.RECON_TOOLS, ...['delegate_task', 'get_delegate_result', 'stop_delegate'].map(fakeDef)] };
});

const { getToolDefs } = await import('../../src/lib/agent/tool-defs');
const { executeTool } = await import('../../src/lib/agent/tools');

const base = { folders: [], vision: false, toolGroups: { recon: true } };
const names = (ctx: Parameters<typeof getToolDefs>[0]) => getToolDefs(ctx).map((d) => d.name);

describe('delegation tools in a delegated run', () => {
  it('are offered to an ordinary run when something adds them (the hook works)', () => {
    const offered = names(base);

    for (const n of DELEGATE_TOOL_NAMES) expect(offered).toContain(n);
  });

  it('are filtered out of a delegated run’s tools', () => {
    const offered = names({ ...base, delegated: true });

    for (const n of DELEGATE_TOOL_NAMES) expect(offered).not.toContain(n);
    expect(offered).toContain('get_page');
  });

  it('are refused when the model calls one anyway', async () => {
    const out = await executeTool('delegate_task', { model: 'x', task: 't' }, { ...base, delegated: true, browser: { tabId: 1 } as never });

    expect(out).toMatchObject({ error: true });
    expect(out.text).toMatch(/cannot delegate again/);
  });
});
