import { describe, expect, it } from 'vitest';
import { effortChoiceKey, effortChoiceOf, MAX_EFFORT_CHOICES, parseEffortChoices, withEffortChoice } from '../../src/lib/native/effort-choice';

describe('effort choices per CLI and account', () => {
  it('keeps a choice by CLI and account, and answers the CLI default for none', () => {
    const one = withEffortChoice({}, 'claude', 'default:claude', 'high');
    const two = withEffortChoice(one, 'claude', 'claude2', 'max');
    expect(effortChoiceOf(two, 'claude', 'default:claude')).toBe('high');
    expect(effortChoiceOf(two, 'claude', 'claude2')).toBe('max');
    expect(effortChoiceOf(two, 'codex', 'default:codex')).toBe('');
    // Nothing was changed in place.
    expect(one).toEqual({ [effortChoiceKey('claude', 'default:claude')]: 'high' });
  });

  it('forgets a choice made back to the CLI default, and refuses a level the CLI does not take', () => {
    const chosen = withEffortChoice({}, 'codex', 'default:codex', 'xhigh');
    expect(withEffortChoice(chosen, 'codex', 'default:codex', '')).toEqual({});
    // Codex has no 'max': the old choice goes and nothing replaces it.
    expect(withEffortChoice(chosen, 'codex', 'default:codex', 'max')).toEqual({});
    expect(withEffortChoice({}, 'opencode', 'default:opencode', 'high')).toEqual({});
  });

  it('reads back only valid entries', () => {
    const raw = {
      'claude|default:claude': 'high',
      'codex|default:codex': 'max',
      'claude|x': 7,
      noseparator: 'high',
      '__proto__|x': 'high',
    };
    expect(parseEffortChoices(raw)).toEqual({ 'claude|default:claude': 'high' });
    expect(parseEffortChoices('nope')).toEqual({});
    expect(parseEffortChoices(null)).toEqual({});
    expect(parseEffortChoices([1])).toEqual({});
  });

  it('keeps no more than the cap', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_EFFORT_CHOICES + 10 }, (_, i) => [`claude|acct${i}`, 'low']));
    expect(Object.keys(parseEffortChoices(many))).toHaveLength(MAX_EFFORT_CHOICES);
  });
});
