import { describe, expect, it } from 'vitest';
import { readCliPrompt } from '../../src/sidepanel/components/terminal-tab/cli-prompt';

const hooks = [
  'Hooks need review',
  '9 hooks are new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '  1. Review hooks',
  '› 2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  'enter confirm  esc skip',
].join('\n');

describe('live terminal prompt recognition', () => {
  it.each(['  ', ' · '])('recognizes Codex key hints with separator %j', (sep) => {
    const path = '/Users/me/Documents/Palinurus 폴더';
    const folder = [
      'Folder access', path, 'Config, hooks, and exec policies from untrusted folders stay disabled.',
      '› 1. Open restricted', '  2. Back to Agent Command Center',
      ['enter continue', 'esc back', '^c quit'].join(sep),
    ].join('\n');
    expect(readCliPrompt('codex', folder)).toMatchObject({ path, selected: 0 });
    expect(readCliPrompt('codex', hooks.replace('confirm  esc', 'confirm' + sep + 'esc'))).toMatchObject({ selected: 1 });
  });

  it('identifies the actual highlighted trust choice even after keyboard navigation', () => {
    expect(readCliPrompt('codex', hooks)).toMatchObject({ selected: 1, trustIndex: 1 });
  });

  it('does not offer a response for a different agent, history, partial output or ambiguous selection', () => {
    expect(readCliPrompt('claude', hooks)).toBeNull();
    expect(readCliPrompt('codex', hooks + '\n$ ')).toBeNull();
    expect(readCliPrompt('codex', hooks.slice(0, -5))).toBeNull();
    expect(readCliPrompt('codex', hooks.replace('›', ' '))).toBeNull();
    expect(readCliPrompt('codex', hooks.replace('  1.', '❯ 1.'))).toBeNull();
    expect(readCliPrompt('codex', hooks.replace('Trust all', 'Delete all'))).toBeNull();
  });

  it('keeps the Claude directory visible and treats adding it as a trust decision', () => {
    const text = [
      'Adding a new directory:', '/Users/me/작업 폴더',
      "This session hasn't worked here before. Is this a directory you trust?",
      'No, start without it', '❯ Yes, add it', 'Enter to confirm · Esc to exit',
    ].join('\n');
    expect(readCliPrompt('claude', text)).toMatchObject({ path: '/Users/me/작업 폴더', selected: 1, trustIndex: 1 });
    expect(readCliPrompt('codex', text)).toBeNull();
  });
});
