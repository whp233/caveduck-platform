// /imagine 生图服务：支持 OpenAI Images API（/images/generations）与本地离线 SVG/PNG 占位图。
import fs from 'node:fs';
import path from 'node:path';
import { newId } from '../store/db.js';
import { buildHeaders, hasAuthHeader } from '../providers/auth.js';
import { isPlaceholderKey } from '../core/text.js';
import { resolveScopedSettings } from './settings.js';

function escapeXml(s = '') {
  return String(s).replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[c]));
}

function buildFakeIllustrationSvg(prompt = '', size = '1024x1024') {
  const lines = String(prompt).replace(/\s+/g, ' ').trim();
  const chunks = [];
  for (let i = 0; i < lines.length && chunks.length < 4; i += 24) chunks.push(lines.slice(i, i + 24));
  const [w, h] = String(size).split('x').map((n) => Math.min(1024, Math.max(256, Number(n) || 512)));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 640 420">`,
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="#221e1a"/><stop offset="55%" stop-color="#3c3024"/><stop offset="100%" stop-color="#8b6b3e"/>',
    '</linearGradient></defs>',
    '<rect width="640" height="420" fill="url(#g)"/>',
    '<rect x="24" y="24" width="592" height="372" rx="14" fill="none" stroke="#d8b982" stroke-opacity="0.45"/>',
    '<text x="46" y="74" fill="#d8b982" font-family="sans-serif" font-size="16">/imagine · 本地生成预览</text>',
    ...chunks.map((c, idx) => `<text x="46" y="${130 + idx * 34}" fill="#f5efe6" font-family="sans-serif" font-size="22">${escapeXml(c)}</text>`),
    '</svg>',
  ].join('\n');
}

export class ImageService {
  constructor({ dataDir, fetchImpl = globalThis.fetch } = {}) {
    this.dataDir = dataDir;
    this.fetch = fetchImpl;
  }

  async generate({ prompt = '', size, settings = {} } = {}) {
    const cleanPrompt = String(prompt ?? '').trim();
    if (!cleanPrompt) throw Object.assign(new Error('/imagine 提示词不能为空'), { status: 400 });

    const scoped = resolveScopedSettings(settings, 'image');
    const mode = String(settings.imageProvider || (settings.provider === 'fake' ? 'fake' : 'openai')).toLowerCase();
    const chosenSize = String(size || settings.imageSize || '1024x1024');
    const id = `gen_${newId().slice(0, 12)}`;
    const dir = path.join(this.dataDir, 'assets', 'generated');
    fs.mkdirSync(dir, { recursive: true });

    const usableKey = isPlaceholderKey(scoped.apiKey) ? '' : scoped.apiKey;
    if (mode === 'fake' || (!usableKey && !hasAuthHeader(scoped.headers))) {
      const svg = buildFakeIllustrationSvg(cleanPrompt, chosenSize);
      const file = path.join(dir, `${id}.svg`);
      fs.writeFileSync(file, svg, 'utf8');
      return {
        id,
        prompt: cleanPrompt,
        size: chosenSize,
        model: 'fake-imagine',
        mime: 'image/svg+xml',
        relPath: `assets/generated/${id}.svg`,
        url: `/assets/generated/${id}.svg`,
        fake: true,
        createdAt: Date.now(),
      };
    }

    const base = String(scoped.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = String(settings.imageModel || 'gpt-image-1').trim();
    const res = await this.fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: buildHeaders({
        provider: 'openai',
        apiKey: usableKey,
        custom: scoped.headers,
        base: { 'content-type': 'application/json', accept: 'application/json' },
      }),
      body: JSON.stringify({
        model,
        prompt: cleanPrompt,
        size: chosenSize,
        n: 1,
        response_format: 'b64_json',
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw Object.assign(new Error(`生图失败（HTTP ${res.status}）：${text.slice(0, 300)}`), { status: 502 });
    }
    const json = await res.json();
    const item = json?.data?.[0];
    let buf;
    if (item?.b64_json) {
      buf = Buffer.from(item.b64_json, 'base64');
    } else if (item?.url) {
      const imgRes = await this.fetch(item.url);
      if (!imgRes.ok) throw Object.assign(new Error('拉取生图结果 URL 失败'), { status: 502 });
      buf = Buffer.from(await imgRes.arrayBuffer());
    } else {
      throw Object.assign(new Error('生图接口未返回图像数据'), { status: 502 });
    }

    const file = path.join(dir, `${id}.png`);
    fs.writeFileSync(file, buf);
    return {
      id,
      prompt: cleanPrompt,
      size: chosenSize,
      model,
      mime: 'image/png',
      relPath: `assets/generated/${id}.png`,
      url: `/assets/generated/${id}.png`,
      fake: false,
      createdAt: Date.now(),
    };
  }
}
