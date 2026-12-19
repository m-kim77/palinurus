/**
 * ask_page: a separate model reads the page and hands back only the answer. The text is copied by
 * code (the same text get_page_text reads, or the HTML of refs), masked like every text result, cut
 * into chunks the reader can take, and sent in calls apart from the chat with no tools. The reply is
 * checked: a wrong shape is an error, and every quote must be in the text.
 */
import { runTimed } from './timed-action';
import type { BrowserController } from '../browser/actions';
import { createClient } from '../providers';
import type { LLMClient, ProviderConfig } from '../providers/types';
import { thinkingOf } from '../providers/thinking';
import { askArgs, type AskScope } from '../reader/args';
import { chunkText, READER } from '../reader/chunk';
import { chunkCharsFor, contextTokens } from '../reader/context';
import { readerErrorText } from '../reader/errors';
import { formatAskResult } from '../reader/format';
import { probeReader, type ReaderProbe } from '../reader/probe';
import { readChunks, type ReaderUsage } from '../reader/run';
import { appendUsageRecord, type RunSource } from '../usage/store';
import { getHtmlTool } from './html-tool';
import { readableText } from './read-tools';
import { sliceChars } from '../read/text-range';
import { typedSecretMask } from '../mask/context';
import type { ToolContext, ToolOutput } from './tools';

/** What a reader call used, for the usage store (never the text, the question or the answer). */
export interface ReaderUsageRecord extends ReaderUsage {
  providerKind: ProviderConfig['kind'];
  model: string;
  thinking: ProviderConfig['thinking'] | 'default';
  ms: number;
}

/** The reader as a run is given it: present when a model connection exists, and ask_page is offered. */
export interface ReaderSetup {
  provider?: ProviderConfig;
  /** The chosen connection is gone: the tool says so. */
  missing?: string;
  /** A client to use instead of one made from `provider` (tests). */
  client?: LLMClient;
  /** Where the reader's usage goes; the usage store by default. */
  recordUsage?: (u: ReaderUsageRecord) => void | Promise<void>;
  /** Asks a local server for its loaded model and context; probeReader by default. */
  probe?: (cfg: ProviderConfig) => Promise<ReaderProbe>;
}

const NO_READER = 'ask_page needs a model connection in Palinurus (Settings → Model), and none is set up. Read the page with get_page_text or search_text instead, or ask the user to add one.';

interface Source {
  text: string;
  base: number;
  offsetsIn?: string;
}

async function sourceText(b: BrowserController, scope: AskScope, ctx: ToolContext): Promise<Source | { error: string }> {
  const mask = typedSecretMask(ctx);
  if (scope.kind === 'refs') {
    const html = await getHtmlTool(b, { refs: scope.refs, depth: 10 }, { detail: 'full', rawSites: ctx.rawRequestSites ?? [], mask });
    if (html.error) return { error: html.text };
    return { text: html.text, base: 0, offsetsIn: 'the HTML of those refs (get_html shows it), not the page text' };
  }
  // The caller's own read state (load_all's collection): two MCP clients never read each other's.
  const all = (await readableText(b, mask, ctx.sites, ctx.clientId)).text;
  if (scope.kind === 'page') return { text: all, base: 0 };
  if (scope.offset >= all.length) return { error: `ask_page: offset ${scope.offset} is past the end of the page text (${all.length} chars).` };
  const part = sliceChars(all, scope.offset, scope.length ? scope.offset + scope.length : all.length);
  return { text: part.text, base: part.start };
}

/** The usage writer for a reader call: the run that made it is `source` (a delegated run's reads are `delegate`, not chat). */
export function readerUsageRecorder(source: RunSource): (u: ReaderUsageRecord) => Promise<void> {
  return (u) =>
    appendUsageRecord({
      id: `reader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: Date.now(),
      source,
      providerKind: u.providerKind,
      model: u.model,
      thinking: u.thinking ?? 'default',
      llmCalls: u.calls,
      toolCalls: 0,
      promptTokens: u.promptTokens,
      outputTokens: u.outputTokens,
      totalMs: u.ms,
      reason: 'reader',
    });
}

const defaultRecord = readerUsageRecorder('chat');

async function record(reader: ReaderSetup, cfg: ProviderConfig, usage: ReaderUsage, started: number): Promise<void> {
  if (!usage.calls) return;
  const rec: ReaderUsageRecord = { ...usage, providerKind: cfg.kind, model: cfg.model, thinking: thinkingOf(cfg) ?? 'default', ms: Date.now() - started };
  // Usage is a record, not the answer: a storage failure does not fail the call.
  await Promise.resolve((reader.recordUsage ?? defaultRecord)(rec)).catch(() => {});
}

/** The reader's connection with the model a local server has loaded, and its context in tokens. */
async function readerConnection(reader: ReaderSetup & { provider: ProviderConfig }): Promise<{ cfg: ProviderConfig; tokens: number }> {
  const probed = reader.client ? {} : await (reader.probe ?? probeReader)(reader.provider).catch(() => ({}) as ReaderProbe);
  const cfg = probed.model ? { ...reader.provider, model: probed.model } : reader.provider;
  return { cfg, tokens: contextTokens(cfg, probed.contextTokens).tokens };
}

export async function askPageTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const reader = ctx.reader;
  if (!reader) return { text: NO_READER, error: true };
  if (!reader.provider) return { text: reader.missing ?? NO_READER, error: true };
  const a = askArgs(args);
  if (!a.ok) return { text: a.error, error: true };
  if (ctx.signal?.aborted) return { text: 'Stopped: the run was stopped before the reader model started.', error: true };
  // The page can hang. The reader model has its own budget.
  const source = await runTimed(ctx, 'ask_page', (run) => sourceText(run.browser, a.scope, run));
  if ('out' in source) return source.out;
  const src = source.value;
  if ('error' in src) return { text: src.error, error: true };
  if (!src.text.trim()) return { text: 'ask_page: there is no text to read in that scope.', error: true };
  const { cfg, tokens } = await readerConnection({ ...reader, provider: reader.provider });
  const chunkChars = chunkCharsFor(tokens, a.maxAnswer);
  if (chunkChars < READER.minChunkChars) {
    return { text: `ask_page: the context of the reader model (${cfg.name}: about ${tokens} tokens) is too small to read page text with room for the answer. Lower max_answer_chars, or ask the user to raise the connection's context length or pick another reader model in Settings → Model.`, error: true };
  }
  const { chunks, readChars, total } = chunkText(src.text, chunkChars, READER.maxChunks);
  const client = reader.client ?? createClient(cfg);
  const started = Date.now();
  const out = await readChunks({ client, question: a.question, chunks, base: src.base, maxAnswer: a.maxAnswer, signal: ctx.signal });
  await record(reader, cfg, out.usage, started);
  if (!out.ok) return { text: out.cause !== undefined ? readerErrorText(out.cause, cfg) : out.error, error: true };
  return { text: formatAskResult({ parts: out.parts, dropped: out.dropped, readChars, total, maxAnswer: a.maxAnswer, offsetsIn: src.offsetsIn }) };
}
