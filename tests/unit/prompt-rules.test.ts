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
