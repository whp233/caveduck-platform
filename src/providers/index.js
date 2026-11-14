// provider 注册表。M2 只有 OpenAI 兼容一家；Anthropic / Gemini 原生接口留到 M6。
//
// 加新 provider 的规则：只实现 { stream(opts), complete(opts) }，事件契约与 openai.js 一致，
// 业务层（chat service）不认识具体厂商。
import * as openai from './openai.js';
import * as fake from './fake.js';
import { ProviderError } from './openai.js';

export { ProviderError };

export const PROVIDERS = {
  openai: {
    id: 'openai',
    label: 'OpenAI 兼容（DeepSeek / OpenRouter / 本地）',
    needsKey: true,
    stream: openai.streamChat,
    complete: openai.complete,
  },
  fake: {
    id: 'fake',
    label: '本地假模型（无需 key，验证界面用）',
    needsKey: false,
    stream: fake.streamChat,
    complete: fake.complete,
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

export function listProviders() {
  return Object.values(PROVIDERS).map(({ id, label, needsKey }) => ({ id, label, needsKey }));
}
