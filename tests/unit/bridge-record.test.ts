import { describe, expect, it, vi } from 'vitest';
import { runRecorded, type CallRecords } from '../../src/sidepanel/bridge-record';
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
