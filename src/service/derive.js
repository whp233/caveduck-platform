// 提卡 / 写卡向导服务（需求 1 & 需求 3）：
//   1. derive()        从 Caveduck debug JSON / Eden / ST .jsonl / DZMM 文档 / 原始对话归纳角色卡
//   2. wizardGenerate() 套用预设或一句话构思 + AI 辅助生成完整 12 段/世界书/状态栏卡
import { parseChatSource, buildDeriveMessages, assembleDerivedCard } from '../core/derive.js';
import { applyPreset, buildWizardMessages, assembleWizardCard } from '../core/presets.js';
import { readSections, sectionStats } from '../core/sections.js';
import { getProvider } from '../providers/index.js';
import { loadSettings, runtimeSettings, canAuthenticate } from './settings.js';
import { blankCard, cardName } from '../core/card.js';

export class DeriveService {
  /**
   * @param {{library: import('./library.js').Library, dataDir?:string, settings?:object, provider?:object, demo?:boolean}} opts
   */
  constructor({ library, dataDir, settings = null, provider = null, demo = false } = {}) {
    if (!library) throw new Error('DeriveService 需要 library');
    this.library = library;
    this.dataDir = dataDir ?? library.dataDir;
    this._settings = settings;
    this._provider = provider;
    this.demo = demo;
  }

  _runtime() {
    const base = this._settings ?? loadSettings({ dataDir: this.dataDir, demo: this.demo });
    return runtimeSettings(base);
  }

  _providerFor(rt) {
    if (this._provider) return { provider: this._provider, settings: rt };
    return { provider: getProvider(rt.provider), settings: rt };
  }

  async _complete(messages, { maxTokens = 4096, temperature = 0.4 } = {}) {
    const rt = this._runtime();
    const { provider, settings } = this._providerFor(rt);
    if (settings.provider !== 'fake' && !canAuthenticate(settings)) {
      throw Object.assign(new Error('未配置 API key，跳过 LLM 归纳（可使用 --fake 或在「模型」中填写 key）'), { status: 400 });
    }
    const res = await provider.complete({
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      headers: settings.headers,
      messages,
      maxTokens,
      temperature,
    });
    return res?.text ?? '';
  }

  /**
   * 解析 +（按需）LLM 归纳，预览或直接建卡入库。
   * @param {{ input:any, format?:string, filename?:string, name?:string, useLlm?:'auto'|'always'|'never', style?:string, save?:boolean, presetId?:string, createWorld?:boolean }} opts
   */
  async derive(opts = {}) {
    const raw = opts.input ?? opts.text ?? opts.content;
    if (raw == null || (typeof raw === 'string' && !raw.trim())) {
      throw Object.assign(new Error('请提供要提卡的文本或 JSON/JSONL 内容'), { status: 400 });
    }

    const parsed = parseChatSource(raw, {
      format: opts.format ?? 'auto',
      filename: opts.filename ?? '',
      name: opts.name ?? '',
    });

    const useLlm = opts.useLlm ?? 'auto';
    const shouldCallLlm = useLlm === 'always' || (useLlm === 'auto' && parsed.needsLlm);

    let llmText = null;
    let calledLlm = false;
    const extraWarnings = [];

    if (shouldCallLlm) {
      try {
        llmText = await this._complete(buildDeriveMessages(parsed, {
          name: opts.name ?? '',
          style: opts.style ?? 'caveduck',
        }));
        calledLlm = true;
      } catch (err) {
        if (useLlm === 'always' && opts.strictLlm) throw err;
        extraWarnings.push(err.message);
      }
    }

    const out = assembleDerivedCard(parsed, llmText, {
      name: opts.name ?? '',
      usedLlm: calledLlm,
    });
    if (opts.presetId) {
      out.card = applyPreset(out.card, opts.presetId, { overwrite: false, name: out.card.data.name });
    }
    out.warnings = [...out.warnings, ...extraWarnings];

    const sections = readSections(out.card);
    const stats = sectionStats(out.card);

    let character = null;
    let world = null;
    let importedPersonas = [];
    if (opts.save) {
      if (opts.createWorld !== false && parsed.world?.description) {
        world = this.library.createWorld({
          name: parsed.world.name,
          description: parsed.world.description,
          lorebook: out.card.data.character_book ?? {},
        });
      }
      character = this.library.create({
        name: cardName(out.card, opts.name || '未命名角色'),
        card: out.card,
        ...(world ? { worldId: world.id } : {}),
        ...(opts.avatar ? { avatar: opts.avatar } : {}),
      });
      if (opts.importPersona && Array.isArray(out.recommendedPersonas) && out.recommendedPersonas.length) {
        for (const rp of out.recommendedPersonas.slice(0, 2)) {
          importedPersonas.push(this.library.createPersonal({
            name: rp.name || `${character.name} 玩家`,
            persona: rp.persona ?? {},
            isDefault: this.library.listPersonals().length === 0,
          }));
        }
      }
    }

    return {
      ...out,
      sections,
      stats,
      fields: {
        description: out.card.data.description,
        personality: out.card.data.personality,
        scenario: out.card.data.scenario,
        first_mes: out.card.data.first_mes,
        mes_example: out.card.data.mes_example,
      },
      world,
      character,
      importedPersonas,
    };
  }

  /**
   * 写卡向导：套用预设，并可选根据一句话构思让 AI 填充 12 段/世界书/开场白。
   */
  async wizard({
    characterId = null,
    concept = '',
    name = '',
    presetId = 'caveduck',
    useLlm = false,
    overwrite = false,
    save = false,
  } = {}) {
    const existing = characterId ? this.library.detail(characterId) : null;
    if (characterId && !existing) throw Object.assign(new Error('角色不存在'), { status: 404 });

    let card = existing?.card ?? blankCard(name || '未命名');
    let usedLlm = false;
    const warnings = [];

    if (useLlm) {
      try {
        const text = await this._complete(buildWizardMessages({ concept, name: name || existing?.name || '', presetId }));
        const assembled = assembleWizardCard({ text, name: name || existing?.name || '', presetId, baseCard: card });
        card = assembled.card;
        usedLlm = assembled.parsed;
        if (!assembled.parsed) warnings.push('AI 返回非标准 JSON，已应用预设骨架');
      } catch (err) {
        warnings.push(err.message);
        card = applyPreset(card, presetId, { overwrite, name });
      }
    } else {
      card = applyPreset(card, presetId, { overwrite, name });
    }

    if (existing) {
      const updated = this.library.update(existing.id, { card, name: card.data.name });
      return {
        card: updated.card,
        character: updated,
        editor: this.library.editor(existing.id),
        usedLlm,
        warnings,
      };
    }

    if (save) {
      const created = this.library.create({ name: cardName(card, name || '未命名'), card });
      return {
        card: created.card,
        character: created,
        editor: this.library.editor(created.id),
        usedLlm,
        warnings,
      };
    }

    return {
      card,
      sections: readSections(card),
      stats: sectionStats(card),
      usedLlm,
      warnings,
    };
  }
}
