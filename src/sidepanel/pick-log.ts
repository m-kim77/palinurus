/**
 * The tabs the user picked in the panel's tab picker since an MCP call last looked (workspaces
 * §3.1): the only session follows these, as a session followed the user's pick before lanes. Tabs
 * the chat opened, and a scope restored with a saved conversation, are not picks.
 */
export class PickLog {
  private picks: readonly number[] = [];

  /** The user picked `tab`; picked again, it counts as the latest. */
  record(tab: number): void {
    this.picks = [...this.picks.filter((t) => t !== tab), tab];
  }

  /** The picks since the last take that are still in `scope`, oldest first; the log is empty after. */
  take(scope: readonly number[]): number[] {
    const out = this.picks.filter((t) => scope.includes(t));
    this.picks = [];
    return out;
  }
}
