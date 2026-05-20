/**
 * server/segue.js · 段过场播报（P3）
 *
 * 用途：节目单从 segment[i] → segment[i+1] 时，让 DJ 念一句过场。
 *
 * 设计原则：
 *   - **极简 prompt**：~60 token in / ~40 token out，避开 brain-responses.js 的整套 6 段拼装
 *   - 直接 chat/completions（绕开 responses + previous_response_id），因为段过场跟会话链
 *     无关（用户没说话，brain 不需要记住）
 *   - 不出歌：只出一句口播 say（前端拿到后立即 TTS）
 *
 * 输入：上一段 / 下一段元数据 + 可选的"上一段最后一首"做引子
 * 输出：{ say: string }
 */

import { logArkCall } from './lib/brain-utils.js';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_TIMEOUT = Number(process.env.ARK_TIMEOUT_MS) || 30000;

// 默认关闭，很多火山模型不支持 response_format 参数
let modelSupportsJsonFormat = false;

const SEGUE_SYSTEM = `你是 Claudio 的「段过场口播」。每次只为节目单的"段切换"写一句过场词。

# 你只输出 JSON：
{ "say": "≤30 字的一句过场，口语，对话感" }

# 风格
- 像电台主播过桥，不要总结、不要文绉绉
- 自然衔接前段氛围 → 引出下段感觉
- 可以提前段最后一首歌或下段第一首歌的氛围（不报歌名/歌手）
- 不许公众号体（不要"沉浸"、"享受"、"治愈"、"温暖时光"）
- 不要"接下来""下一段""欢迎进入"这种台本腔
`;

/**
 * @param {object} input
 * @param {object} input.from           上一段 { time, title, mood, vibe }
 * @param {object} input.to             下一段 { time, title, mood, vibe }
 * @param {object} [input.lastTrack]    上一段最后一首 { name, artist }（可选）
 * @param {object} [input.firstTrack]   下一段第一首 { name, artist }（可选）
 * @returns {Promise<{ say: string }>}
 */
export async function think(input) {
  const t0 = Date.now();
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) throw new Error('ARK_API_KEY / ARK_MODEL 未配置');

  const usr = renderPrompt(input);
  const body = {
    model,
    messages: [
      { role: 'system', content: SEGUE_SYSTEM },
      { role: 'user', content: usr },
    ],
    temperature: 0.9,
  };
  if (modelSupportsJsonFormat) body.response_format = { type: 'json_object' };

  const res = await fetchArk(body, apiKey);
  const raw = res.choices?.[0]?.message?.content || '';
  let say = '';
  try {
    say = JSON.parse(extractJson(raw))?.say || '';
  } catch {
    say = raw.trim().slice(0, 60);
  }
  if (!say) {
    say = `${input.to?.title || '下一段'}，节奏换一下。`;
  }
  logArkCall('segue', {
    route: '/chat/completions',
    ms: Date.now() - t0,
    usage: res?.usage,
    cacheMode: 'implicit',
    extras: [
      `model=${res?.model || '?'}`,
      `from=${input.from?.time || '?'}`,
      `to=${input.to?.time || '?'}`,
    ],
  });
  return { say };
}

function renderPrompt({ from, to, lastTrack, firstTrack }) {
  const lines = [];
  lines.push(`# 上一段（${from?.time || '?'}）`);
  lines.push(`- title: ${from?.title || '?'}`);
  lines.push(`- mood:  ${from?.mood || '?'}`);
  lines.push(`- vibe:  ${from?.vibe || '?'}`);
  if (lastTrack) lines.push(`- last:  ${lastTrack.artist} 《${lastTrack.name}》`);
  lines.push('');
  lines.push(`# 下一段（${to?.time || '?'}）`);
  lines.push(`- title: ${to?.title || '?'}`);
  lines.push(`- mood:  ${to?.mood || '?'}`);
  lines.push(`- vibe:  ${to?.vibe || '?'}`);
  if (firstTrack) lines.push(`- first: ${firstTrack.artist} 《${firstTrack.name}》`);
  lines.push('');
  lines.push('---');
  lines.push('写一句过场，只输出 JSON。');
  return lines.join('\n');
}

async function fetchArk(body, apiKey) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ARK_TIMEOUT);
  try {
    const res = await fetch(`${ARK_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      // 模型不支持 response_format → 退一步重试
      if (
        res.status === 400 &&
        modelSupportsJsonFormat &&
        /response_format/i.test(txt) &&
        body.response_format
      ) {
        modelSupportsJsonFormat = false;
        const { response_format: _ignored, ...rest } = body;
        const r2 = await fetch(`${ARK_BASE}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(rest),
        });
        if (!r2.ok) throw new Error(`segue HTTP ${r2.status}: ${(await r2.text()).slice(0, 200)}`);
        return r2.json();
      }
      throw new Error(`segue HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(s) {
  if (typeof s !== 'string') return s;
  const fenced = s.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/i);
  if (fenced) return fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}
