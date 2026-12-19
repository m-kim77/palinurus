import { describe, expect, it, vi } from 'vitest';
import { ownerOf, recordsFor, runRecorded, type CallRecords } from '../../src/sidepanel/bridge-record';
import type { BridgeRecord } from '../../src/sidepanel/bridge';

function records() {
  const rows: BridgeRecord[] = [];
  const folderLost = vi.fn();
  const r: CallRecords = {
    push: (x) => rows.push({ ...x, id: rows.length, at: 0 }) - 1,
    patch: (id, p) => Object.assign(rows[id], p),
    folderLost,
  };
  return { r, rows, folderLost };
}

describe('a file-only call’s record', () => {
  it('is kept when the tool throws, and the call answers with the error', async () => {
    const { r, rows } = records();
    const out = await runRecorded(r, 'Codex', 'read_file', 'Read a.txt', async () => {
      throw new Error('boom');
    });
    expect(out).toEqual({ text: 'Error: boom', error: true });
    expect(rows).toMatchObject([{ client: 'Codex', name: 'read_file', label: 'Read a.txt', status: 'error', detail: 'Error: boom' }]);
  });

  it('points the user to a folder Chrome took access back from, as a browser call does', async () => {
    const { r, rows, folderLost } = records();
    const text = 'The folder "docs" can be read again only once the user allows it in the side panel.';
    const out = await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text, error: true }));
    expect(out.error).toBe(true);
    expect(folderLost).toHaveBeenCalledWith('Codex');
    expect(rows[0]).toMatchObject({ status: 'error', detail: text });
  });

  it('records an answered call as ok, with the tool’s own label', async () => {
    const { r, rows, folderLost } = records();
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a.txt', ms: 3, label: 'List docs' }));
    expect(rows[0]).toMatchObject({ status: 'ok', ms: 3, detail: 'a.txt', label: 'List docs' });
    expect(folderLost).not.toHaveBeenCalled();
  });
});

describe('which session a record belongs to', () => {
  it('carries the lane of a confirmed call, and the terminal session id only when it is the panel’s own', async () => {
    const { r, rows } = records();
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a' }), ownerOf('lane-1', 'term-1', 'term-1'));
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a' }), ownerOf('lane-2', 'term-x', 'term-1'));
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a' }), ownerOf('lane-3', undefined, 'term-1'));
    expect(rows[0]).toMatchObject({ lane: 'lane-1', sessionId: 'term-1', status: 'ok' });
    expect(rows[1]).toMatchObject({ lane: 'lane-2' });
    expect(rows[1]).not.toHaveProperty('sessionId');
    expect(rows[2]).not.toHaveProperty('sessionId');
  });

  it('gives a call with no resolved lane neither a lane nor a session id', async () => {
    const { r, rows } = records();
    expect(ownerOf(undefined, 'term-1', 'term-1')).toBeUndefined();
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a' }), ownerOf(undefined, 'term-1', 'term-1'));
    await runRecorded(r, 'Codex', 'list_files', 'List files', async () => ({ text: 'a' }));
    expect(rows.every((x) => !('lane' in x) && !('sessionId' in x))).toBe(true);
  });

  it('keeps two sessions’ records apart, in order, and never returns the lane-less ones', async () => {
    const { r, rows } = records();
    const run = (name: string, lane?: string) => runRecorded(r, 'Claude Code', name, name, async () => ({ text: 'ok' }), ownerOf(lane, undefined, undefined));
    await run('a1', 'A');
    await run('b1', 'B');
    await run('x');
    await run('a2', 'A');
    const before = JSON.stringify(rows);
    expect(recordsFor(rows, 'A').map((x) => x.name)).toEqual(['a1', 'a2']);
    expect(recordsFor(rows, 'B').map((x) => x.name)).toEqual(['b1']);
    expect(recordsFor(rows, 'C')).toEqual([]);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
