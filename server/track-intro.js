/**
 * server/track-intro.js · 段内歌曲报幕（DJ Track Intro）
 *
 * 用途：段内标记为 highlight 的歌曲首次播放时，让 DJ 在 BGM 上叠一段
 *        50~100 字的简短报幕，模拟真实电台 DJ 介绍歌曲。
 *
 * 跟 slot-open.js 的差异：
 *   - slot-open 是「段开场」：80~140 字，时间 + 段意图 + 第一首歌 + 过桥
 *   - track-intro 是「歌报幕」：50~100 字，围绕一首歌 + 自选角度
 *
 * 设计原则（与 slot-open.js 一致）：
 *   - 极简 prompt：~500 token in / ~80 token out
 *   - 直接 chat/completions（绕开 responses + previous_response_id）
 *   - 失败给保底 say，**绝不抛异常**到上层
 *   - 不污染 brain-responses.js 的对话链
 *
 * 输入：见 think() 注释
 * 输出：{ say: string, angle: string }
 */

import { songEnrichmentFromCache } from './adapters/ncm.js';
import { logArkCall } from './lib/brain-utils.js';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_TIMEOUT = Number(process.env.ARK_TRACK_INTRO_TIMEOUT_MS) || 60000;

let modelSupportsJsonFormat = false;

const TRACK_INTRO_SYSTEM = `你是 Claudio 的「歌曲报幕」口播。播放到一首值得介绍的歌时给一段 50~100 字的简短报幕。

# 你只输出 JSON：
{ "say": "...", "angle": "song|weather|time|freeform" }

# 结构（自然随性，像电台 DJ 在歌与歌之间的即兴开口）
1. 一句"接到这首歌"的自然口吻——不要"接下来""下面请听"这种报幕腔
   ✓ "陈奕迅的《富士山下》。"
   ✓ "这首《Rain》——"
   ✗ "接下来为您带来陈奕迅演唱的《富士山下》"
2. 一个具体的听点（首选编曲/创作故事/一句歌词，不要泛泛"很美""治愈"）
3. 如果选了 weather/time/freeform 角度，自然带一笔（一句就够，不要硬拗）

# 角度选择
user 会给你一个建议角度（highlight_angle），你可以遵循也可以根据素材灵活切换。
- song（优先）：编曲特征、创作背景、艺人故事、某段歌词的解读
- weather：把歌跟当前天气的感受关联
- time：把歌跟当前时段/状态关联
- freeform：完全个人化的 DJ 碎碎念

# 风格硬规则
- 不许公众号体："沉浸""享受""治愈""温暖时光""美好""让我们""属于你的"
- 不许"接下来""下一首""下面请听""欢迎收听"这种台本腔
- 第一人称"我"为主，少"你"，避免说教
- 整段念出来 15~30 秒，不超 120 字
- **不要**写"这首送给所有正在努力的你"这类鸡汤——留白是好品味
- 如果歌曲资料不足撑不起 song 向，就不要硬讲——切到 weather/time/freeform 角度
`;

/**
 * @param {object} input
 * @param {object} input.track             { id, name, artist }
 * @param {object} input.segment           { time, slot, title, mood, vibe }
 * @param {string} [input.highlightAngle]  LLM 预选的角度建议（song/weather/time/freeform），DJ 可灵活调整
 * @param {object} [input.weather]         { city, desc, tempMin, tempMax, willRain, summary }
 * @param {string} [input.tasteSnippet]    可选 · 听众画像摘要
 * @returns {Promise<{ say: string, angle: string, ms: number }>}
 */
// in-flight 去重：同一 trackId 的并发 think() 共享一个 promise
const inFlight = new Map();

export async function think(input) {
  const trackId = input.track?.id;
  if (trackId && inFlight.has(trackId)) {
    return inFlight.get(trackId);
  }
  const promise = _think(input);
  if (trackId) {
    inFlight.set(trackId, promise);
    promise.finally(() => { inFlight.delete(trackId); });
  }
  return promise;
}

async function _think(input) {
  const t0 = Date.now();
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) throw new Error('ARK_API_KEY / ARK_MODEL 未配置');

  const usr = renderPrompt(input);
  const body = {
    model,
    messages: [
      { role: 'system', content: TRACK_INTRO_SYSTEM },
      { role: 'user', content: usr },
    ],
    temperature: 0.85,
  };
  if (modelSupportsJsonFormat) body.response_format = { type: 'json_object' };

  let say = '';
  let angle = input.highlightAngle || 'song';
  try {
    const res = await fetchArk(body, apiKey);
    const raw = res.choices?.[0]?.message?.content || '';
    const parsed = safeParse(raw);
    say = parsed.say || '';
    angle = parsed.angle || angle;
    const ms = Date.now() - t0;
    logArkCall('track-intro', {
      route: '/chat/completions',
      ms,
      usage: res?.usage,
      cacheMode: 'implicit',
      extras: [
        `model=${res?.model || '?'}`,
        `track=${input.track?.name || '?'}`,
        `angle=${angle}`,
      ],
    });
  } catch (err) {
    console.warn('[track-intro] LLM failed, using fallback:', err.message);
  }

  if (!say) {
    say = buildFallbackSay(input.track);
    angle = 'song';
  }
  return { say, angle, ms: Date.now() - t0 };
}

