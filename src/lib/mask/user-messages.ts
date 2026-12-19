import type { ChatMessage, ToolCall } from '../providers/types';
import { maskUserValues } from './user-registry';

function maskDeep(value: unknown): unknown {
  if (typeof value === 'string') return maskUserValues(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)]));
  return value;
}

const maskCall = (call: ToolCall): ToolCall => ({ ...call, arguments: maskDeep(call.arguments) as ToolCall['arguments'] });

/** The messages with the user's hidden values replaced; the originals (the chat history) are left as they are. */
export function maskUserMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    const content = maskUserValues(m.content);
    if (m.role !== 'assistant' || !m.toolCalls?.length) return content === m.content ? m : { ...m, content };
    return { ...m, content, toolCalls: m.toolCalls.map(maskCall) };
  });
}
