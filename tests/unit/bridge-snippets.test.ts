import { describe, expect, test } from 'vitest';
import { claudeAddCommand, codexToml, hideToken } from '../../src/sidepanel/components/Bridge';

const TOKEN = 'a'.repeat(64);

describe('MCP client snippets in Settings', () => {
  test('the Claude Code command registers the bridge for the user with the token and the port', () => {
    const command = claudeAddCommand(18741, TOKEN);

    expect(command).toBe(`claude mcp add palinurus --scope user -e PALINURUS_TOKEN=${TOKEN} -e PALINURUS_PORT=18741 -- node /path/to/palinurus/mcp-bridge/src/index.ts`);
    expect(command).not.toContain('\n');
  });

  test('the command follows a changed port', () => {
    expect(claudeAddCommand(20000, TOKEN)).toContain('-e PALINURUS_PORT=20000 ');
  });

  test('a snippet is shown without the token until the user asks to see it', () => {
    const shown = hideToken(codexToml(18741, TOKEN), TOKEN);

    expect(shown).not.toContain(TOKEN);
    expect(shown).toContain('PALINURUS_TOKEN = "••••••••"');
    expect(shown).toContain('PALINURUS_PORT = "18741"');
  });

  test('a snippet with no token yet is left as it is', () => {
    expect(hideToken('PALINURUS_TOKEN = ""', '')).toBe('PALINURUS_TOKEN = ""');
  });
});
