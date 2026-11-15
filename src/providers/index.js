// provider 注册表。同一套事件契约（delta / reasoning / usage / done）背后可以是任意厂商。
//
// 加新 provider 的规则：实现 { stream(opts), complete(opts), listModels(opts) }，
// 别让业务层认识具体厂商。
import * as openai from './openai.js';
import * as anthropic from './anthropic.js';
import * as gemini from './gemini.js';
import * as fake from './fake.js';
import { ProviderError } from './openai.js';
import { MODEL_LISTERS } from './models.js';

export { ProviderError };
export { GATEWAYS, findGateway } from './gateways.js';

export const PROVIDERS = {
  openai: {
    id: 'openai',
    label: 'OpenAI 兼容（DeepSeek / OpenRouter / OpenCode / 本地）',
    needsKey: true,
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    stream: openai.streamChat,
    complete: openai.complete,
    listModels: MODEL_LISTERS.openai,
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic（Claude 原生）',
    needsKey: true,
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    stream: anthropic.streamChat,
    complete: anthropic.complete,
    listModels: MODEL_LISTERS.anthropic,
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini（原生）',
    needsKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    stream: gemini.streamChat,
    complete: gemini.complete,
    listModels: MODEL_LISTERS.gemini,
  },
  fake: {
    id: 'fake',
    label: '内置假模型（无需 key，验证界面用）',
    needsKey: false,
    defaultBaseUrl: '',
    defaultModel: 'fake-echo',
    stream: fake.streamChat,
    complete: fake.complete,
    listModels: MODEL_LISTERS.fake,
  },
};

export function getProvider(id = 'openai') {
  const p = PROVIDERS[id];
  if (!p) throw new ProviderError(`未知 provider：${id}（支持：${Object.keys(PROVIDERS).join(' / ')}）`);
  return p;
}

export async function* stream(id, opts) {
  yield* getProvider(id).stream(opts);
}

export function complete(id, opts) {
  return getProvider(id).complete(opts);
}

/** 问网关「你现在有哪些模型」。 */
export function listModels(id, opts = {}) {
  const p = getProvider(id);
  if (!p.listModels) throw new ProviderError(`${id} 不支持拉取模型列表`);
  return p.listModels(opts);
}

export function listProviders() {
  return Object.values(PROVIDERS).map(({
    id, label, needsKey, defaultBaseUrl, defaultModel,
  }) => ({
    id, label, needsKey, defaultBaseUrl, defaultModel, canListModels: !!MODEL_LISTERS[id],
  }));
}
