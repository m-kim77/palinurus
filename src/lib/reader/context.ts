/**
 * How much a reader model can take in one call. Known per connection: the context length the user
 * set (numCtx), what Ollama is sent by default, Anthropic's long context, or what a local server
 * (LM Studio) reports for the loaded model; otherwise a conservative fallback.
 */
import type { ProviderConfig } from '../providers/types';
import { isLocalUrl } from '../providers/util';
import { READER } from './chunk';

/** What the Ollama client sends as num_ctx when the connection sets none (see providers/ollama.ts). */
export const OLLAMA_SENT_CTX = 16384;
const ANTHROPIC_CTX = 200_000;

export type ContextSource = 'setting' | 'server' | 'known' | 'fallback';

export function contextTokens(cfg: Pick<ProviderConfig, 'kind' | 'baseUrl' | 'numCtx'>, reported?: number): { tokens: number; source: ContextSource } {
  if (cfg.numCtx && cfg.numCtx > 0) return { tokens: cfg.numCtx, source: 'setting' };
  if (cfg.kind === 'ollama') return { tokens: OLLAMA_SENT_CTX, source: 'known' };
  if (cfg.kind === 'anthropic') return { tokens: ANTHROPIC_CTX, source: 'known' };
  if (reported && reported > 0) return { tokens: reported, source: 'server' };
  return { tokens: isLocalUrl(cfg.baseUrl) ? READER.localFallbackTokens : READER.cloudFallbackTokens, source: 'fallback' };
}

/** Characters of page text per call: the context less the prompt and the answer, at most the ceiling. */
export function chunkCharsFor(tokens: number, answerChars: number): number {
  const answerTokens = Math.ceil(answerChars / READER.charsPerToken);
  const room = tokens - READER.promptReserveTokens - answerTokens;
  return Math.max(0, Math.min(READER.maxChunkChars, Math.floor(room * READER.charsPerToken)));
}

const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);

/** LM Studio's /api/v0/models (a list) or /api/v0/models/{id} (one): the loaded context of `model`, else its maximum. */
export function parseLMStudioContext(body: unknown, model: string): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { data?: unknown; id?: unknown };
  const entries: unknown[] = Array.isArray(b.data) ? b.data : [b];
  const entry = entries.find((e) => !!e && typeof e === 'object' && (e as { id?: unknown }).id === model) as Record<string, unknown> | undefined;
  return entry ? (posInt(entry.loaded_context_length) ?? posInt(entry.max_context_length)) : undefined;
}
