import { describe, expect, it } from 'vitest';
import { activityVerb, brandOf, connectionWorker, DEFAULT_BRAND, shortModelName } from '../../src/lib/activity/brand';
import { setLang } from '../../src/lib/i18n';

describe('shortModelName', () => {
  it('names Claude models as people say them', () => {
    expect(shortModelName('claude-sonnet-5-5')).toBe('Sonnet 5.5');
    expect(shortModelName('claude-opus-4-1-20250805')).toBe('Opus 4.1');
    expect(shortModelName('claude-3-5-haiku-20241022')).toBe('Haiku 3.5');
    expect(shortModelName('anthropic/claude-haiku-5-5')).toBe('Haiku 5.5');
  });

  it('keeps other ids, without a path, a date or ":latest", and cuts long ones', () => {
    expect(shortModelName('models/gemini-3-pro')).toBe('gemini-3-pro');
    expect(shortModelName('gpt-5.1-2025-11-13')).toBe('gpt-5.1');
    expect(shortModelName('qwen3:latest')).toBe('qwen3');
    expect(shortModelName('a'.repeat(40))).toHaveLength(24);
    expect(shortModelName('  ')).toBe('AI');
  });
});

describe('brandOf', () => {
  it('colours the big makers and leaves everyone else on the default', () => {
    expect(brandOf('Claude Code').key).toBe('anthropic');
    expect(brandOf('gpt-5.1').key).toBe('openai');
    expect(brandOf('Codex').key).toBe('openai');
    expect(brandOf('gemini-3-pro').group).toBe('blue');
    expect(brandOf('deepseek-v3')).toBe(DEFAULT_BRAND);
    expect(brandOf('Cursor')).toBe(DEFAULT_BRAND);
  });

  it('gives a model on this machine the default even when a big maker made it', () => {
    expect(brandOf('gpt-oss-20b', true)).toBe(DEFAULT_BRAND);
    const local = connectionWorker({ kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'gpt-oss-20b', name: 'LM Studio' }, (u) => u.includes('localhost'));
    expect(local).toEqual({ who: 'gpt-oss-20b', brand: DEFAULT_BRAND });
    const api = connectionWorker({ kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', name: 'Claude' }, () => false);
    expect(api.who).toBe('Sonnet 5.5');
    expect(api.brand.key).toBe('anthropic');
  });
});

describe('activityVerb', () => {
  it('says what a call does, and "reading" for every reading tool', () => {
    setLang('ko');
    expect(activityVerb('click')).toBe('클릭 중');
    expect(activityVerb('get_page_text')).toBe('읽는 중');
    setLang('en');
    expect(activityVerb('scroll')).toBe('scrolling');
  });
});
