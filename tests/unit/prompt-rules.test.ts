import { describe, expect, it, vi } from 'vitest';

const on = { addListener: vi.fn(), removeListener: vi.fn() };
vi.stubGlobal('chrome', {
  debugger: { onEvent: on, onDetach: on },
  tabs: { onCreated: on, onUpdated: on, onRemoved: on, onReplaced: on },
  storage: { local: { get: vi.fn(), set: vi.fn() }, onChanged: on },
});
const { buildSystemPrompt } = await import('../../src/lib/agent/agent');
const { INSTRUCTIONS } = await import('../../mcp-bridge/src/server');

const reader = { provider: { id: 'p', name: 'Local', kind: 'openai' as const, baseUrl: 'http://localhost:1234/v1', model: 'm' } };

describe('CAPTCHA rule', () => {
  it('the chat system prompt tells the model never to solve or get around a CAPTCHA', () => {
    expect(buildSystemPrompt({ folders: [], vision: false })).toMatch(/Never try to solve or get around a CAPTCHA or bot check/);
  });
  it('the MCP server instructions say the same', () => {
    expect(INSTRUCTIONS).toMatch(/Never try to solve or get around a CAPTCHA or bot check/);
  });
});

describe('batch and reader lines', () => {
  it('names run_steps and fill_form, and ask_page only when a reader exists', () => {
    const plain = buildSystemPrompt({ folders: [], vision: false });
    expect(plain).toMatch(/run_steps/);
    expect(plain).toMatch(/fill_form/);
    expect(plain).not.toMatch(/ask_page/);
    expect(buildSystemPrompt({ folders: [], vision: false, reader })).toMatch(/ask_page/);
  });
  it('a read-only run is not told about the batch tools it cannot use', () => {
    expect(buildSystemPrompt({ folders: [], vision: false, readOnly: true })).not.toMatch(/run_steps/);
  });
  it('the MCP instructions mention the three tools', () => {
    for (const name of ['run_steps', 'fill_form', 'ask_page']) expect(INSTRUCTIONS).toContain(name);
  });
});

describe('recon lines', () => {
  it('the chat prompt explains the recon tools only when the group is on', () => {
    expect(buildSystemPrompt({ folders: [], vision: false })).not.toMatch(/resend_request/);
    const on = buildSystemPrompt({ folders: [], vision: false, toolGroups: { recon: true } });
    expect(on).toMatch(/resend_request/);
    expect(on).toMatch(/allowed to test/);
    expect(on).toMatch(/not confirmed vulnerabilities/);
    for (const name of ['get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames', 'compare_access']) expect(on).toContain(name);
    expect(on).toMatch(/identity/);
  });
  it('the MCP instructions name the recon tools and the approval and rate limit', () => {
    for (const name of ['resend_request', 'endpoint_map', 'check_security_headers', 'get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames', 'compare_access']) expect(INSTRUCTIONS).toContain(name);
    expect(INSTRUCTIONS).toMatch(/never see.*identit/);
    expect(INSTRUCTIONS).toMatch(/rate-limited/);
  });
});

describe("the user's permission level and rules", () => {
  const ALLOWED = /What the user's permission level or rules allow is done without asking the user again in chat/;
  const FINAL = /allowed by (the )?level or (a )?rule is final/i;

  it('the chat system prompt says not to ask again in chat for what the level or a rule allows, and that such a result is final', () => {
    const prompt = buildSystemPrompt({ folders: [], vision: false });
    expect(prompt).toMatch(ALLOWED);
    expect(prompt).toMatch(FINAL);
    expect(prompt).toMatch(/declined.*do not retry/i);
  });

  it('the MCP server instructions say the same and keep the declined rule', () => {
    expect(INSTRUCTIONS).toMatch(ALLOWED);
    expect(INSTRUCTIONS).toMatch(FINAL);
    expect(INSTRUCTIONS).toMatch(/If the user declines, the action was not done: do not retry it/);
    expect(INSTRUCTIONS).toMatch(/the user's rule refuses this/);
  });
});

it('keeps the personal workflow in both MCP servers and the interactive chat prompt', async () => {
  const { readFileSync } = await import('node:fs');
  const go = readFileSync(new URL('../../helper/mcpserver/server.go', import.meta.url), 'utf8');
  const chat = buildSystemPrompt({ folders: [], vision: false, reader });
  for (const text of [chat, INSTRUCTIONS]) {
    expect(text).toMatch(/list_personal.*memory_query.*ask_user_info.*fill_personal/s);
    expect(text).toContain('wait_user');
    expect(text).toContain('10 minutes');
    expect(text).toContain('Prefer ask_page');
    expect(text).toContain('avoid screenshots');
    expect(text).not.toContain('90 seconds');
  }
  expect(go).toContain(INSTRUCTIONS);
});
