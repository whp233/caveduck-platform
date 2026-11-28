// 导演服务：在每轮回复前执行「分场节拍规划」，失败自动退回启发式，绝不阻塞对话。
import { buildDirectorMessages, parseDirectorPlan, heuristicDirectorPlan } from '../core/director.js';
import { resolveAuxSettings } from './settings.js';

export class DirectorService {
  constructor(chatService) {
    this.chats = chatService;
  }

  async plan({
    characterName = '',
    scenario = '',
    summary = '',
    history = [],
    input = '',
    settings = {},
    manualNote = '',
    groupMembers = [],
    signal,
  } = {}) {
    if (!settings?.directorEnabled && !manualNote) return null;
    const pacing = settings.directorPacing ?? 'balanced';
    const aux = resolveAuxSettings(settings);
    const model = String(settings.directorModel ?? '').trim() || aux.model || settings.model;

    try {
      const provider = this.chats.providerFor({ ...aux, model });
      const res = await provider.complete({
        baseUrl: aux.baseUrl,
        apiKey: aux.apiKey,
        model,
        headers: aux.headers,
        messages: buildDirectorMessages({
          characterName, scenario, summary, history, input, pacing, manualNote, groupMembers,
        }),
        temperature: 0.3,
        maxTokens: 420,
        signal,
      });
      return parseDirectorPlan(res?.text, { pacing, manualNote, input });
    } catch {
      return heuristicDirectorPlan({ pacing, manualNote, input });
    }
  }
}
