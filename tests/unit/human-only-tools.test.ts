import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});
const { getToolDefs, executeTool } = await import('../../src/lib/agent/tools');
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');

const HUMAN_ONLY = /resend|replay_request|send_request|intercept|pause_request|continue_request|modify_request/i;
const everything = { folders: [{ id: 'f', name: 'f' }] as never, vision: true, web: {} as never, tabs: {} as never, toolGroups: { qa: true, dev: true }, linkCheck: true, finishItem: { columns: [], submit: () => {} } };

describe('resending and intercepting requests are for the person at the panel only', () => {
  it('no tool offered to the model in a chat, a site test or an autopilot run does either', () => {
    const names = getToolDefs(everything as never).map((d) => d.name);
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => HUMAN_ONLY.test(n))).toEqual([]);
  });

  it('no tool offered over MCP does either', () => {
    const names = bridgeToolDefs(everything as never).map((d) => d.name);
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => HUMAN_ONLY.test(n))).toEqual([]);
  });

  it('a model that makes such a call up gets nothing done', async () => {
    for (const name of ['resend_request', 'intercept_requests', 'continue_request']) {
      const r = await executeTool(name, { url: 'https://shop.test/' }, { browser: {} as never, folders: [], vision: false });
      expect(r.error, name).toBe(true);
    }
  });
});

describe('auto-allow is switched on and off by the person at the panel only', () => {
  const SWITCH = /auto.?allow|always.?allow|allow.?rule|set_allow|confirm_(off|skip)|skip_confirm/i;

  it('no tool offered to the model or over MCP switches it, and none takes it as a parameter', () => {
    const defs = [...getToolDefs(everything as never), ...bridgeToolDefs(everything as never)];
    expect(defs.filter((d) => SWITCH.test(d.name)).map((d) => d.name)).toEqual([]);
    expect(defs.filter((d) => SWITCH.test(JSON.stringify(d.parameters))).map((d) => d.name)).toEqual([]);
  });

  it('a model that makes such a call up gets nothing done', async () => {
    for (const name of ['set_auto_allow', 'auto_allow', 'enable_auto_allow']) {
      const r = await executeTool(name, { sites: 'blog.naver.com', hours: 12 }, { browser: {} as never, folders: [], vision: false });
      expect(r.error, name).toBe(true);
    }
  });
});
