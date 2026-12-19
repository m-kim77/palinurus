import { describe, expect, it } from 'vitest';
import { chooseFirstTab, LaneStore, NOTE_HANDOVER, NOTE_NEW_TAB, NOTE_VIEWED_TAKEN } from '../../src/lib/lane';
import type { FirstTabResult, LaneActivity, TabOwnerFacts } from '../../src/lib/lane';

const choiceOf = (r: FirstTabResult) => (r.ok ? r.choice : undefined);
const owners = (table: Record<number, TabOwnerFacts>) => (tab: number) => table[tab];
const mcpLane: TabOwnerFacts = { lane: 'other', kind: 'mcp', activity: 'running' };
const chatLane = (activity: LaneActivity): TabOwnerFacts => ({ lane: 'chat-1', kind: 'chat', activity });

describe('first tab of a new lane', () => {
  it('starts in the picked tab when no lane uses it', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 2, ownerOf: owners({}), firstMcp: false });

    expect(choice).toEqual({ action: 'claim', tab: 1, source: 'picked' });
  });

  it('falls back to the viewed tab when nothing was picked', () => {
    const choice = chooseFirstTab({ viewed: 2, ownerOf: owners({}), firstMcp: false });

    expect(choice).toEqual({ action: 'claim', tab: 2, source: 'viewed' });
  });

  it('falls back to the viewed tab when the picked one is another session’s, with no note', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 2, ownerOf: owners({ 1: mcpLane }), firstMcp: false });

    expect(choice).toEqual({ action: 'claim', tab: 2, source: 'viewed' });
  });

  it('with nothing picked and the viewed tab another session’s, the note names the viewed tab, not a pick', () => {
    const choice = chooseFirstTab({ viewed: 2, ownerOf: owners({ 2: mcpLane }), firstMcp: false });

    expect(choice).toEqual({ action: 'new-tab', note: NOTE_VIEWED_TAKEN });
  });

  it('opens a new tab and says why when both tabs belong to other lanes', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 2, ownerOf: owners({ 1: mcpLane, 2: mcpLane }), firstMcp: false });

    expect(choice).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
  });

  it('opens a new tab without a note when there is no picked or viewed tab', () => {
    const choice = chooseFirstTab({ ownerOf: owners({}), firstMcp: false });

    expect(choice).toEqual({ action: 'new-tab' });
  });

  it('looks at a tab once when it is both picked and viewed', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 1, ownerOf: owners({ 1: mcpLane }), firstMcp: false });

    expect(choice).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
  });

  it('treats a picked tab the requester already owns as its own, with no note', () => {
    const own: TabOwnerFacts = { lane: 'me', kind: 'mcp', activity: 'running' };

    const choice = chooseFirstTab({ lane: 'me', picked: 1, viewed: 2, ownerOf: owners({ 1: own }), firstMcp: false });

    expect(choice).toEqual({ action: 'claim', tab: 1, source: 'picked' });
  });

  it('never takes a tab from a chat for a session that is not the first MCP', () => {
    const choice = chooseFirstTab({ picked: 1, ownerOf: owners({ 1: chatLane('idle') }), firstMcp: false });

    expect(choice.action).toBe('new-tab');
  });
});

describe('handover from an idle chat', () => {
  it('lets the first MCP session take the picked tab of an idle chat', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 2, ownerOf: owners({ 1: chatLane('idle') }), firstMcp: true });

    expect(choice).toEqual({ action: 'claim', tab: 1, source: 'picked', handover: 'chat-1', note: NOTE_HANDOVER });
  });

  it('lets the first MCP session take the viewed tab of an idle chat', () => {
    const choice = chooseFirstTab({ viewed: 2, ownerOf: owners({ 2: chatLane('idle') }), firstMcp: true });

    expect(choice).toMatchObject({ action: 'claim', tab: 2, source: 'viewed', handover: 'chat-1' });
  });

  it.each<LaneActivity>(['running', 'waiting', 'paused'])('refuses the tab of a chat that is %s', (activity) => {
    const choice = chooseFirstTab({ picked: 1, ownerOf: owners({ 1: chatLane(activity) }), firstMcp: true });

    expect(choice).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
  });

  it('uses the viewed tab when the picked tab’s chat is running', () => {
    const choice = chooseFirstTab({ picked: 1, viewed: 2, ownerOf: owners({ 1: chatLane('running') }), firstMcp: true });

    expect(choice).toEqual({ action: 'claim', tab: 2, source: 'viewed' });
  });

  it('never takes the tab of another MCP lane, even an idle one', () => {
    const choice = chooseFirstTab({ picked: 1, ownerOf: owners({ 1: { ...mcpLane, activity: 'idle' } }), firstMcp: true });

    expect(choice.action).toBe('new-tab');
  });
});

