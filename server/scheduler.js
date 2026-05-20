/**
 * server/scheduler.js · 今日节目单生成器（dawn-plan）
 *
 * 职责：把今天的所有"环境输入"喂给 brain，让它输出一份**时段骨架**——
 * 每段就是 { time, slot, title, mood, vibe, track_count }。
 *
 * 关键：骨架**不直接出歌单**。具体选歌等到了那个时段，由现有的 /api/chat trigger
 * （morning-open / pre-lunch / late-night ...）现场决定。这样 schedule 是一份
 * "氛围地图"，而不是固定播放列表——给的是节奏，不是 setlist。
 *
 * 缓存策略：同一天的 schedule 只生成一次，存 `data/schedule-YYYY-MM-DD.json`。
 * `buildSchedule({ force: true })` 强制重生（regen 命令用）。
 *
 * 这里不复用 brain-responses.js 的 think()，因为：
 *   - schema 不同（think 验证 say/play，这里要 schedule[]）
 *   - prompt 不同（不走 dj-persona），prompt cache 不能复用
 *   - 全程独立一次 ARK 调用就够，没必要套那一圈兜底
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { clearToday as clearTtsCacheToday } from './lib/tts-cache.js';

import { dailyRecommendations } from './adapters/ncm.js';
import { today as weatherToday } from './adapters/weather.js';
import {
  listToday as feishuListToday,
  configured as feishuConfigured,
} from './adapters/feishu.js';
import { loadStaticContext } from './context.js';
import {
  buildScheduleFull as fillSegmentsWithTracks,
  buildSingleSegment,
} from './scheduler-tracks.js';
import { logArkCall } from './lib/brain-utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_TIMEOUT = Number(process.env.ARK_TIMEOUT_MS) || 90000;

// 进程级标记：模型不支持 response_format 时关掉
// 默认关闭，因为很多火山/第三方模型不支持这个参数
let modelSupportsJsonFormat = false;

// 1B · 段时长 → track_count：ceil(段分钟 / SCHEDULER_TRACK_AVG_MIN)，再夹到 [MIN, MAX]（默认 6~8，完全由时长决定）
const TRACKS_AVG_MIN = Number(process.env.SCHEDULER_TRACK_AVG_MIN) || 7;
const TRACKS_PER_SLOT_MIN = Number(process.env.SCHEDULER_TRACKS_PER_SLOT_MIN) || 6;
const TRACKS_PER_SLOT_MAX = Number(process.env.SCHEDULER_TRACKS_PER_SLOT_MAX) || 8;
const LAST_SLOT_DEFAULT_MIN = Number(process.env.SCHEDULER_LAST_SLOT_MIN) || 90;

// =========================================================================
// 主入口
// =========================================================================

/**
 * @param {{ force?: boolean }} opts
 * @returns {Promise<{ schedule: Array, notes: string, meta: object }>}
 */
export async function buildSchedule({ force = false } = {}) {
  const day = todayCN();
  const path = resolve(ROOT, 'data', `schedule-${day}.json`);

  if (!force && existsSync(path)) {
    try {
      return JSON.parse(await readFile(path, 'utf-8'));
    } catch {
      // 文件坏了就重生
    }
  }

  const inputs = await collectInputs();
  // taste.md 走 context.js 的 mtime 缓存，每次只在文件改了才真读
  const { taste } = await loadStaticContext().catch(() => ({ taste: '' }));
  const sys = SYSTEM_PROMPT;
  const usr = renderUserPrompt({ ...inputs, taste });

  let result;
  try {
    result = await callArkOnce(sys, usr);
  } catch (err) {
    console.warn('[scheduler] brain 调用失败：', err.message);
    result = makeFallback(inputs);
  }

  const out = {
    schedule: result.schedule || [],
    notes: result.notes || '',
    meta: {
      generated_at: new Date().toISOString(),
      day,
      inputs: {
        wake_time: inputs.prefs.wake_time || '08:30',
        weather: inputs.weather
          ? `${inputs.weather.city} · ${inputs.weather.desc} ${inputs.weather.tempMin}~${inputs.weather.tempMax}°C`
          : null,
        calendar_count: inputs.calendar.length,
        daily_pool: inputs.dailyPool.length,
        feishu_used: feishuConfigured(),
      },
      fallback: result.fallback || false,
    },
  };

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(out, null, 2));
  return out;
}

