import { randomBytes } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, test, type Panel } from './fixtures';
import { freePort, mcpClient, textOf } from './mcp-client';
import { startSite } from './servers';

// Fields that pass every DOM rule (sizes, opacity and colours above their thresholds) but that a person
// cannot see are refused by a pixel check right before the action: hiding them changes nothing on the screen.

let site: Awaited<ReturnType<typeof startSite>>;
test.beforeAll(async () => {
  site = await startSite();
});
test.afterAll(() => site.close());

const REFUSED = /is not visible to people on this page \(hiding it does not change what the screen shows\)/;

async function connect(openPanel: (url: string, settings?: object) => Promise<Panel>, path = '/pixel-trap.html'): Promise<{ panel: Panel; client: Client }> {
  const port = await freePort();
  const token = randomBytes(32).toString('hex');
  const panel = await openPanel(`${site.url}${path}`, { bridge: { enabled: true, port, token } });
  const client = await mcpClient('claude-code', port, token);
  await expect(panel.page.getByTestId('bridge-dot')).toHaveClass(/on/, { timeout: 15_000 });
  return { panel, client };
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

/** The ref of the element a snapshot names (its role/name text contains `name`). */
function refOf(snapshot: string, name: string): number {
  const m = new RegExp(`\\[(\\d+)\\][^\\n]*"${name}`).exec(snapshot);
  if (!m) throw new Error(`no [ref] named ${name} in:\n${snapshot}`);
  return Number(m[1]);
}

test('fields that pass the DOM rules but cannot be seen are refused by click, type and fill_form, and nothing changes', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  const { target } = panel;
  try {
    const snap = textOf(await call(client, 'get_page'));
    const styles = () => target.evaluate(() => ['trap1', 'trap2', 'trap3', 'trap4', 'trap5', 'trap6'].map((id) => document.getElementById(id)!.getAttribute('style')));
    const stylesBefore = await styles();
    const state = () => target.evaluate(() => ({ checked: ['trap1', 'trap2', 'trap3'].map((id) => (document.getElementById(id) as HTMLInputElement).checked), t4: (document.getElementById('trap4') as HTMLInputElement).value, t5: (document.getElementById('trap5') as HTMLInputElement).value, t6: (document.getElementById('trap6') as HTMLInputElement).value }));

    const trap1 = refOf(snap, 'Trap one');
    const trap2 = refOf(snap, 'Trap two');
    const trap4 = refOf(snap, 'Trap four');
    const trap5 = refOf(snap, 'Trap five');
    const trap6 = refOf(snap, 'Trap six');
    const trap3 = Number(/\[(\d+)\][^\n]*"Yes please/.exec(snap)?.[1] ?? NaN);

    for (const ref of [trap1, trap2, trap3]) {
      const res = await call(client, 'click', { ref });
      expect(textOf(res)).toMatch(REFUSED);
    }
    for (const ref of [trap4, trap5, trap6]) {
      const res = await call(client, 'type', { ref, text: 'secret' });
      expect(textOf(res)).toMatch(REFUSED);
    }
    const form = textOf(await call(client, 'fill_form', { fields: [{ ref: trap1, value: true }, { ref: trap5, value: 'x' }] }));
    expect(form).toMatch(REFUSED);
    expect(await state()).toEqual({ checked: [false, false, false], t4: '', t5: '', t6: '' });
    // The check left no style behind.
    expect(await styles()).toEqual(stylesBefore);
  } finally {
    await client.close();
  }
});

test('normal fields still work: text, pale border, labels, drawn switches, an image radio, a select, a field beside an animation', async ({ openPanel }) => {
  const { panel, client } = await connect(openPanel);
  const { target } = panel;
  try {
    const snap = textOf(await call(client, 'get_page'));
    const timings: number[] = [];
    const timed = async <T>(fn: () => Promise<T>) => {
      const t0 = Date.now();
      const r = await fn();
      timings.push(Date.now() - t0);
      return r;
    };
    const ok = (res: unknown) => expect(textOf(res as never), snap).not.toMatch(REFUSED);

    ok(await timed(() => call(client, 'type', { ref: refOf(snap, 'Plain text'), text: 'hello' })));
    // Fields whose frame is drawn by a wrapper, a see-through input over a drawn selector, and small label-less controls.
    ok(await timed(() => call(client, 'type', { ref: refOf(snap, 'Wrapper search'), text: 'query' })));
    ok(await timed(() => call(client, 'type', { ref: refOf(snap, 'Wrapper number'), text: '42' })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Drawn select') })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Small check') })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Small radio') })));
    ok(await timed(() => call(client, 'type', { ref: refOf(snap, 'Pale border'), text: 'pale' })));
    ok(await timed(() => call(client, 'type', { ref: refOf(snap, 'Animated neighbour'), text: 'anim' })));
    ok(await timed(() => call(client, 'click', { ref: Number(/\[(\d+)\][^\n]*"Visible label/.exec(snap)?.[1]) })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Wrapped switch') })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Drawn switch') })));
    ok(await timed(() => call(client, 'click', { ref: refOf(snap, 'Image radio') })));
    ok(await timed(() => call(client, 'select_option', { ref: refOf(snap, 'Pick one'), option: 'two' })));

    expect(
      await target.evaluate(() => ({
        plain: (document.getElementById('plain') as HTMLInputElement).value,
        pale: (document.getElementById('pale') as HTMLInputElement).value,
        anim: (document.getElementById('anim') as HTMLInputElement).value,
        agree: (document.getElementById('agree') as HTMLInputElement).checked,
        swWrap: (document.getElementById('sw-wrap') as HTMLInputElement).checked,
        sw: (document.getElementById('sw') as HTMLInputElement).checked,
        radio: (document.getElementById('radio-img') as HTMLInputElement).checked,
        pick: (document.getElementById('pick') as HTMLSelectElement).value,
        wrapped: (document.getElementById('wrapped') as HTMLInputElement).value,
        wrappedNum: (document.getElementById('wrapped-num') as HTMLInputElement).value,
        smallCheck: (document.getElementById('small-check') as HTMLInputElement).checked,
        smallRadio: (document.getElementById('small-radio') as HTMLInputElement).checked,
      })),
    ).toEqual({ wrapped: 'query', wrappedNum: '42', smallCheck: true, smallRadio: true, plain: 'hello', pale: 'pale', anim: 'anim', agree: true, swWrap: true, sw: true, radio: true, pick: 'two' });
    console.log(`pixel check: calls took ${timings.join(', ')} ms each (whole tool call, check included)`);

    // fill_form goes through the same check.
    const form = textOf(await call(client, 'fill_form', { fields: [{ ref: refOf(snap, 'Plain text'), value: 'again' }, { ref: refOf(snap, 'Pick one'), value: 'one' }] }));
    expect(form).not.toMatch(REFUSED);
  } finally {
    await client.close();
  }
});

test('a centred search box is not refused when the first capture changes the viewport, and the text lands in it', async ({ openPanel }) => {
  // The debugger's first capture can shrink the viewport (a bar appears): a box centred in it moves, and a region measured before is stale.
  const { panel, client } = await connect(openPanel, '/pixel-centered.html');
  try {
    const snap = textOf(await call(client, 'get_page'));
    const res = textOf(await call(client, 'type', { ref: refOf(snap, 'Centered search'), text: 'hello' }));
    expect(res).not.toMatch(REFUSED);
    expect(await panel.target.evaluate(() => (document.getElementById('q') as HTMLTextAreaElement).value)).toBe('hello');
  } finally {
    await client.close();
  }
});
