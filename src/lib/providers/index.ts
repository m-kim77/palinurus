import { AnthropicClient } from './anthropic';
import { OllamaClient } from './ollama';
import { OpenAIClient } from './openai';
import type { LLMClient, ProviderConfig, ProviderKind } from './types';
import { trimSlash } from './util';

export * from './types';

export function createClient(cfg: ProviderConfig): LLMClient {
  switch (cfg.kind) {
    case 'ollama':
      return new OllamaClient(cfg);
    case 'anthropic':
      return new AnthropicClient(cfg);
    default:
      return new OpenAIClient(cfg);
  }
}

export interface Preset {
  key: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  local: boolean;
  needsKey: boolean;
  keyHint?: string;
  keyUrl?: string;
  note?: string;
}

export const PRESETS: Preset[] = [
  { key: 'ollama', label: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', local: true, needsKey: false },
  {
    key: 'lmstudio',
    label: 'LM Studio',
    kind: 'openai',
    baseUrl: 'http://localhost:1234/v1',
    local: true,
    needsKey: false,
    note: 'LM Studio → Developer 탭에서 "Start Server"를 켜세요.',
  },
  {
    key: 'unsloth',
    label: 'Unsloth Studio',
    kind: 'openai',
    baseUrl: 'http://localhost:8888/v1',
    local: true,
    needsKey: true,
    keyHint: 'sk-unsloth-…',
    note: 'Studio → Settings → API에서 키를 확인하세요. 포트는 8888 또는 8000.',
  },
  { key: 'llamacpp', label: 'llama.cpp server', kind: 'openai', baseUrl: 'http://localhost:8080/v1', local: true, needsKey: false },
  { key: 'vllm', label: 'vLLM', kind: 'openai', baseUrl: 'http://localhost:8000/v1', local: true, needsKey: false },
  {
    key: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    local: false,
    needsKey: true,
    keyHint: 'sk-…',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    local: false,
    needsKey: true,
    keyHint: 'sk-ant-…',
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  {
    key: 'gemini',
    label: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    local: false,
    needsKey: true,
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    local: false,
    needsKey: true,
    keyHint: 'sk-or-…',
    keyUrl: 'https://openrouter.ai/keys',
  },
  { key: 'custom', label: 'OpenAI 호환 (직접 입력)', kind: 'openai', baseUrl: 'http://localhost:8000/v1', local: true, needsKey: false },
];

export interface DetectedServer {
  preset: Preset;
  baseUrl: string;
  models: string[];
}

/** Probes the default ports of local LLM servers. */
export async function detectLocalServers(): Promise<DetectedServer[]> {
  const candidates = PRESETS.filter((p) => p.local && p.key !== 'custom');
  const results = await Promise.all(
    candidates.map(async (preset) => {
      try {
        const client = createClient({ id: 'probe', name: preset.label, kind: preset.kind, baseUrl: preset.baseUrl, model: '' });
        const models = await Promise.race([
          client.listModels(),
          new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500)),
        ]);
        return { preset, baseUrl: trimSlash(preset.baseUrl), models };
      } catch (e) {
        // A 401 on a key-protected preset means the server is there but needs a key (e.g. Unsloth).
        if (preset.needsKey && (e as { status?: number }).status === 401) return { preset, baseUrl: preset.baseUrl, models: [] };
        return null;
      }
    }),
  );
  return results.filter((r): r is DetectedServer => r !== null);
}
