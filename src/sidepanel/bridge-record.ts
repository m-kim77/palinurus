/**
 * The panel's record of one MCP call (the bridge log's row), kept the same way for every kind of
 * call: "running" first, then its outcome, also when the tool throws. A folder Chrome took access
 * back from is pointed out to the user, who is likely in the terminal.
 */
import type { CallResult } from '../../mcp-bridge/src/protocol';
import type { ToolOutput } from '../lib/agent/tools';
import { isFolderPermissionError } from '../lib/files/store';
import type { LaneId } from '../lib/lane';
import type { BridgeRecord } from './bridge';

export interface CallRecords {
  push: (r: Omit<BridgeRecord, 'id' | 'at'>) => number;
  patch: (id: number, p: Partial<BridgeRecord>) => void;
  /** Tells the user Chrome took a folder's access back. */
  folderLost: (client: string) => void;
}

/** Whose call a record is: its lane, and the terminal session when the call is confirmed to be that session's. */
export type RecordOwner = Pick<BridgeRecord, 'lane' | 'sessionId'>;

/**
 * The owner of a call whose lane was resolved (through laneFor). The claimed session id counts only
 * when it is one of the panel's own terminal sessions (one id, or every running one); otherwise the
 * record has the lane and no session id.
 * No lane, no owner: such a call is attached to no session.
 */
export function ownerOf(lane: LaneId | undefined, claimedSessionId?: string, terminalSessionIds?: string | readonly (string | undefined)[]): RecordOwner | undefined {
  if (!lane) return undefined;
  const own = typeof terminalSessionIds === 'string' ? [terminalSessionIds] : (terminalSessionIds ?? []);
  return claimedSessionId && own.includes(claimedSessionId) ? { lane, sessionId: claimedSessionId } : { lane };
}

/** The records of one lane's session, in order. Records without a lane belong to no session. */
export function recordsFor(records: readonly BridgeRecord[], lane: LaneId): BridgeRecord[] {
  return records.filter((r) => r.lane === lane);
}

/** The tool's outcome, in the record. */
export function recordOutcome(records: CallRecords, id: number, client: string, label: string, out: ToolOutput, tab?: string): void {
  if (out.error && isFolderPermissionError(out.text)) records.folderLost(client);
  records.patch(id, {
    status: out.declined ? 'declined' : out.error ? 'error' : 'ok',
    ms: out.ms,
    detail: out.text,
    label: out.label ?? label,
    tab,
    images: out.images?.length || undefined,
  });
}

/** A call that failed with `text` (the tool threw, or the call was stopped). */
export function recordFailure(records: CallRecords, id: number, text: string): CallResult {
  records.patch(id, { status: 'error', detail: text });
  return { text, error: true };
}

/** Runs a call that has a record and nothing else around it (a file-only call with no tab). */
export async function runRecorded(records: CallRecords, client: string, name: string, label: string, run: () => Promise<ToolOutput>, owner?: RecordOwner): Promise<CallResult> {
  const id = records.push({ client, name, label, status: 'running', ...owner });
  try {
    const out = await run();
    recordOutcome(records, id, client, label, out);
    return { text: out.text, images: out.images, error: out.error, declined: out.declined };
  } catch (e) {
    return recordFailure(records, id, `Error: ${(e as Error).message}`);
  }
}
