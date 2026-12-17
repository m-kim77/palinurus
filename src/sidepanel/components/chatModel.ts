// Who answers a direct chat, and what changes when the model changes mid-conversation (session-screen §7).
// Pure: the chat hook reads the items, this tells it what to add and what to drop.
import { isLocalUrl } from '../../lib/providers/util';
import type { ChatMessage, ProviderConfig } from '../../lib/providers/types';
import type { AnswerModel, UIItem } from './chatItems';

/** The connection that answers: its name, its model, and whether it runs on this computer (an Ollama server or a local address). */
export function answerModelOf(p: Pick<ProviderConfig, 'kind' | 'name' | 'model' | 'baseUrl'>): AnswerModel {
  return { name: p.name, model: p.model, local: p.kind === 'ollama' || isLocalUrl(p.baseUrl) };
}

export const sameModel = (a: AnswerModel, b: AnswerModel): boolean => a.name === b.name && a.model === b.model;

/** The model that answered last in these items (an answer's header or the divider that named it); none before the first tagged answer. */
export function modelOfItems(items: readonly UIItem[]): AnswerModel | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'divider') return it.model;
    if (it.kind === 'assistant' && it.model) return it.model;
  }
  return undefined;
}

/**
 * The divider to put in before the next request, when the conversation had a model and `next` is another one.
 * Null: the first answer, or the same model.
 */
export function dividerFor(items: readonly UIItem[], next: AnswerModel): AnswerModel | null {
  const prev = modelOfItems(items);
  return prev && !sameModel(prev, next) ? next : null;
}

/**
 * The history for a new model: the conversation and the tool results go over, the previous model's thinking does not
 * (it was written for that model; a new copy, nothing is edited in place).
 */
export function withoutThinking(history: readonly ChatMessage[]): ChatMessage[] {
  return history.map((m) => {
    if (m.role !== 'assistant' || m.reasoning === undefined) return m;
    const { reasoning: _dropped, ...rest } = m;
    return rest;
  });
}
