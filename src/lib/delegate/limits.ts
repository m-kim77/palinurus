/** The run manager's limits (§4.5, §4.6, §5, §10). */

const MINUTE = 60_000;

/** A run's own time, the clock stopped while it waits for a person (§4.7: default 30 minutes). */
export const RUN_LIMIT_MS = 30 * MINUTE;
/** Each approval card and each wait for the user's help, on its own (§4.7: 10 minutes). */
export const WAIT_LIMIT_MS = 10 * MINUTE;
/** A dropped bridge has this long to come back before its runs are stopped (§4.6: 2 minutes). */
export const BRIDGE_GRACE_MS = 2 * MINUTE;
/** A run told to stop has this long to end; after that it is cut off and its tabs and place are given back. */
export const STOP_GRACE_MS = 10_000;
/** The longest one wait for a result may last (§3.2: 300 seconds). */
export const MAX_RESULT_WAIT_MS = 300_000;
/** Result waits open at once for one run, and for one session (all its runs): a call past them answers at once. */
export const MAX_WAITS_PER_RUN = 1;
export const MAX_WAITS_PER_SESSION = 4;
/** max_steps may ask for at most this many (§3.1). */
export const MAX_STEPS_CAP = 100;

// "Decide after measuring" (§10): placeholders until real parallel runs and memory are measured.
/** Runs at once over all connections. */
export const MAX_RUNS = 3;
/** Runs at once on one connection: a local server mostly serves one request at a time. */
export const MAX_RUNS_PER_CONNECTION = 1;
/** Finished runs not yet read, per session; when full, new delegations are refused. */
export const MAX_UNVIEWED_PER_SESSION = 10;
/** Bytes of read finished records kept per session (JSON, UTF-8). */
export const MAX_VIEWED_BYTES_PER_SESSION = 2_000_000;

/** Read finished records kept per session (§10: the latest 20). */
export const MAX_VIEWED_PER_SESSION = 20;

/** How long the one stuck-diagnosis question may take (§4.8); after it the run is shown without a diagnosis answer (kind unknown). */
export const DIAGNOSE_LIMIT_MS = 120_000;

// What one record keeps (§5).
/** A tool result as kept, and as "full" returns it. */
export const KEPT_RESULT_CHARS = 2000;
/** A tool result as "summary" returns it. */
export const SUMMARY_RESULT_CHARS = 300;
/** Steps kept per record: the first ones and the latest ones; the middle is dropped and counted. */
export const KEPT_STEPS = 200;
/** Of KEPT_STEPS, how many of the first steps always stay. */
export const KEPT_HEAD_STEPS = 20;
/** Model notes kept per record (the latest), and the length of each. */
export const KEPT_NOTES = 50;
export const NOTE_CHARS = 500;
/** The final answer and an error message. */
export const ANSWER_CHARS = 20_000;
export const ERROR_CHARS = 1000;
/** Tables kept per record, rows per table, characters per cell. */
export const KEPT_TABLES = 10;
export const TABLE_ROWS = 200;
export const CELL_CHARS = 300;
/** A string argument of a tool call as kept. */
export const ARG_CHARS = 300;

/** A whole answer to one read (§5: "over the response limit, keep the first and last steps"). */
export const VIEW_MAX_CHARS = 60_000;
