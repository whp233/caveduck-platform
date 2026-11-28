// 消息翻译服务：支持独立翻译 API / 模型配置 + 消息缓存落库。
import * as messages from '../store/messages.js';
import { resolveAuxSettings, resolveScopedSettings } from './settings.js';

export class TranslateService {
  constructor(chatService) {
    this.chats = chatService;
  }

  async translate({ text = '', targetLang = 'zh-CN', settings = {} } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw Object.assign(new Error('没有可翻译的文本'), { status: 400 });
    const lang = String(targetLang || settings.translateTargetLang || 'zh-CN').trim();

    const scoped = settings.translateModel || settings.translateBaseUrl || settings.translateProvider || settings.translateApiKey
      ? resolveScopedSettings(settings, 'translate')
      : resolveAuxSettings(settings);

    const sysPrompt = String(settings.translatePrompt ?? '').trim()
      || [
        '【任务：消息翻译】',
        `目标语言：${lang}`,
        '请将用户给出的对话/叙事内容自然地翻译成目标语言。保留角色口吻、旁白结构与引号风格，只输出译文，不要附加解释。',
      ].join('\n');

    const res = await this.chats.providerFor(scoped).complete({
      baseUrl: scoped.baseUrl,
      apiKey: scoped.apiKey,
      model: scoped.model,
      headers: scoped.headers,
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: `原文：\n${clean}` },
      ],
      temperature: 0.2,
      maxTokens: Math.min(4096, Math.max(512, clean.length * 3)),
    });

    const translated = String(res?.text ?? '').trim();
    if (!translated) throw Object.assign(new Error('翻译接口返回为空'), { status: 502 });
    return { text: translated, targetLang: lang, model: scoped.model, updatedAt: Date.now() };
  }

  async translateMessage({ chatId, messageId, targetLang, force = false } = {}) {
    const row = this.chats.db.prepare('SELECT * FROM message WHERE id = ? AND chat_id = ?').get(Number(messageId), chatId);
    if (!row) throw Object.assign(new Error('消息不存在'), { status: 404 });
    const msg = messages.getMessage(this.chats.db, Number(messageId));
    const chat = this.chats.detail(chatId);
    const settings = this.chats.runtime(chat);
    const lang = String(targetLang || settings.translateTargetLang || 'zh-CN').trim();

    const cached = msg.meta?.translation;
    if (!force && cached && cached.targetLang === lang && cached.text) {
      return { ...cached, cached: true, messageId: msg.id };
    }

    const result = await this.translate({ text: msg.body || msg.raw || '', targetLang: lang, settings });
    messages.updateMessage(this.chats.db, msg.id, {
      meta: { ...(msg.meta ?? {}), translation: result },
    });
    return { ...result, cached: false, messageId: msg.id };
  }
}
