// 假 provider：不需要 key，确定性验证流式、多模态、工具调用、导演层、群聊选人、翻译、写卡向导与状态块。
export function findStateProtocol(messages = []) {
  for (const m of [...messages].reverse()) {
    if (m.role !== 'system') continue;
    const hit = /当前状态（上一轮的取值）：(\{[\s\S]*?\})/.exec(String(m.content));
    if (hit) {
      try { return { raw: String(m.content), state: JSON.parse(hit[1]) }; } catch { /* 继续找 */ }
    }
    if (String(m.content).includes('```state')) return { raw: String(m.content), state: null };
  }
  return null;
}

function nextState(prev) {
  const out = { ...(prev ?? {}) };
  if (out.TIME) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(out.TIME));
    if (m) {
      const total = (Number(m[1]) * 60 + Number(m[2]) + 5) % (24 * 60);
      out.TIME = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
    }
  } else {
    out.TIME = '20:05';
  }
  const cur = Number(out.AFF_A ?? 0);
  out.AFF_A = Math.min(100, (Number.isFinite(cur) ? cur : 0) + 2);
  out.MEMO = out.MEMO || '她好像知道我在找什么';
  return out;
}

export async function* streamChat({ messages = [], tools = [], signal, model = 'fake-echo' } = {}) {
  const lastMsg = [...messages].reverse().find((m) => m.role === 'user');
  const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
  const last = lastMsg?.content ?? '';
  const quoted = String(last).replace(/\s+/g, ' ').slice(0, 60);
  const protocol = findStateProtocol(messages);
  const attCount = Array.isArray(lastMsg?.attachments) ? lastMsg.attachments.length : 0;

  // 若开启了工具且本轮包含 `[tool:name]` 测试标记，且尚未执行过工具，先发一轮 tool_calls
  const toolMatch = /\[tool:([a-zA-Z0-9_.-]+)(?:\s+([^\]]+))?\]/.exec(String(last));
  if (tools?.length && toolMatch && !lastTool) {
    const toolName = toolMatch[1];
    let args = {};
    if (toolMatch[2]) {
      try { args = JSON.parse(toolMatch[2]); } catch { args = { expr: toolMatch[2].trim(), query: toolMatch[2].trim() }; }
    }
    yield {
      type: 'tool_calls',
      calls: [{
        id: 'fake_call_1',
        type: 'function',
        function: { name: toolName, arguments: JSON.stringify(args) },
      }],
    };
    yield { type: 'done', finishReason: 'tool_calls', truncated: false };
    return;
  }

  const toolNote = lastTool ? `\n（工具结果已结合：${String(lastTool.content).slice(0, 80)}）` : '';
  const imgNote = attCount ? ` [看见你发来的 ${attCount} 张图片]` : '';

  // 仅当系统提示明确开启「多图情境回复」时，按可用图库标签输出 1–2 个 [img:tag] 便于离线/E2E 验证
  const sysPrompt = messages.filter((m) => m.role === 'system').map((m) => String(m.content ?? '')).join('\n');
  const multiSceneLine = /【多图情境回复已开启】当前角色共有 \d+ 张可展示的情境图\/CG：([^\n]+)。/.exec(sysPrompt)?.[1] ?? '';
  const sceneTags = multiSceneLine
    ? multiSceneLine.split(/\s*\/\s*/).map((s) => s.replace(/（[^）]*）.*$/, '').trim()).filter(Boolean).slice(0, 2)
    : [];

  const reply = [
    `（本地假模型）我听见你说：「${quoted}」${imgNote}${toolNote}`,
    ...(sceneTags[0] ? [`[img:${sceneTags[0]}]`] : []),
    '',
    '这一段是流式吐出来的：前端每收到一个增量就追加一个字，落库的是完整正文。',
    ...(sceneTags[1] ? [`[img:${sceneTags[1]}]`] : []),
    protocol
      ? '最后会给一个 ```state 块，用来验证状态栏解析与合并。'
      : '去「模型」里填上 Base URL 和 API key，就会换成真模型；不填也能把界面、历史、中断这些跑通。',
  ].join('\n');

  for (const ch of [...reply]) {
    if (signal?.aborted) throw Object.assign(new Error('请求被中止'), { name: 'AbortError' });
    yield { type: 'delta', text: ch };
    await new Promise((r) => setTimeout(r, 3));
  }
  if (protocol) {
    const block = `\n\n\`\`\`state\n${JSON.stringify(nextState(protocol.state))}\n\`\`\``;
    for (const ch of [...block]) {
      if (signal?.aborted) throw Object.assign(new Error('请求被中止'), { name: 'AbortError' });
      yield { type: 'delta', text: ch };
      await new Promise((r) => setTimeout(r, 2));
    }
  }
  yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 0, model } };
  yield { type: 'done', finishReason: 'stop', truncated: false };
}

