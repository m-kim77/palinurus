/** A delegated run (delegate_task) as the run manager keeps it and hands it out. */
import type { TableData } from '../agent/table';
import type { StepStatus } from '../agent/agent';

/** running → (waiting_approval | waiting_user ⇄ running) → stopping → done. */
export type DelegateState = 'running' | 'waiting_approval' | 'waiting_user' | 'stopping' | 'done';

/** Why a run ended (§5). */
export type DelegateReason = 'answer' | 'max-steps' | 'repeating' | 'aborted' | 'error' | 'declined' | 'needs-user' | 'timeout';

/** Which limit a timeout hit: an approval card, a wait for the user's help, or the run's own time (§4.7). */
export type TimeoutScope = 'approval' | 'user' | 'execution';

/** The run's own verdict; the requester judges the whole goal itself (§4.7). */
export type DelegateOutcome = 'complete' | 'partial' | 'failed' | 'unverified';

/** Who asked: the MCP client program and the connection (session) that owns the run (§4.2, §4.4). */
export interface Requester {
  /** The connection the run belongs to; only it may read or stop the run. */
  session: string;
  /** The client as shown to the user ("Claude Code"). */
  client: string;
}

/** The connection that does the work, as the record shows it: never its key or address. */
export interface RunModel {
  /** The connection's id in Settings. */
  connection: string;
  /** What MCP clients see ("LM Studio · gemma-3-27b"). */
  label: string;
  /** ollama | openai | anthropic. */
  kind: string;
  /** The model the server had loaded when the run started. */
  model: string;
  /** The connection is on this computer or network (not an API provider); a yes/no only, never the address. */
  local?: boolean;
}

/** One tool call of the run, masked and trimmed. */
export interface DelegateStep {
  n: number;
  tool: string;
  /** The call's arguments with typed values, cookies and tokens hidden. */
  args: Record<string, unknown>;
  /** What the panel shows for the call. */
  label: string;
  /** Unset while the call runs. */
  ok?: boolean;
  result?: string;
  ms?: number;
  /** The call's result was longer than what is kept. */
  cut?: boolean;
}

/** A wait for a person: an approval card or the user's help (login, CAPTCHA, 2FA). */
export interface DelegateWait {
  id: string;
  kind: 'approval' | 'user';
  /** The question's kind ('click', 'upload', 'login', 'captcha'…). */
  reason: string;
  /** What the person is asked, masked. */
  message: string;
  /** When the wait expires (epoch ms). */
  deadline: number;
}

export interface ToolsChange {
  at: number;
  added: string[];
  removed: string[];
}

export interface DelegateUsage {
  modelCalls: number;
  modelMs: number;
  toolMs: number;
  promptTokens: number;
  outputTokens: number;
}

export interface PlanLine {
  text: string;
  status: StepStatus;
  note?: string;
}

/** A file a finished run handed to its requester (delegate-task §5). */
export interface DelegateArtifact {
  id: string;
  /** The run that made it. */
  run: string;
  /** Where the requester reads it: `@captures/<name>`. */
  path: string;
}

/** Everything kept about one run. Masked as it is built; nothing here holds a vault, secret or turn-secret value. */
export interface DelegateRecord {
  run: string;
  state: DelegateState;
  requester: Requester;
  /** The program that ran the model and the tools. */
  harness: 'Palinurus';
  model: RunModel;
  /** The instruction, masked. */
  task: string;
  maxSteps?: number;
  /** The tools offered at the start. */
  offeredTools: string[];
  /** Later changes of the offered tools (the user changed a setting or the vault). */
  toolsChanges: ToolsChange[];
  plan?: PlanLine[];
  steps: DelegateStep[];
  /** Steps dropped from the middle to keep the record small. */
  omittedSteps: number;
  /** What the model wrote between tool calls. */
  notes: string[];
  tables: TableData[];
  answer?: string;
  outcome?: DelegateOutcome;
  reason?: DelegateReason;
  timeoutScope?: TimeoutScope;
  /** The run did not stop in time after being told to (the reason above) and was cut off. */
  forcedEnd?: boolean;
  error?: string;
  /** The stuck-diagnosis (closed values only), once the one question was answered; set when a record is read. */
  blockedBy?: import('./diagnose').BlockedBy;
  wait?: DelegateWait;
  /** The latest progress line ("Click [12] → ok"). */
  last?: string;
  usage: DelegateUsage;
  /** New captures of this run the user chose to share with the requester: copied into its @captures/ when the run ended. */
  artifacts?: DelegateArtifact[];
  /** How long the run waited for a person (approvals, help) in all, so the usage record's time leaves it out. Never shown to an MCP client. */
  waitedMs?: number;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

/** How much of a record a reader gets back (§3.2). */
export type DelegateDetail = 'answer' | 'summary' | 'full';

/** A wait starting, ending or expiring, for the panel and notifications (§4.7.6). */
export interface WaitEvent {
  type: 'start' | 'end' | 'expired';
  run: string;
  wait: DelegateWait;
}
