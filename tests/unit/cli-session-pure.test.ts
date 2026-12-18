import { describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { allSessions, cliTabs, colorOf, helperIdOf, openCliSessions, tabIdOf, RESTORED_TAB_ID } from '../../src/sidepanel/sessions/cli-tabs';
import { limitLabel, limitRows } from '../../src/sidepanel/sessions/limit-rows';
import { MAX_PHOTO_BYTES, MAX_SESSION_PHOTOS, photoRefusal, toBase64 } from '../../src/sidepanel/sessions/photos';
import { HELPER_KEYS, STOP_KEY, copiesOnCtrlC, type KeyLike } from '../../src/sidepanel/terminal-keys';

setLang('ko');

const key = (over: Partial<KeyLike> = {}): KeyLike => ({ type: 'keydown', key: 'c', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...over });

describe('copiesOnCtrlC', () => {
  it('copies only with a selection', () => {
    expect(copiesOnCtrlC(key(), true)).toBe(true);
    expect(copiesOnCtrlC(key(), false)).toBe(false);
  });
  it('ignores the key release and other chords, so Ctrl+C reaches the CLI exactly once', () => {
    expect(copiesOnCtrlC(key({ type: 'keyup' }), true)).toBe(false);
    expect(copiesOnCtrlC(key({ key: 'v' }), true)).toBe(false);
    expect(copiesOnCtrlC(key({ shiftKey: true }), true)).toBe(false);
    expect(copiesOnCtrlC(key({ metaKey: true }), true)).toBe(false);
    expect(copiesOnCtrlC(key({ ctrlKey: false }), true)).toBe(false);
    expect(copiesOnCtrlC(key({ key: 'C' }), true)).toBe(true);
  });
  it('has one stop key and the five helper keys', () => {
    expect(STOP_KEY).toBe('\x1b');
    expect(HELPER_KEYS.map((k) => k.label)).toEqual(['Esc', 'Ctrl+C', 'Tab', '↑', '↓']);
    expect(HELPER_KEYS.find((k) => k.id === 'ctrl-c')!.data).toBe('\x03');
  });
});

describe('cliTabs', () => {
  const agents = [{ id: 'codex', name: 'Codex', tier: 'full' as const }];
  it('numbers the tabs of one CLI and falls back to the agent id', () => {
    const tabs = cliTabs({
      running: [{ session_id: 'a', workspace_id: 'w', agent: 'codex' }, { session_id: 'b', workspace_id: 'w', agent: 'codex' }, { session_id: 'c', workspace_id: 'w', agent: 'agy' }],
      ended: [],
      agents,
      waitingIds: [],
    });
    expect(tabs.map((t) => t.name)).toEqual(['Codex ①', 'Codex ②', 'agy ①']);
  });
  it('takes the colour and number of a session\'s lane when it is known, and gives each other session its own colour', () => {
    const tabs = cliTabs({
      running: [{ session_id: 'a', workspace_id: 'w', agent: 'codex' }, { session_id: 'b', workspace_id: 'w', agent: 'codex' }, { session_id: 'c', workspace_id: 'w', agent: 'codex' }],
      ended: [],
      agents,
      waitingIds: [],
      laneOf: (id) => (id === 'b' ? { color: 'pink', number: 3 } : undefined),
    });
    expect(tabs.map((t) => t.name)).toEqual(['Codex ①', 'Codex ③', 'Codex ③']);
    expect(tabs[1].color).toBe('pink');
    // Two sessions of one workspace no longer share a colour by default.
    expect(new Set([colorOf('a'), colorOf('c')]).size).toBe(2);
    expect(tabs[0].color).toBe(colorOf('a'));
    expect(tabs[2].color).toBe(colorOf('c'));
  });
  it('gives red to a session waiting for the user, orange when busy, green when quiet, none when ended', () => {
    const tabs = cliTabs({
      running: [
        { session_id: 'a', workspace_id: 'w', agent: 'codex', activity: 'busy' },
        { session_id: 'b', workspace_id: 'w', agent: 'codex', activity: 'idle' },
        { session_id: 'c', workspace_id: 'w', agent: 'codex', activity: 'busy' },
      ],
      ended: [{ session_id: 'd', workspace_id: 'w', agent: 'codex' }],
      agents,
      waitingIds: ['c'],
    });
    expect(tabs.map((t) => t.dot)).toEqual(['orange', 'green', 'red', 'none']);
    expect(allSessions(tabs).map((t) => t.id)).toEqual(['c', 'a', 'b', 'd']);
  });
  it('keeps a workspace’s colour stable, and maps the restored ended session to a tab id and back', () => {
    expect(colorOf('w1')).toBe(colorOf('w1'));
    expect(tabIdOf('')).toBe(RESTORED_TAB_ID);
    expect(helperIdOf(RESTORED_TAB_ID)).toBe('');
    expect(helperIdOf('s1')).toBe('s1');
  });
  it('counts every running session on its CLI’s default account', () => {
    expect(openCliSessions([{ session_id: 'a', workspace_id: 'w', agent: 'codex' }])).toEqual([{ kind: 'cli', accountId: 'default:codex' }]);
  });
});

describe('limitRows', () => {
  it('names windows the way the user knows them and carries the reset time', () => {
    expect(limitLabel('5h')).toBe('5시간');
    expect(limitLabel('weekly')).toBe('주간');
    expect(limitLabel('2d')).toBe('2일');
    expect(limitLabel('90m')).toBe('90분');
    expect(limitLabel('odd')).toBe('odd');
    expect(limitRows([{ window: '5h', used_percent: 31, resets_at_ms: 1_800_000_000_000 }, { window: 'weekly', used_percent: 10 }])).toEqual([
      { label: '5시간', usedPercent: 31, resetsAt: 1_800_000_000_000 },
      { label: '주간', usedPercent: 10 },
    ]);
    expect(limitRows(undefined)).toEqual([]);
  });
});

describe('photos', () => {
  it('refuses a fifth photo, a wrong type and a file over 10 MB, and accepts a good one', () => {
    expect(photoRefusal({ type: 'image/png', size: 10 }, 0)).toBeUndefined();
    expect(photoRefusal({ type: 'image/png', size: 10 }, MAX_SESSION_PHOTOS)).toContain('4장');
    expect(photoRefusal({ type: 'image/svg+xml', size: 10 }, 0)).toContain('png');
    expect(photoRefusal({ type: 'image/webp', size: MAX_PHOTO_BYTES + 1 }, 0)).toContain('10 MB');
    expect(photoRefusal({ type: 'image/gif', size: MAX_PHOTO_BYTES }, 3)).toBeUndefined();
  });
  it('encodes a large photo without overflowing the stack', () => {
    const big = new Uint8Array(300_000).fill(65);
    expect(toBase64(big).length).toBe(400_000);
    expect(toBase64(new Uint8Array([1, 2, 3]))).toBe('AQID');
  });
});