/**
 * 读今天 cache 的 schedule，没有就返回 null（不主动生成）。给 router /api/schedule/today 用。
 */
export async function readToday() {
  const day = todayCN();
  const path = resolve(ROOT, 'data', `schedule-${day}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * P1 · 详细节目单生成器
 *
 * 流程：
 *   1. 先调 buildSchedule() 拿到骨架（缓存命中走缓存）
 *   2. 如果骨架已经填过 tracks（meta.generated_full=true）且不强制重生 → 直接返回
 *   3. 否则调 scheduler-tracks.fillSegmentsWithTracks() 为每段并发出歌
 *      （CLI 端按下标顺序漏出，视觉上"假装"成早→晚的队列）
 *   4. 合并 + 写盘 + 返回
 *
 * @param {object} opts
 * @param {boolean} [opts.force]               强制重生（含骨架）
 * @param {boolean} [opts.fillOnly]            只填详单，不重生骨架（默认 true，骨架按缓存走）
 * @param {(p: object) => void} [opts.onProgress]  每段完成的回调，转发给 CLI 显示
 * @returns {Promise<object>}
 */
export async function buildScheduleFull({ force = false, onProgress } = {}) {
  const day = todayCN();
  const path = resolve(ROOT, 'data', `schedule-${day}.json`);

  // 1. 先看缓存：已经填过详单且不强制重生 → 命中即返回
  if (!force && existsSync(path)) {
    try {
      const cached = JSON.parse(await readFile(path, 'utf-8'));
      if (cached.meta?.generated_full && Array.isArray(cached.schedule)) {
        // 把缓存命中也透传给 onProgress，便于 CLI 打"全段缓存"行
        if (onProgress) {
          onProgress({ phase: 'cache-hit', schedule: cached.schedule });
        }
        return cached;
      }
    } catch {
      // 文件坏了就重生
    }
  }

  // 2. 拿/生成骨架
  const skel = await buildSchedule({ force });
  const items = Array.isArray(skel.schedule) ? skel.schedule : [];

  // 3. 收集上下文（透传给段 LLM）
  const weather = await weatherToday().catch(() => null);
  const ctx = { notes: skel.notes || '', weather };

  // 4. 并发填详单（CLI 端靠 nextEmitIdx 排序漏出，视觉上仍是早→晚）
  const { schedule: filled, summary } = await fillSegmentsWithTracks(items, ctx, { onProgress });

  // 5. 合并 + 写盘
  const out = {
    ...skel,
    schedule: filled,
    meta: {
      ...skel.meta,
      generated_full: true,
      filled_at: new Date().toISOString(),
      tracks_summary: summary,
    },
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(out, null, 2));
  return out;
}

// =========================================================================
// 收集输入
// =========================================================================

async function collectInputs() {
  const prefs = await readPrefs();
  const weather = await weatherToday().catch(() => null);

  let calendar = [];
  if (feishuConfigured()) {
    try {
      calendar = (await feishuListToday()) || [];
    } catch (err) {
      console.warn('[scheduler] feishu listToday：', err.message);
    }
  }

  const dailyPool = await dailyRecommendations().catch(() => []);
  const ncmStat = await readNcmStat();

  return {
    prefs,
    weather,
    calendar,
    dailyPool,
    ncmStat,
    nowLocal: new Date().toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
    }),
  };
}

async function readPrefs() {
  const p = resolve(ROOT, 'user/preferences.md');
  const out = {};
  if (!existsSync(p)) return out;
  try {
    const txt = await readFile(p, 'utf-8');
    for (const line of txt.split('\n')) {
      const m = line.match(/^\s*-?\s*([a-z_]+)\s*:\s*([^#\n]+?)(?:\s*#.*)?$/i);
      if (m) out[m[1]] = m[2].trim();
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function readNcmStat() {
  const p = resolve(ROOT, 'user/raw/ncm-dump.json');
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(await readFile(p, 'utf-8'));
    return {
      nickname: j.user?.nickname || '?',
      liked: j.likes?.ids?.length || j.likes?.songs?.length || 0,
      playlists: (j.playlists || []).map((p) => p.name).slice(0, 10),
      followed_artists: (j.followedArtists || []).map((a) => a.name).slice(0, 20),
    };
  } catch {
    return null;
  }
}

// =========================================================================
// Prompt
// =========================================================================

const SYSTEM_PROMPT = `你是 Claudio 的「节目编排助手」。Claudio 是一档私人 AI 电台。

# 你的任务
基于今日的环境信息（天气、日程、用户画像），为用户输出一份**今日时段节目单骨架**。
骨架的目的：让 DJ 知道整天的节奏分布——什么时候喊话、什么时候放安静的、什么时候 BPM 上来。

# 重要：骨架不直接出歌单
具体选歌等到那个时段触发时由 DJ 现场决定。你这里给的是**氛围地图**，不是 setlist。

# 输出 JSON（必须只输出 JSON，不要 markdown 不要解释）

{
  "schedule": [
    {
      "time": "HH:MM",
      "slot": "wake-up",
      "title": "起床",
      "mood": "暖底华语 · 慢热",
      "vibe": "8:30 闹钟响那一刻的 30 秒缓冲音",
      "track_count": 8
    }
  ],
  "notes": "可选 · 今日整体提醒，一句话"
}

# 时段命名约定（slot 字段，kebab-case）
常见的：wake-up / commute-breakfast / morning-open / lunch-break / afternoon-open / commute-after-work / fitness / pre-lunch / post-lunch / focus-window / pre-meeting / evening / workout / late-night
基于今日具体情况你也可以自创，比如 "pre-1on1"、"post-meeting-cooldown"。
**注意：每一时段的slot 字段不能出现重复命名！**。

# 时段安排硬规则
1. **第一段必须覆盖"现在"**——schedule[0].time 必须 ≤ 当前时间（最多比当前时间早，绝不能晚）。
   用户启动 Claudio 是为了"现在就有音乐"，绝不允许"现在 16:38，第一段排到 17:00"留出哑铃。
   - 如果当前时间还没过 wake_time → 第一段是 wake-up，time = wake_time
   - 如果当前时间已经过了 wake_time → wake-up 不要排，第一段从**当前正在进行的事件**起，
     time 就用那个事件的开始时间（哪怕已经过去几小时也写它，让 DJ 接上现在的氛围）
   - 如果当前没有正在进行的事件 → 第一段 time 直接用"当前时间向下取整到整点 / 半点"
2. 飞书会议前 20~30 分钟加一段 pre-meeting 收脑子（如有日程）
3. 除了"覆盖现在的第一段"以外，**其他段不要排到当前时间之前**——别再排今天早晨已经过完的 morning-open / pre-lunch
4. 周末整体推后 30~60 分钟，节奏放慢半档
5. 每段曲目数由系统按**该段时长**自动算在 **6~8 首**（与你在 JSON 里写的 track_count 无关，可填 7 占位）
6. 全天 6~10 段为佳，不要过密
7. 时间按 24h 升序，不要倒序

# 关于日程的解读（重要）
飞书日程**不是"这段时间不要放音乐"的排他区**，恰恰相反——它是 DJ 选基调的最强信号。
- "上班 / vibe coding / 写作 / focus" → 排专注向 BGM（lofi / 器乐 / 轻 R&B）
- "通勤" → 稳节奏 / 抓耳一点
- "健身 / 跑步" → BPM 110+、力量节奏
- "晚餐 / 午餐" → 低音量、轻 cinematic
- "放松 / 休息" → 慢拍人声
- "睡前 / 收档" → cinematic / 无打扰
**只有真正不能放音乐的事件才跳过**：会议（meeting / 1on1 / sync / 评审）、电话、面试。
其余日程都是"换基调的提示词"，不是"留白"。

# 风格硬规则
- vibe 字段必须**具体可感知**——绑到一首歌、一种乐器、一个物理时刻、或日程里的某个会议
- 禁止公众号体：「沉浸」「享受」「让我们」「美好的一天」「温暖的午后」「治愈」这类词不许出现
- title 短，3~6 个汉字
- mood 一句话，描述基调和节奏（比如"暖底华语 · 慢热"、"轻 hip-hop · 切碎"、"cinematic · 室内"）

# 注意
- weather.willRain=true 且时间在傍晚之后 → 偏向室内 / 钢琴 / lofi 而不是高能
- 如果今日有锻炼日程或 workout_window 偏好 → 排一段 workout，BPM 110+
- 如果飞书会议密集（>3 个）→ post-meeting 之后给一段缓冲
- notes 字段是写给 DJ 看的"今日提示"——比如"晚上有雨，21:00 之后偏室内 cinematic"
`;

function renderUserPrompt({ prefs, weather, calendar, dailyPool, ncmStat, nowLocal, taste }) {
  const parts = [];
  parts.push(`# 当前时间\n${nowLocal}\n`);

  parts.push('# 用户偏好（user/preferences.md 解析结果）');
  if (Object.keys(prefs).length === 0) {
    parts.push('（未配置，使用默认 wake_time=08:30）');
  } else {
    for (const [k, v] of Object.entries(prefs)) {
      if (k.startsWith('_')) continue;
      parts.push(`- ${k}: ${v}`);
    }
  }
  parts.push('');

  // taste.md 全文：用户对音乐的全部主观判断都在这里
  // 编排时段时用它来决定"什么时候放什么基调"，比 NCM 概要更准
  if (taste && taste.trim()) {
    parts.push('# 用户音乐画像（user/taste.md 全文 · 编时段时优先参考）');
    parts.push(taste.trim());
    parts.push('');
  }

  parts.push('# 天气');
  if (!weather) {
    parts.push('（未配置 OWM_KEY，跳过）');
  } else {
    parts.push(`- 城市：${weather.city}`);
    parts.push(`- 全天：${weather.desc} · ${weather.tempMin}~${weather.tempMax}°C`);
    if (weather.summary) parts.push(`- 时段：${weather.summary}`);
    if (weather.willRain) parts.push(`- ⚠️ 今日有雨`);
  }
  parts.push('');

  parts.push('# 今日日程（飞书）');
  if (calendar.length === 0) {
    parts.push(feishuConfigured() ? '（已授权但今日无事件）' : '（未接入飞书）');
  } else {
    for (const ev of calendar) {
      const t1 = formatTimeShort(ev.start);
      const t2 = formatTimeShort(ev.end);
      const range = ev.allDay ? '(全天)' : `${t1}-${t2}`;
      const loc = ev.location ? ` @ ${ev.location}` : '';
      parts.push(`- ${range}  ${ev.summary}${loc}`);
    }
  }
  parts.push('');

  // 关注歌手 top 列表是 taste.md 里没显式列的客观信号——保留；
  // 红心数 / 自建歌单 在 taste.md「数据画像速读」里已经写过了——删除避免重复
  if (ncmStat?.followed_artists?.length) {
    parts.push('# 用户 NCM 关注歌手 top（taste 没显式列的客观信号）');
    parts.push(`- ${ncmStat.followed_artists.slice(0, 12).join(' / ')}`);
    parts.push('');
  }

  // 候选池：只保留 reasons 聚合（NCM 算法对用户的归因），删 12 首样本——
  // 编排时段不需要看具体歌名，只需要算法标签
  if (dailyPool.length > 0) {
    parts.push(`# 今日候选池 reasons（${dailyPool.length} 首日推的 NCM 归因聚合）`);
    parts.push(summarizeReasons(dailyPool));
    parts.push('');
  }

  parts.push('---');
  parts.push(
    '请按 system 的格式输出 JSON。两条最容易踩的坑再提醒一次：' +
      '①schedule[0].time 必须 ≤ 当前时间，不允许从"现在"到第一段之间留空白；' +
      '②飞书日程除了真会议（meeting / 1on1 / 评审 / 电话）外都不是排他区，是选基调的信号。',
  );

  return parts.join('\n');
}

function formatTimeShort(iso) {
  if (!iso) return '?';
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 把 dailyPool 每首歌的 reason 字段做频率聚合。
 * NCM reason 例子："因为你喜欢 周杰伦" / "基于你常听的歌单 _我喜欢的音乐"
 * 输出：单行 "<reason 原文> ×N · ..." 取 top 6
 */
function summarizeReasons(songs) {
  if (!Array.isArray(songs) || songs.length === 0) return '(无 reason)';
  const freq = new Map();
  for (const s of songs) {
    const r = (s?.reason || '').trim();
    if (!r) continue;
    freq.set(r, (freq.get(r) || 0) + 1);
  }
  if (freq.size === 0) return '(本批日推无 reason 字段)';
  const top = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([r, n]) => `"${r}" ×${n}`);
  return top.join(' · ');
}

// =========================================================================
// ARK 调用（独立的轻量版，不走 think）
// =========================================================================

async function callArkOnce(systemPrompt, userPrompt) {
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) throw new Error('ARK_API_KEY / ARK_MODEL 未配置');

  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.6,
  };
  if (modelSupportsJsonFormat) {
    body.response_format = { type: 'json_object' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ARK_TIMEOUT);
  const t0 = Date.now();
  try {
    const res = await fetch(`${ARK_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const lower = txt.toLowerCase();
      if (
        res.status === 400 &&
        modelSupportsJsonFormat &&
        /response_format/.test(lower) &&
        body.response_format
      ) {
        modelSupportsJsonFormat = false;
        console.warn('[scheduler] 模型不支持 response_format.json_object，改靠 extractJson 兜底');
        const { response_format: _ignored, ...rest } = body;
        const res2 = await fetch(`${ARK_BASE}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(rest),
        });
        if (!res2.ok) {
          throw new Error(`ARK HTTP ${res2.status}: ${(await res2.text()).slice(0, 200)}`);
        }
        return parseArkResponse(await res2.json(), Date.now() - t0);
      }
      throw new Error(`ARK HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    return parseArkResponse(await res.json(), Date.now() - t0);
  } finally {
    clearTimeout(timer);
  }
}

function parseArkResponse(data, ms) {
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('ARK 响应缺 content');
  const json = JSON.parse(extractJson(content));
  if (!Array.isArray(json.schedule)) throw new Error('schedule 不是数组');
  // 简单清洗
  json.schedule = json.schedule
    .filter((s) => s && typeof s.time === 'string' && /^\d{1,2}:\d{2}$/.test(s.time))
    .map((s) => ({
      time: s.time.padStart(5, '0'),
      slot: String(s.slot || '').trim() || 'unnamed',
      title: String(s.title || '').trim(),
      mood: String(s.mood || '').trim(),
      vibe: String(s.vibe || '').trim(),
      track_count: Number(s.track_count) > 0 ? Number(s.track_count) : 8,
    }))
    .sort((a, b) => a.time.localeCompare(b.time));
  json.notes = String(json.notes || '').trim();
  applyTrackCountFloor(json.schedule);
  // 骨架是当天独立一次性调用——实际上 mini/lite 系列服务端会自动隐式 cache prefix，
  // 所以 cacheMode 标 'implicit'（从 cached_tokens 数值就能看出来到底命中没）。
  logArkCall('scheduler', {
    route: '/chat/completions',
    ms,
    usage: data.usage,
    cacheMode: 'implicit',
    extras: [`model=${data.model || '?'}`],
  });
  return json;
}

/**
 * 1B · 按段时长决定 track_count（6~8），与 LLM 给出的数值无关。
 * 公式：clamp(ceil(slotMin / TRACKS_AVG_MIN), MIN, MAX)
 */
function applyTrackCountFloor(schedule) {
  if (!Array.isArray(schedule) || schedule.length === 0) return schedule;
  const adjusted = [];
  for (let i = 0; i < schedule.length; i++) {
    const cur = schedule[i];
    const next = schedule[i + 1];
    const slotMin = next ? hhmmToMin(next.time) - hhmmToMin(cur.time) : LAST_SLOT_DEFAULT_MIN;
    const original = Number(cur.track_count) || 7;
    let finalCount;
    if (!Number.isFinite(slotMin) || slotMin <= 0) {
      finalCount = Math.min(TRACKS_PER_SLOT_MAX, Math.max(TRACKS_PER_SLOT_MIN, original));
    } else {
      const fromDuration = Math.ceil(slotMin / TRACKS_AVG_MIN);
      finalCount = Math.min(TRACKS_PER_SLOT_MAX, Math.max(TRACKS_PER_SLOT_MIN, fromDuration));
    }
    cur.track_count = finalCount;
    if (finalCount !== original) {
      adjusted.push(`${cur.time}(${Number.isFinite(slotMin) && slotMin > 0 ? `${slotMin}min` : '?'}) ${original}→${finalCount}`);
    }
  }
  if (adjusted.length > 0) {
    console.log(`[scheduler] track_count 按时长: ${adjusted.join(' · ')}`);
  }
  return schedule;
}

function hhmmToMin(s) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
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

// =========================================================================
// fallback：脑子完全调不通时的兜底骨架（让 [3/3] 不至于空白）
// =========================================================================

function makeFallback({ prefs, weather, calendar }) {
  const wake = (prefs.wake_time || '08:30').padStart(5, '0');
  const items = [
    { time: wake, slot: 'wake-up', title: '起床', mood: '暖底慢热', vibe: '把人从梦里拉到桌子前的过渡', track_count: 6 },
    { time: '08:00', slot: 'commute-breakfast', title: '通勤早餐', mood: '逐渐唤醒', vibe: '调子温柔缓和与轻快穿插', track_count: 6 },
    { time: '09:00', slot: 'morning-open', title: 'vibe coding', mood: '可扛工作', vibe: '别太抓耳的中性器乐', track_count: 8 },
    { time: '11:50', slot: 'lunch-break', title: '午餐午休', mood: '轻 / 切碎', vibe: '能边吃饭边播的节奏', track_count: 6 },
    { time: '13:30', slot: 'afternoon-open', title: 'vibe coding', mood: 'cinematic / 器乐', vibe: '刚午休醒来的清醒底，保持工作状态', track_count: 8 },
    { time: '18:30', slot: 'commute-after-work', title: '下班通勤', mood: '轻快/ 摇摆 / 轻节奏', vibe: '一天结束前的节奏', track_count: 6 },
    { time: '19:30', slot: 'fitness', title: '健身', mood: '力量 / 节奏 / 荷尔蒙', vibe: '保持运动状态跟上撸铁节奏', track_count: 8 },
    { time: '21:00', slot: 'late-night', title: '夜色', mood: 'lofi / cinematic / 温柔R&B', vibe: '关灯之后还在播的东西', track_count: 8 },
  ];
  applyTrackCountFloor(items);
  return {
    schedule: items,
    notes: '飞书似乎还未起床...',
    fallback: true,
  };
}

// =========================================================================
// 工具
// =========================================================================

function todayCN() {
  // 北京时间 YYYY-MM-DD
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * 单独重生成第 idx 个时段的曲目（给前端"重新生成"按钮用）
 * @param {number} segIdx  时段下标（0-based）
 * @returns {Promise<{ ok: boolean, schedule?: Array, error?: string }>}
 */
export async function rebuildSegment(segIdx) {
  await clearTtsCacheToday();

  const day = todayCN();
  const path = resolve(__dirname, '..', 'data', `schedule-${day}.json`);

  // 1. 读今日节目单
  let cur;
  try {
    cur = JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    return { ok: false, error: '今日节目单不存在，先点 START 生成' };
  }

  const items = cur.schedule || [];
  if (segIdx < 0 || segIdx >= items.length) {
    return { ok: false, error: `时段下标越界：${segIdx}（共 ${items.length} 段）` };
  }

  // 2. 收集全单已用歌曲ID，避免跨段重复
  const excludeIds = new Set();
  for (const seg of items) {
    for (const t of seg.tracks || []) {
      if (Number.isFinite(t.id)) excludeIds.add(Number(t.id));
    }
  }

  // 3. 收集上下文：notes + weather
  const ctx = { notes: cur.notes || '' };
  try {
    const { today: weatherToday } = await import('./adapters/weather.js');
    ctx.weather = await weatherToday().catch(() => null);
  } catch {}

  // 4. 单独重生成这一段
  const seg = items[segIdx];
  const { tracks, status, error } = await buildSingleSegment(seg, [...excludeIds], ctx);

  // 5. 写回文件
  items[segIdx] = { ...seg, tracks };
  cur.schedule = items;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(cur, null, 2));

  console.log(
    `[scheduler] rebuild segment ${segIdx} (${seg.time} ${seg.title}) ok=${tracks.length} status=${status}`,
  );

  return { ok: true, schedule: items, status, regenerated: segIdx, error };
}
