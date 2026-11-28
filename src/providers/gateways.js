// 常见网关的「一键配置」预设。
//
// 存在的理由：这些网关的差别不在代码里，而在 baseUrl 和一个奇怪的必填头上。
// 比如 OpenCode Go（Zen 订阅）走 OpenAI 兼容协议，但只要缺 `x-opencode-session`
// 就直接 400 MissingSessionID —— 用户看不出哪里错了。预设把这些写死。
//
// 字段与设置页对得上，前端点一下就把 provider / baseUrl / headers 填好。
export const GATEWAYS = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    headers: {},
    note: '直连，不需要额外请求头。',
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go（Zen 订阅）',
    provider: 'openai',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    model: 'glm-5.3',
    recommendedModels: ['glm-5.3', 'muse-spark-1.3-contributor', 'glm-5.3-flash', 'deepseek-v4.1-flash'],
    headers: { 'x-opencode-session': 'caveduck-local' },
    note: 'OpenAI 兼容（glm-5.3 / muse-spark-1.3-contributor 等）。必须带 x-opencode-session，值随便稳定的一串即可。',
  },
  {
    id: 'opencode-zen',
    label: 'OpenCode Zen',
    provider: 'openai',
    baseUrl: 'https://opencode.ai/zen/v1',
    model: 'deepseek-v4-pro',
    headers: {},
    note: 'Zen 的通用端点（非 Go 订阅）。',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    headers: { 'x-title': 'caveduck' },
    note: 'OpenRouter 认 X-Title / HTTP-Referer 做统计，不是必填。',
  },
  {
    id: 'anthropic',
    label: 'Anthropic 官方',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-5',
    headers: {},
    note: '原生 Messages API，不要用 OpenAI 兼容口。',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    headers: {},
    note: 'key 走查询参数或 x-goog-api-key。',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    headers: {},
    note: '本地跑，不需要 key（Ollama 的 OpenAI 兼容口）。',
  },
  {
    id: 'lmstudio',
    label: '本地 LM Studio',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    headers: {},
    note: 'LM Studio 打开「本地服务」后可用，不需要 key。',
  },
  {
    id: 'fake',
    label: '内置假模型（演示）',
    provider: 'fake',
    baseUrl: '',
    model: 'fake-echo',
    headers: {},
    note: '不联网，用来看界面和状态栏。',
  },
];

export function findGateway(id) {
  return GATEWAYS.find((g) => g.id === id) ?? null;
}