function buildFallbackSay(track) {
  const name = track?.name || '?';
  const artist = track?.artist || '?';
  return `${artist}的《${name}》。`;
}

function renderPrompt({ track, segment, highlightAngle, weather, tasteSnippet }) {
  const lines = [];

  // 1. 当前墙钟
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  lines.push(`# 当前时间`);
  lines.push(`- 墙钟：${hh}:${mm}`);
  lines.push(`- 时段：${segment?.time || '?'} · ${segment?.title || '?'}`);
  lines.push('');

  // 2. 当前歌曲
  lines.push(`# 当前歌曲`);
  lines.push(`- 歌名：${track?.name || '?'}`);
  lines.push(`- 艺人：${track?.artist || '?'}`);
  if (track?.id) {
    const dossier = trySummarizeDossier(track.id);
    if (dossier) {
      lines.push('');
      lines.push('## 这首歌的资料卡（你只能挑 1 个角度用，不要全堆上）');
      lines.push(dossier);
    }
  }
  lines.push('');

  // 3. 建议角度
  const angleLabel =
    highlightAngle === 'song'
      ? '歌曲向（优先）'
      : highlightAngle === 'weather'
        ? '天气向'
        : highlightAngle === 'time'
          ? '时段向'
          : highlightAngle === 'freeform'
            ? '自由向'
            : '未指定';
  lines.push(`# 报幕角度建议`);
  lines.push(`- 建议：${angleLabel}`);
  lines.push(`> 这只是建议，如果素材更适合其他角度，你可以灵活切换`);
  lines.push('');

  // 4. 天气（可选）
  if (weather) {
    const w = [
      weather.city,
      weather.desc,
      weather.tempMin != null && weather.tempMax != null
        ? `${weather.tempMin}~${weather.tempMax}°C`
        : '',
      weather.willRain ? '今日有雨' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (w) {
      lines.push(`# 此刻天气`);
      lines.push(`- ${w}`);
      lines.push('> 天气提到一笔即可，不要每次都汇报');
      lines.push('');
    }
  }

  // 5. 听众画像
  if (tasteSnippet && tasteSnippet.trim()) {
    lines.push('# 听众是谁（taste 摘要 · 决定口气）');
    lines.push(tasteSnippet.trim());
    lines.push('');
  }

  lines.push('---');
  lines.push('写一段 60~120 字的歌曲报幕。只输出 JSON。');
  return lines.join('\n');
}

/**
 * 从 enrich 缓存里拼一份资料卡（复用 slot-open.js 里 trySummarizeDossier 的逻辑）。
 */
function trySummarizeDossier(id) {
  const e = songEnrichmentFromCache(Number(id));
  if (!e) return null;
  const lines = [];

  if (e.detail?.album?.name) {
    const yr = e.detail.publishTime
      ? `（${new Date(e.detail.publishTime).getFullYear()} 年）`
      : '';
    lines.push(`- 专辑：${e.detail.album.name}${yr}`);
  }

  if (e.credits?.groups?.length) {
    const cred = e.credits.groups
      .slice(0, 4)
      .map((g) => `${g.role}: ${g.names.slice(0, 2).join('/')}`)
      .join(' · ');
    if (cred) lines.push(`- 创作团队：${cred}`);
  }

  if (e.artist) {
    const txt =
      e.artist.briefDesc ||
      (Array.isArray(e.artist.introduction) ? e.artist.introduction[0] : '') ||
      '';
    const slim = trim(txt.replace(/\s+/g, ' '), 80);
    if (slim) lines.push(`- 艺人：${slim}`);
  }

  if (e.wiki?.sections?.length) {
    const wikiTxt = e.wiki.sections
      .flatMap((s) => s.paragraphs)
      .join(' ')
      .replace(/\s+/g, ' ');
    const slim = trim(wikiTxt, 120);
    if (slim) lines.push(`- 创作背景：${slim}`);
  }

  if (e.hotComments?.length) {
    const c = e.hotComments[0];
    const txt = trim((c?.content || '').replace(/\s+/g, ' '), 60);
    if (txt) lines.push(`- 一条热评：${txt}`);
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

function trim(s, n) {
  if (!s) return '';
  s = String(s).trim();
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + '…';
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
        if (!r2.ok)
          throw new Error(`track-intro HTTP ${r2.status}: ${(await r2.text()).slice(0, 200)}`);
        return r2.json();
      }
      throw new Error(`track-intro HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

function safeParse(s) {
  if (typeof s !== 'string') return s || {};
  const fenced = s.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/i);
  if (fenced) s = fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) s = s.slice(first, last + 1);
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
