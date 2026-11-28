// TTS 服务：文本清洗（仅读引号 / 跳代码块 / 跳标签）+ 独立 OpenAI/自定义 TTS 接口 + 本地测试音频流。
import { buildHeaders, hasAuthHeader } from '../providers/auth.js';
import { isPlaceholderKey } from '../core/text.js';
import { resolveScopedSettings } from './settings.js';

/** 朗读文本清洗（对齐 Tavo Voice Settings）。 */
export function prepareTtsText(text = '', { readMode = 'all', skipCode = true, skipTags = true } = {}) {
  let out = String(text ?? '');
  if (!out.trim()) return '';
  if (skipCode) out = out.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  if (skipTags) {
    out = out
      .replace(/<(?:thinking|think|mood|emotion|status|state)[^>]*>[\s\S]*?<\/(?:thinking|think|mood|emotion|status|state)>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[(?:mood|emotion)\s*:[^\]]+\]/gi, ' ');
  }
  if (readMode === 'quotes') {
    const matches = [...out.matchAll(/[「『“"]([^」』”"]+)[」』”"]/g)].map((m) => m[1].trim()).filter(Boolean);
    if (matches.length) out = matches.join('。');
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** 生成最小合法 PCM WAVE 头 + 短脉冲音频（供 --fake / 离线校验服务端 TTS 端点）。 */
export function buildTestWavBuffer({ durationMs = 240, sampleRate = 8000 } = {}) {
  const numSamples = Math.max(64, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 523.25 * i) / sampleRate) * 2800);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

export class TtsService {
  constructor({ fetchImpl = globalThis.fetch } = {}) {
    this.fetch = fetchImpl;
  }

  async speak({ text = '', character = null, voice, speed, settings = {} } = {}) {
    const cleaned = prepareTtsText(text, {
      readMode: settings.ttsReadMode ?? 'all',
      skipCode: settings.ttsSkipCode !== false,
      skipTags: settings.ttsSkipTags !== false,
    });
    if (!cleaned) throw Object.assign(new Error('清洗后没有可朗读的正文'), { status: 400 });

    const charVoice = character?.card?.data?.extensions?.caveduck?.voice ?? {};
    const resolvedProvider = String(charVoice.provider || settings.ttsProvider || 'browser').toLowerCase();
    const resolvedVoice = String(voice || charVoice.voice || settings.ttsVoice || 'alloy').trim();
    const resolvedSpeed = Number(speed ?? charVoice.speed ?? settings.ttsSpeed ?? 1.0) || 1.0;

    if (resolvedProvider === 'browser') {
      return {
        mode: 'browser',
        text: cleaned,
        voice: resolvedVoice,
        speed: resolvedSpeed,
        pitch: Number(charVoice.pitch ?? 1.0) || 1.0,
        lang: charVoice.lang || (/[\u4e00-\u9fff]/.test(cleaned) ? 'zh-CN' : 'en-US'),
      };
    }

    const scoped = resolveScopedSettings(settings, 'tts');
    const usableKey = isPlaceholderKey(scoped.apiKey) ? '' : scoped.apiKey;
    if (resolvedProvider === 'fake' || (!usableKey && !hasAuthHeader(scoped.headers) && resolvedProvider !== 'custom')) {
      const wav = buildTestWavBuffer();
      return {
        mode: 'audio',
        mime: 'audio/wav',
        data: wav,
        voice: resolvedVoice,
        speed: resolvedSpeed,
        text: cleaned,
        fake: true,
      };
    }

    if (resolvedProvider === 'custom') {
      const customUrl = String(settings.ttsBaseUrl ?? '').trim();
      if (!customUrl) throw Object.assign(new Error('自定义 TTS 需要填 ttsBaseUrl'), { status: 400 });
      const res = await this.fetch(customUrl, {
        method: 'POST',
        headers: buildHeaders({
          provider: 'openai',
          apiKey: usableKey,
          custom: scoped.headers,
          base: { 'content-type': 'application/json' },
        }),
        body: JSON.stringify({
          input: cleaned,
          text: cleaned,
          voice: resolvedVoice,
          speed: resolvedSpeed,
          model: settings.ttsModel || 'tts-1',
        }),
      });
      if (!res.ok) throw Object.assign(new Error(`TTS 接口失败（HTTP ${res.status}）`), { status: 502 });
      const buf = Buffer.from(await res.arrayBuffer());
      const mime = String(res.headers?.get?.('content-type') || 'audio/mpeg').split(';')[0];
      return { mode: 'audio', mime, data: buf, voice: resolvedVoice, speed: resolvedSpeed, text: cleaned };
    }

    const base = String(scoped.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const res = await this.fetch(`${base}/audio/speech`, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'openai',
        apiKey: usableKey,
        custom: scoped.headers,
        base: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({
        model: String(settings.ttsModel || 'tts-1').trim(),
        input: cleaned,
        voice: resolvedVoice,
        speed: resolvedSpeed,
      }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw Object.assign(new Error(`OpenAI TTS 失败（HTTP ${res.status}）：${msg.slice(0, 200)}`), { status: 502 });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const mime = String(res.headers?.get?.('content-type') || 'audio/mpeg').split(';')[0];
    return { mode: 'audio', mime, data: buf, voice: resolvedVoice, speed: resolvedSpeed, text: cleaned };
  }
}
