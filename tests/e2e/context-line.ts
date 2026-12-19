import type { Locator, Page } from '@playwright/test';

/**
 * Unfolds the session context line(s) in `scope` (the whole panel by default): the project row and the
 * work-target row live inside it and are visible only when it is open. A line already open stays open.
 */
export async function unfoldContext(scope: Page | Locator): Promise<void> {
  const folded = scope.locator('[data-testid="session-context-toggle"][aria-expanded="false"]:visible');
  for (let n = await folded.count(); n > 0; n = await folded.count()) await folded.first().click();
}