describe('first tab assigned in the store', () => {
  function chatWithTab() {
    const store = new LaneStore();
    const chat = store.open({ kind: 'chat', conversation: 'history', view: 'v1', client: 'Sonnet' });
    store.claim(chat.id, 5);
    const session = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    return { store, chat, session };
  }

  it('moves the idle chat’s tab to the first MCP session and tells the chat it lost it', () => {
    const { store, chat, session } = chatWithTab();
    const left: string[] = [];
    store.onTabLeft((e) => left.push(`${e.lane}:${e.tab}:${e.reason}`));

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(assigned).toMatchObject({ choice: { action: 'claim', tab: 5, handover: chat.id }, from: chat.id });
    expect(store.ownerOf(5)).toBe(session.id);
    expect(store.tabsOf(chat.id)).toEqual([]);
    expect(left).toEqual([`${chat.id}:5:moved`]);
    // An idle chat with no tab waits for nothing: it takes the viewed tab when the user sends.
    expect(store.get(chat.id)?.awaitingTab).toBe(false);
  });

  it('refuses the tab when the chat is running and opens a new tab instead', () => {
    const { store, chat, session } = chatWithTab();
    store.setActivity(chat.id, 'running');

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(choiceOf(assigned)).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(5)).toBe(chat.id);
  });

  it('refuses the tab when the chat waits for an approval', () => {
    const { store, chat, session } = chatWithTab();
    store.addPending(chat.id, { id: 'card', kind: 'approval' });

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(choiceOf(assigned)?.action).toBe('new-tab');
    expect(store.ownerOf(5)).toBe(chat.id);
  });

  it('hands a second MCP session no tab of the first, since only the first may take over', () => {
    const { store, session } = chatWithTab();
    store.assignFirstTab(session.id, { picked: 5 });
    const second = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });

    const assigned = store.assignFirstTab(second.id, { picked: 5 });

    expect(choiceOf(assigned)).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(5)).toBe(session.id);
  });

  it('does not let a second MCP session take an idle chat’s tab once the first holds a tab', () => {
    const store = new LaneStore();
    const first = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    store.claim(first.id, 1);
    const chat = store.open({ kind: 'chat', conversation: 'history', view: 'v1', client: 'Sonnet' });
    store.claim(chat.id, 5);
    const second = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });

    const assigned = store.assignFirstTab(second.id, { picked: 5 });

    expect(choiceOf(assigned)?.action).toBe('new-tab');
    expect(store.ownerOf(5)).toBe(chat.id);
  });

  it('gives the tab to the first of two sessions that connect at once', async () => {
    const store = new LaneStore();
    const one = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const two = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    const connect = async (id: string) => {
      await Promise.resolve();
      return store.assignFirstTab(id, { picked: 7, viewed: 8 });
    };

    const [a, b] = await Promise.all([connect(one.id), connect(two.id)]);

    expect(choiceOf(a)).toMatchObject({ action: 'claim', tab: 7 });
    expect(choiceOf(b)).toMatchObject({ action: 'claim', tab: 8, source: 'viewed' });
    expect(store.ownerOf(7)).toBe(one.id);
    expect(store.ownerOf(8)).toBe(two.id);
  });

  it('sends the later of two concurrent sessions to a new tab when only one tab is offered', async () => {
    const store = new LaneStore();
    const one = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const two = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    const connect = async (id: string) => {
      await Promise.resolve();
      return store.assignFirstTab(id, { picked: 7 });
    };

    const [a, b] = await Promise.all([connect(one.id), connect(two.id)]);

    expect(choiceOf(a)?.action).toBe('claim');
    expect(choiceOf(b)).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(7)).toBe(one.id);
  });

  it('refuses a second call and names the lane’s current tab', () => {
    const { store, session } = chatWithTab();
    store.setActivity(store.chatLanes('history')[0]!.id, 'running');
    store.assignFirstTab(session.id, { picked: 6 });

    const again = store.assignFirstTab(session.id, { picked: 5, viewed: 9 });

    expect(again).toEqual({ ok: false, reason: 'already-assigned', tabs: [6] });
    expect(store.ownerOf(9)).toBeUndefined();
  });

  it('refuses a second call after a new-tab choice, before the new tab is claimed', () => {
    const { store, chat, session } = chatWithTab();
    store.setActivity(chat.id, 'running');
    store.assignFirstTab(session.id, { picked: 5 });

    const again = store.assignFirstTab(session.id, { viewed: 9 });

    expect(again).toEqual({ ok: false, reason: 'already-assigned', tabs: [] });
  });

  it('refuses a lane that got a tab by another way', () => {
    const { store, session } = chatWithTab();
    store.claim(session.id, 30);

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(assigned).toEqual({ ok: false, reason: 'already-assigned', tabs: [30] });
    expect(store.ownerOf(5)).not.toBe(session.id);
  });

  it('lets no MCP session take over an idle chat’s tab while another MCP lane exists, even one with no tab', () => {
    const { store, chat, session } = chatWithTab();
    store.open({ kind: 'mcp', session: 's2', client: 'Codex' });

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(choiceOf(assigned)).toEqual({ action: 'new-tab', note: NOTE_NEW_TAB });
    expect(store.ownerOf(5)).toBe(chat.id);
  });

  it('lets the first MCP session take over again once the other MCP lane ended', () => {
    const { store, session } = chatWithTab();
    const other = store.open({ kind: 'mcp', session: 's2', client: 'Codex' });
    store.end(other.id);

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(choiceOf(assigned)).toMatchObject({ action: 'claim', tab: 5 });
  });

  it('claims nothing for an ended lane', () => {
    const { store, session } = chatWithTab();
    store.end(session.id);

    const assigned = store.assignFirstTab(session.id, { picked: 5 });

    expect(assigned).toEqual({ ok: false, reason: 'no-lane' });
  });
});
