import { AnthropicClient } from './anthropic';
import { OllamaClient } from './ollama';
import { OpenAIClient } from './openai';
import type { LLMClient, ProviderConfig, ProviderKind } from './types';
import { trimSlash } from './util';
import { maskUserMessages } from '../mask/user-messages';
import { USER_MASKS_UNAVAILABLE, userMasksReady } from '../mask/user-rules';

export * from './types';
export * from './thinking';

/** The last gate before a model: the user's hidden values never leave in a message, whoever built it. */
function withUserMasks(client: LLMClient): LLMClient {
  const guarded = Object.create(client) as LLMClient;
  guarded.chat = async (messages, ...rest) => {
    if (!(await userMasksReady())) throw new Error(USER_MASKS_UNAVAILABLE);
    return client.chat(maskUserMessages(messages), ...rest);
  };
  return guarded;
}

export function createClient(cfg: ProviderConfig): LLMClient {
  return withUserMasks(createRawClient(cfg));
}

function createRawClient(cfg: ProviderConfig): LLMClient {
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
  /** Setup hint shown in the provider form. */
  note?: { ko: string; en: string };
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
    note: { ko: 'LM Studio → Developer 탭에서 "Start Server"를 켜세요.', en: 'In LM Studio open the Developer tab and turn on "Start Server".' },
  },
  {
    key: 'unsloth',
    label: 'Unsloth Studio',
    kind: 'openai',
    baseUrl: 'http://localhost:8888/v1',
    local: true,
    needsKey: true,
    keyHint: 'sk-unsloth-…',
    note: { ko: 'Studio → Settings → API에서 키를 확인하세요. 포트는 8888 또는 8000.', en: 'Find the key under Studio → Settings → API. The port is 8888 or 8000.' },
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
  {
    key: 'opengateway',
    label: 'OpenGateway',
    kind: 'openai',
    baseUrl: 'https://apis.opengateway.ai/v1',
    local: false,
    needsKey: true,
    keyUrl: 'https://opengateway.ai/api-keys',
    note: {
      ko: '모델 이름은 만든 회사를 앞에 붙여 씁니다 (예: openai/gpt-5-mini).',
      en: 'Model IDs carry the maker as a prefix (e.g. openai/gpt-5-mini).',
    },
  },
  {
    key: 'xai',
    label: 'xAI (Grok)',
    kind: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    local: false,
    needsKey: true,
    keyHint: 'xai-…',
    keyUrl: 'https://console.x.ai',
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    local: false,
    needsKey: true,
    keyHint: 'sk-…',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    key: 'qwen',
    label: 'Qwen (Alibaba Cloud)',
    kind: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    local: false,
    needsKey: true,
    keyHint: 'sk-…',
    keyUrl: 'https://www.alibabacloud.com/help/en/model-studio/get-api-key',
    note: {
      ko: 'Model Studio(DashScope) 키를 쓰세요. 중국 리전은 주소를 dashscope.aliyuncs.com으로 바꾸세요.',
      en: 'Use a Model Studio (DashScope) key. For the China region change the host to dashscope.aliyuncs.com.',
    },
  },
  {
    key: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    local: false,
    needsKey: true,
    keyHint: 'gsk_…',
    keyUrl: 'https://console.groq.com/keys',
  },
  {
    key: 'mistral',
    label: 'Mistral',
    kind: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    local: false,
    needsKey: true,
    keyUrl: 'https://console.mistral.ai/api-keys',
  },
  { key: 'custom', label: 'OpenAI-compatible (custom)', kind: 'openai', baseUrl: 'http://localhost:8000/v1', local: true, needsKey: false },
];

export interface DetectedServer {
  preset: Preset;
  baseUrl: string;
  /** Loaded ones first. */
  models: string[];
  /** The ones in memory now (null: the server does not say). */
  loaded?: string[] | null;
  /** The saved key that opened it. */
  apiKey?: string;
}

/** The API key a saved connection already uses for this server (Unsloth Studio wants one even on localhost). */
export function knownKey(saved: ProviderConfig[], baseUrl: string): string | undefined {
  const base = trimSlash(baseUrl).toLowerCase();
  return saved.find((p) => p.apiKey && trimSlash(p.baseUrl).toLowerCase() === base)?.apiKey;
}

/** Probes the default ports of local LLM servers, with the keys of the saved connections. */
export async function detectLocalServers(saved: ProviderConfig[] = []): Promise<DetectedServer[]> {
  const candidates = PRESETS.filter((p) => p.local && p.key !== 'custom');
  const results = await Promise.all(
    candidates.map(async (preset): Promise<DetectedServer | null> => {
      try {
        const apiKey = knownKey(saved, preset.baseUrl);
        const client = createClient({ id: 'probe', name: preset.label, kind: preset.kind, baseUrl: preset.baseUrl, model: '', apiKey });
        const status = await Promise.race([
          client.modelStatus ? client.modelStatus() : client.listModels().then((models) => ({ models, loaded: null })),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500)),
        ]);
        return { preset, baseUrl: trimSlash(preset.baseUrl), models: status.models, loaded: status.loaded, apiKey };
      } catch (e) {
        // A 401 means a server is there but wants a key: Unsloth Studio (port 8888, or 8000 which the vLLM preset probes).
        if ((e as { status?: number }).status === 401) {
          const keyed = preset.needsKey ? preset : PRESETS.find((p) => p.key === 'unsloth')!;
          return { preset: keyed, baseUrl: trimSlash(preset.baseUrl), models: [] };
        }
        return null;
      }
    }),
  );
  return results.filter((r): r is DetectedServer => r !== null);
}
