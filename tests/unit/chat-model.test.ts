import { describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { answerModelOf, dividerFor, modelOfItems, withoutThinking } from '../../src/sidepanel/components/chatModel';
import { dividerText, type AnswerModel, type UIItem } from '../../src/sidepanel/components/chatItems';
import type { ChatMessage } from '../../src/lib/providers/types';

setLang('ko');

const gpt: AnswerModel = { name: 'OpenAI', model: 'gpt-x', local: false };
const qwen: AnswerModel = { name: 'Ollama', model: 'qwen3:14b', local: true };
const user = (id: number): UIItem => ({ id, kind: 'user', text: 'hi', attachments: [] });
const answer = (id: number, model?: AnswerModel): UIItem => ({ id, kind: 'assistant', text: 'ok', ...(model ? { model } : {}) });

describe('which model answers', () => {
  it('marks a connection local when it is an Ollama server or a local address, API otherwise', () => {
    expect(answerModelOf({ kind: 'ollama', name: 'Ollama', model: 'qwen3:14b', baseUrl: 'http://localhost:11434' })).toEqual(qwen);
    expect(answerModelOf({ kind: 'openai', name: 'LM Studio', model: 'm', baseUrl: 'http://127.0.0.1:1234/v1' }).local).toBe(true);
    expect(answerModelOf({ kind: 'openai', name: 'OpenAI', model: 'gpt-x', baseUrl: 'https://api.openai.com/v1' })).toEqual(gpt);
  });

  it('reads the last model from the items: an answer\'s header, or the divider that named a later one', () => {
    expect(modelOfItems([user(1), answer(2)])).toBeUndefined();
    expect(modelOfItems([user(1), answer(2, gpt)])).toEqual(gpt);
    expect(modelOfItems([user(1), answer(2, gpt), { id: 3, kind: 'divider', model: qwen }, user(4)])).toEqual(qwen);
  });
});

describe('the divider where the model changes (session-screen §7)', () => {
  it('is added only when the chat had an answering model and the next one is another', () => {
    expect(dividerFor([], gpt)).toBeNull();
    expect(dividerFor([user(1), answer(2)], gpt)).toBeNull();
    expect(dividerFor([user(1), answer(2, gpt)], gpt)).toBeNull();
    expect(dividerFor([user(1), answer(2, gpt)], qwen)).toEqual(qwen);
    // Same connection, another model.
    expect(dividerFor([user(1), answer(2, gpt)], { ...gpt, model: 'gpt-y' })).toEqual({ ...gpt, model: 'gpt-y' });
    // Back to the first one: another change.
    expect(dividerFor([user(1), answer(2, gpt), { id: 3, kind: 'divider', model: qwen }, user(4), answer(5, qwen)], gpt)).toEqual(gpt);
  });

  it('reads "여기부터 이름 · 모델 · 앞 대화를 이어받음"', () => {
    expect(dividerText(qwen)).toBe('여기부터 Ollama · qwen3:14b · 앞 대화를 이어받음');
  });

  it('hands the new model the conversation and tool results but not the old model\'s thinking, leaving the old history as it was', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', reasoning: 'secret chain of thought', toolCalls: [{ id: 'a', name: 'get_page', arguments: {} }] },
      { role: 'tool', toolCallId: 'a', name: 'get_page', content: 'the page' },
      { role: 'assistant', content: 'done', reasoning: 'more thinking' },
    ];
    const next = withoutThinking(history);
    expect(next.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(next[1]).toEqual({ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'get_page', arguments: {} }] });
    expect(next[2]).toBe(history[2]);
    expect(next[3]).toEqual({ role: 'assistant', content: 'done' });
    expect(next.every((m) => !('reasoning' in m))).toBe(true);
    expect(history[1]).toMatchObject({ reasoning: 'secret chain of thought' });
  });
});
