import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// Ways a risky press used to get past the approval question: typing "into" a button, a click that
// lands on a covering element, a select whose change acts at once, and Enter in a message box
// without a form. Each is called the way an MCP client calls it and declined in the side panel.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(`${site.url}/approval-gaps.html`, { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const refOf = (snapshot: string, name: string): number => {
  const m = new RegExp(`\\[(\\d+)\\][^\\n]*"${name}"`).exec(snapshot);
  if (!m) throw new Error(`no ref for "${name}" in:\n${snapshot}`);
  return Number(m[1]);
};

const log = (panel: Panel) => panel.target.locator('#log').textContent();

/** Calls the tool, declines the question the side panel must show, and returns the result. */
async function declined(panel: Panel, client: Client, name: string, args: Record<string, unknown>, question: string | RegExp) {
  const pending = client.callTool({ name, arguments: args });
  await expect(panel.page.getByTestId('bridge-confirm-bar')).toContainText(question, { timeout: 15_000 });
  await panel.page.getByTestId('bridge-confirm-deny').click();
  return pending;
}

test('type on a button neither clicks it nor types', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const out = await client.callTool({ name: 'type', arguments: { ref: refOf(page, 'Delete project'), text: 'x' } });
    expect(out.isError).toBe(true);
    expect(await log(panel)).toBe('log:');
  } finally {
    await client.close();
  }
});

test('a click that would land on a covering Delete button is asked about first', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const out = await declined(panel, client, 'click', { ref: refOf(page, 'Next page') }, 'Delete everything');
    expect(out.isError).toBe(true);
    expect(await log(panel)).toBe('log:');
  } finally {
    await client.close();
  }
});

test('choosing a risky option is asked about first, an ordinary one is not', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = refOf(page, 'Bulk action');
    const out = await declined(panel, client, 'select_option', { ref, option: 'Delete selected' }, 'Delete selected');
    expect(out.isError).toBe(true);
    expect(await log(panel)).toBe('log:');
    const ok = await client.callTool({ name: 'select_option', arguments: { ref, option: 'Archive selected' } });
    expect(ok.isError).toBeUndefined();
    expect(await log(panel)).toBe('log: bulk:archive');
  } finally {
    await client.close();
  }
});

test('Enter in a message box without a form is asked about first', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  try {
    const page = textOf(await client.callTool({ name: 'get_page', arguments: {} }));
    const ref = refOf(page, 'Message');
    const typed = await client.callTool({ name: 'type', arguments: { ref, text: 'hello' } });
    expect(typed.isError).toBeUndefined();
    const out = await declined(panel, client, 'press_key', { key: 'Enter' }, 'Send');
    expect(out.isError).toBe(true);
    const viaType = await declined(panel, client, 'type', { ref, text: 'again', submit: true }, 'Send');
    expect(viaType.isError).toBe(true);
    expect(await log(panel)).toBe('log:');
    // An ordinary field still takes text without a question.
    const name = await client.callTool({ name: 'type', arguments: { ref: refOf(page, 'Name'), text: 'Mina' } });
    expect(name.isError).toBeUndefined();
  } finally {
    await client.close();
  }
});