export async function complete({ messages = [] } = {}) {
  const prompt = messages.map((m) => String(m.content ?? '')).join('\n');
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';

  if (prompt.includes('【任务：叙事导演分场规划】')) {
    const pacing = /pacing["']?\s*[:：]\s*["']?(hold|balanced|push)/i.exec(prompt)?.[1]?.toLowerCase() ?? 'balanced';
    return {
      text: JSON.stringify({
        pacing,
        beat: `（假导演 ${pacing}）贴着人物眼下的细小试探推进半步，在对话交锋处留白。`,
        conflict: '双方都在试探彼此未说出口的真实意图',
        avoid: '不替用户代演决策，不提前揭晓全部底牌',
        tone: '冷静带有轻微紧张感',
        nextHook: '眼神停在对方手边的物件上，等用户接话',
      }),
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  if (prompt.includes('候选角色：') && prompt.includes('speakerIds')) {
    const firstId = /- ([^\s:]+):/m.exec(prompt)?.[1] ?? '';
    return {
      text: JSON.stringify({ speakerIds: firstId ? [firstId] : [], reason: 'fake-smart-pick' }),
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  if (prompt.includes('【任务：消息翻译】')) {
    const target = /目标语言：([^\n]+)/.exec(prompt)?.[1]?.trim() || 'zh-CN';
    const body = String(last).replace(/^原文：\n?/, '').trim();
    return {
      text: `[${target}] ${body}`,
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  if (prompt.includes('【任务：图片描述】')) {
    return {
      text: '画面里出现了一张供角色参考的图片细节，光线与氛围清晰可见。',
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  if (prompt.includes('前情提要') || prompt.includes('本次要压缩的记录')) {
    const old = /已有的前情提要（[^）]*）：\n([\s\S]*?)\n\n本次要压缩的记录/.exec(prompt)?.[1]?.trim();
    const merge = old ? `此前的经过是：${old.slice(0, 80)}。` : '';
    return {
      text: `（本地假模型摘要）${merge}这一段里，两个人把话挑明了：钥匙的来历、校规第三条的含义、`
        + `以及谁在夜里走过钟楼下的走廊。关系从试探变成有限度的合作，但舍监仍在暗处。`
        + `时间是当晚十点前后，未解开的悬念是那扇一直锁着的门。`,
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  if (prompt.includes('【任务：角色卡归纳】') || prompt.includes('【任务：向导写卡】')) {
    const targetName = /(?:目标角色|指定角色名)：([^\n]+)/.exec(prompt)?.[1]?.trim() || '试作角色';
    const concept = /构思描述：([^\n]+)/.exec(prompt)?.[1]?.trim() || '旧街尽头带着秘密的人物';
    return {
      text: JSON.stringify({
        name: targetName,
        tags: ['本地归纳', '试作'],
        fields: {
          description: `${targetName}（由本地假模型归纳）：${concept}`,
          personality: '沉静克制，表面疏离实则留心周围动静。',
          scenario: '夜晚灯光微暗的室内，两人之间还有未说破的话题。',
          first_mes: `门铃响了一声，${targetName}抬起眼看着你：「来得比我想象中早。」`,
          mes_example: `<START>\n{{user}}：你一直在等我？\n{{char}}：「算不上等，只是还没关门。」`,
        },
        sections: {
          basic: { identity: targetName, age: '25' },
          appearance: { text: '神态沉静，视线停留时带着一点审视。' },
          personality: { core: '外冷内细', detail: '不轻易表态，但记住每一句承诺。' },
          speech: { style: '句子简短，留半拍余地', example: '「先坐下说。」' },
          habits: { text: '思考时指尖轻点桌面。' },
          secrets: { text: '手边抽屉里锁着一件与旧案有关的物件。', trigger: '建立初步信任后提及' },
        },
        lorebook: [
          { name: '关键线索', keys: ['钥匙', '抽屉'], constant: false, content: `${targetName} 一直保管着一枚编号磨损的黄铜钥匙。` },
        ],
      }),
      usage: null,
      finishReason: 'stop',
      raw: null,
    };
  }

  return { text: `（假补抽）${String(last).slice(0, 40)}`, usage: null, finishReason: 'stop', raw: null };
}
