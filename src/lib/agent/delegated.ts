/** The delegation tools an MCP client gets (delegate_task and its result and stop). A delegated run is never offered them. */
export const DELEGATE_TOOL_NAMES: ReadonlySet<string> = new Set(['delegate_task', 'get_delegate_result', 'stop_delegate']);

/** The answer to a delegated run that tries to hand its work on again. */
export const REDELEGATION_REFUSED = 'Not run: this task was delegated to you, and a delegated run cannot delegate again. Do it yourself with the tools you were given, or say what is missing.';
