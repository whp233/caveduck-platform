// 假 provider：不需要 key，用来验证流式、落库、前端渲染，以及给用户「先看看长什么样」。
//
// 打开方式：设置里把 provider 改成 fake，或启动时 CAVEDUCK_PROVIDER=fake。
// 它的输出是确定性的（把用户最后一句原样引回来），所以测试里也拿它当夹具。
// 如果提示词里出现了状态栏协议（post-history 里的 ```state），它也会照规矩吐一个状态块 ——
// 这样不用真模型也能验收「解析 → 合并 → 渲染」整条链路。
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

export async function* streamChat({ messages = [], signal, model = 'fake-echo' } = {}) {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const quoted = String(last).replace(/\s+/g, ' ').slice(0, 60);
  const protocol = findStateProtocol(messages);
  const reply = [
    `（本地假模型）我听见你说：「${quoted}」`,
    '',
    '这一段是流式吐出来的：前端每收到一个增量就追加一个字，落库的是完整正文。',
    protocol
      ? '最后会给一个 ```state 块，用来验证状态栏解析与合并。'
      : '去「模型」里填上 Base URL 和 API key，就会换成真模型；不填也能把界面、历史、中断这些跑通。',
  ].join('\n');

  for (const ch of [...reply]) {
    if (signal?.aborted) throw Object.assign(new Error('请求被中止'), { name: 'AbortError' });
    yield { type: 'delta', text: ch };
    await new Promise((r) => setTimeout(r, 4));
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
  yield { type: 'done', finishReason: 'stop' };
}

export async function complete({ messages = [] } = {}) {
  const prompt = messages.map((m) => String(m.content ?? '')).join('\n');
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';

  // 记忆压缩：给一段确定性的、像样的摘要，让「无 key 也能验收 M4」成立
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

  return { text: `（假补抽）${String(last).slice(0, 40)}`, usage: null, finishReason: 'stop', raw: null };
}
