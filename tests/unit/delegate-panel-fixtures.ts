import type { Diagnosis } from '../../src/lib/delegate/diagnose';
import type { DelegateRecord } from '../../src/lib/delegate/types';

export const record = (o: Partial<DelegateRecord> = {}): DelegateRecord => ({
  run: 'r1',
  state: 'running',
  requester: { session: 's1', client: 'Codex' },
  harness: 'Palinurus',
  model: { connection: 'p1', label: 'LM Studio · gemma-3-27b', kind: 'openai', model: 'gemma-3-27b' },
  task: 'find the price',
  maxSteps: 20,
  offeredTools: ['click', 'get_page'],
  toolsChanges: [],
  steps: [
    { n: 1, tool: 'get_page', args: {}, label: 'Read page', ok: true, result: 'ok', ms: 10 },
    { n: 2, tool: 'click', args: { ref: 3 }, label: 'Click [3]', ok: false, result: 'not found', ms: 5 },
  ],
  omittedSteps: 0,
  notes: [],
  tables: [],
  usage: { modelCalls: 2, modelMs: 1000, toolMs: 15, promptTokens: 10, outputTokens: 5 },
  startedAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  ...o,
});

export const SECRET_NEEDED = 'NEEDED-WORDS-xyz';
export const SECRET_NOTE = 'NOTE-WORDS-xyz';
export const SECRET_TOOL = 'secret_tool_xyz';

export const diagnosis = (o: Partial<Diagnosis['blockedBy']> = {}): Diagnosis => ({
  blockedBy: { kind: 'missing-tool', needed: 'save-file', where: 2, evidence: [{ type: 'failed-call', n: 2, tool: 'click', text: 'not-found' }], ...o },
  local: { neededText: SECRET_NEEDED, note: SECRET_NOTE, unofferedTools: [SECRET_TOOL] },
  usage: { modelCalls: 1, modelMs: 1, promptTokens: 1, outputTokens: 1 },
});
