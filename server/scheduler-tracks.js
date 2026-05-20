/**
 * server/scheduler-tracks.js · 详细节目单生成器（P1）
 *
 * 输入：scheduler.buildSchedule() 出的"骨架"（每段 { time, slot, title, mood, vibe, track_count }）
 * 输出：每段填上 tracks: [{ id, name, artists, album, durationMs, source, reason }]
 *
 * 核心循环：
 *   for each segment in skeleton:
 *     1. 让 ARK 出 N 首歌（仅歌名 + 歌手 + 一句理由）—— 独立 chat/completions 调用
 *     2. 把每首歌名扔给 ncm.search()，搜不到的静默丢弃（避免播放队列里塞死链）
 *     3. 全局 usedTrackIds 去重（避免同一首歌排进多个段）
 *     4. 不够数 → 兜底两层：
 *          a) 用 resolveTracks 拿到的前 N 首作"种子"，调 ncm.similarSongs 扩散；
 *             候选歌按段 mood 关键词做严格过滤（命中 ≥1 token 才留），来源标 'simi'
 *          b) 仍不够 → 退到 dailyRecommendations 池（同样先做关键词过滤），来源标 'fallback'
 *
 * 并发控制：所有段并发跑（Promise.all），总耗时 ≈ max(单段)。
 * CLI 那边靠 `nextEmitIdx + pending` 按下标顺序漏出，视觉上"假装"成
 * 从早到晚的队列；spinner label 也跟着 nextEmitIdx 走（看上去像在"挑当前段"，
 * 实际上后台在并发跑后面所有段）。usedIds 是全局 Set，并发下也是先到先占。
 *
 * 不复用 brain-responses.js 的 think()，原因同 scheduler.js：
 *   - schema 不同（要 tracks[]，不要 say/play）
 *   - 跟会话链无关（一次性工具调用，不进 previous_response_id）
 */

import {
  search as ncmSearch,
  dailyRecommendations,
  similarSongs,
} from './adapters/ncm.js';
import { loadStaticContext, tasteSnippetMini } from './context.js';
import { ensureContext, invalidateContext } from './lib/ark-context.js';
import { logArkCall } from './lib/brain-utils.js';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_TIMEOUT = Number(process.env.ARK_TIMEOUT_MS) || 90000;
const ARK_CACHE_NAMESPACE = 'segment';

// 兜底相关参数（可通过 .env 覆盖）
const SIMI_MAX_SEEDS = Number(process.env.SCHEDULER_SIMI_MAX_SEEDS) || 3;
const SIMI_PER_SEED = Number(process.env.SCHEDULER_SIMI_PER_SEED) || 10;
const KEYWORD_FILTER_ON = process.env.SCHEDULER_FALLBACK_KEYWORD_FILTER !== '0';

// 进程级标记：模型不支持 response_format 时关掉
// 默认关闭，因为很多火山/第三方模型不支持这个参数
let modelSupportsJsonFormat = false;

// =========================================================================
// 主入口
// =========================================================================

/**
 * @param {Array} skeleton  scheduler.buildSchedule() 出的 schedule 数组
 * @param {object} ctx
 * @param {string} ctx.notes        骨架里的 notes（透传给段 LLM 当氛围参考）
 * @param {object} [ctx.weather]    今日天气（透传）
 * @param {object} opts
 * @param {(p: ProgressEvent) => void} [opts.onProgress]
 * @returns {Promise<{ schedule: Array, summary: { ok: number, fallback: number, total: number } }>}
 *
 * ProgressEvent: { idx, total, segment, status, ms, tracks?, error? }
 *   status: 'start' | 'ok' | 'fallback' | 'error'
 */
export async function buildScheduleFull(skeleton, ctx = {}, opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  const items = Array.isArray(skeleton) ? skeleton : [];
  const total = items.length;

  // dailyPool：所有段共享，最后一层兜底（已不含红心/周榜，仅日推 30 首）
  const dailyPool = await dailyRecommendations().catch(() => []);

  // 取一次 taste 摘要，所有段并发共用 —— context.js 自带 mtime 缓存，零开销
  // tasteSnippetMini 比 tasteSummary 省 ~600 tokens / 段（去掉三层底色叙述，留禁忌）
  const { taste } = await loadStaticContext().catch(() => ({ taste: '' }));
  const enrichedCtx = { ...ctx, tasteSnippet: tasteSnippetMini(taste) };

  // 段静态前缀（system + tasteSnippet + 天气 + notes）8 段共享，丢上 ARK Context Cache。
  // 命中价 ~1/4 全价；模型不支持 / 失败 → ensureContext 返回 null，走旧路径。
  const cachedCtxId = await ensurePrefixContext(enrichedCtx);

  // 全局去重 set —— 跨段防重复（并发下"先到先占"，谁先 LLM 返回就谁拿到）
  const usedIds = new Set();

  // 每段独立 task，并发跑；用一个 mutex-less 的策略：先等 LLM 出歌名，
  // 再去 ncm 搜（可能跟其他段同时搜）。最后段完成时按下标顺序整理。
  const tasks = items.map((seg, idx) =>
    (async () => {
      const t0 = Date.now();
      onProgress({ idx, total, segment: seg, status: 'start' });

      let tracks = [];
      let status = 'ok';
      let error = null;
      const moodTokens = parseMoodTokens(seg);

      // vibe 锚定歌：如果 vibe 写了 "<artist>《<song>》" 且能搜到，就**强制**作为本段第一首，
      // 让"侧边栏描述"和"实际曲目"对齐。搜不到就静默跳过（退化成原行为）。
      const anchorTrack = await resolveVibeAnchor(seg.vibe, usedIds);
      if (anchorTrack) usedIds.add(anchorTrack.id); // 占位，避免下面 LLM/兜底再选到它
      const askCount = anchorTrack
        ? Math.max(seg.track_count - 1, 1)
        : seg.track_count;

      try {
        const llmTracks = await askArkForSegment(seg, enrichedCtx, cachedCtxId, anchorTrack);
        tracks = await resolveTracks(llmTracks, askCount, usedIds);

        // 不够数 → 先 simi 种子扩散（用锚定歌做种子最贴 vibe）
        if (tracks.length < askCount) {
          const seedPool = anchorTrack ? [anchorTrack, ...tracks] : tracks;
          const seeds = seedPool.slice(0, SIMI_MAX_SEEDS).map((t) => t.id);
          if (seeds.length > 0) {
            const need = askCount - tracks.length;
            const simiPicks = await fillBySimiSeeds(seeds, need, usedIds, moodTokens);
            tracks = tracks.concat(simiPicks);
          }
        }

        // 还不够 → 退到 dailyPool（同样先做 mood 过滤）
        if (tracks.length < askCount) {
          const need = askCount - tracks.length;
          tracks = tracks.concat(pickFallback(dailyPool, need, usedIds, moodTokens));
        }

        if (tracks.length === 0 && !anchorTrack) status = 'fallback';
      } catch (err) {
        error = err.message;
        // LLM 整段挂掉，没种子可扩散，直接走 dailyPool 过滤兜底
        tracks = pickFallback(dailyPool, askCount, usedIds, moodTokens);
        status = tracks.length > 0 || anchorTrack ? 'fallback' : 'error';
      }

      // 锚定歌永远放最前——无论 LLM 还是兜底走通了哪条路
      if (anchorTrack) tracks = [anchorTrack, ...tracks];

      // 把这一段所有 trackId 计入全局（anchor 已经在前面 add 过；重复 add 无副作用）
      for (const t of tracks) usedIds.add(t.id);

      const ms = Date.now() - t0;
      onProgress({ idx, total, segment: seg, status, ms, tracks, error });
      return { idx, tracks };
    })(),
  );

  const results = await Promise.all(tasks);
  // 按下标顺序回填 tracks 字段
  const filled = items.map((seg, i) => ({
    ...seg,
    tracks: results.find((r) => r.idx === i)?.tracks ?? [],
  }));

  // 统计：simi 算入 ok（语义上是「氛围扩散」，不是「随机救场」）；
  //       fallback 仅指「整段歌都来自 dailyPool 的盲抽」
  const summary = {
    total,
    ok: filled.filter((s) => s.tracks.length > 0).length,
    fallback: results.filter((r) => {
      const ts = r.tracks || [];
      return ts.length > 0 && ts.every((t) => t.source === 'fallback');
    }).length,
  };

  return { schedule: filled, summary };
}

/**
 * 单独重生成一个时段的曲目（给前端"重新生成"按钮用）
 * @param {object} segment  { time, slot, title, mood, vibe, track_count }
 * @param {number[]} excludeIds  全节目单已用歌曲ID，避免跨段重复
 * @param {object} ctx  { notes?, weather?, tasteSnippet? }
 * @returns {Promise<{ tracks: Array, status: string, error?: string }>}
 */
export async function buildSingleSegment(segment, excludeIds = [], ctx = {}) {
  const usedIds = new Set(excludeIds.filter(Number.isFinite));
  const dailyPool = await dailyRecommendations().catch(() => []);

  // 补 tasteSnippet（caller 没传就自己拉）
  let enrichedCtx = { ...ctx };
  if (!enrichedCtx.tasteSnippet) {
    const { taste } = await loadStaticContext().catch(() => ({ taste: '' }));
    enrichedCtx.tasteSnippet = tasteSnippetMini(taste);
  }

  const cachedCtxId = await ensurePrefixContext(enrichedCtx);
  const moodTokens = parseMoodTokens(segment);

  let tracks = [];
  let status = 'ok';
  let error = null;

  const anchorTrack = await resolveVibeAnchor(segment.vibe, usedIds);
  if (anchorTrack) usedIds.add(anchorTrack.id);
  const askCount = anchorTrack
    ? Math.max(segment.track_count - 1, 1)
    : segment.track_count;

  try {
    const llmTracks = await askArkForSegment(segment, enrichedCtx, cachedCtxId, anchorTrack);
    tracks = await resolveTracks(llmTracks, askCount, usedIds);

    if (tracks.length < askCount) {
      const seedPool = anchorTrack ? [anchorTrack, ...tracks] : tracks;
      const seeds = seedPool.slice(0, SIMI_MAX_SEEDS).map((t) => t.id);
      if (seeds.length > 0) {
        const need = askCount - tracks.length;
        const simiPicks = await fillBySimiSeeds(seeds, need, usedIds, moodTokens);
        tracks = tracks.concat(simiPicks);
      }
    }

    if (tracks.length < askCount) {
      const need = askCount - tracks.length;
      tracks = tracks.concat(pickFallback(dailyPool, need, usedIds, moodTokens));
    }

    if (tracks.length === 0 && !anchorTrack) status = 'fallback';
  } catch (err) {
    error = err.message;
    tracks = pickFallback(dailyPool, askCount, usedIds, moodTokens);
    status = tracks.length > 0 || anchorTrack ? 'fallback' : 'error';
  }

  if (anchorTrack) tracks = [anchorTrack, ...tracks];

  return { tracks, status, error };
}

// =========================================================================
// 段 LLM 调用 —— 让 DJ 给这段出 N 首"歌名 + 歌手 + 一句理由"
// =========================================================================

async function askArkForSegment(seg, ctx, cachedCtxId, anchorTrack = null) {
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) throw new Error('ARK_API_KEY / ARK_MODEL 未配置');

  const segTag = `seg=${seg.time}`;

  // 命中 cache：只发"段元信息 + 收尾"那一小段；prefix 已在 context_id 里
  // 没命中：走旧路径——system + 完整 user prompt（含 taste/天气/notes）
  if (cachedCtxId) {
    try {
      const t0 = Date.now();
      const dynamic = renderSegmentDynamic(seg, anchorTrack);
      const res = await fetchArkChat(
        {
          model,
          context_id: cachedCtxId,
          messages: [{ role: 'user', content: dynamic }],
          temperature: 0.7,
        },
        apiKey,
        `${ARK_BASE}/context/chat/completions`,
      );
      logSegmentArkCall(res, Date.now() - t0, 'context-explicit', segTag, cachedCtxId);
      return parseSegmentResponse(res);
    } catch (err) {
      // context 失效 / 4xx 与 context 相关 → 标记失效，让本段也降级
      if (/context/i.test(err.message)) invalidateContext(ARK_CACHE_NAMESPACE);
      console.warn('[scheduler-tracks] cache path failed → fallback plain:', err.message);
    }
  }

  // 降级路径：旧的完整 prompt
  const body = {
    model,
    messages: [
      { role: 'system', content: SEGMENT_SYSTEM_PROMPT },
      { role: 'user', content: renderSegmentPrompt(seg, ctx, anchorTrack) },
    ],
    temperature: 0.7,
  };
  const t0 = Date.now();
  const res = await fetchArkChat(body, apiKey, `${ARK_BASE}/chat/completions`);
  // 没拿到 context_id（首次或 ensureContext 失败） → 走的是普通 chat，全靠隐式 cache
  // 拿到了但上面 try 抛错 → 走的是 'context-fallback' 降级路径
  const cacheMode = cachedCtxId ? 'context-fallback' : 'implicit';
  logSegmentArkCall(res, Date.now() - t0, cacheMode, segTag);
  return parseSegmentResponse(res);
}

function logSegmentArkCall(res, ms, cacheMode, segTag, ctxId) {
  const route = cacheMode === 'context-explicit' ? '/context/chat/completions' : '/chat/completions';
  const extras = [segTag, `model=${res?.model || '?'}`];
  if (ctxId) extras.push(`ctx=${String(ctxId).slice(0, 12)}`);
  logArkCall('scheduler-tracks', { route, ms, usage: res?.usage, cacheMode, extras });
}

function parseSegmentResponse(res) {
  const json = JSON.parse(extractJson(res.choices?.[0]?.message?.content || ''));
  if (!Array.isArray(json.tracks)) throw new Error('LLM 输出缺 tracks 数组');
  return json.tracks
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .map((t) => {
      const entry = {
        name: String(t.name).trim(),
        artist: String(t.artist || '').trim(),
        reason: String(t.reason || '').trim(),
      };
      if (t.highlight) {
        entry.highlight = true;
        entry.highlight_angle = t.highlight_angle || 'song';
      }
      return entry;
    });
}

async function fetchArkChat(body, apiKey, url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ARK_TIMEOUT);
  const finalBody = modelSupportsJsonFormat
    ? { ...body, response_format: { type: 'json_object' } }
    : body;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(finalBody),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const lower = txt.toLowerCase();
      if (
        res.status === 400 &&
        modelSupportsJsonFormat &&
        /response_format/.test(lower) &&
        finalBody.response_format
      ) {
        modelSupportsJsonFormat = false;
        const { response_format: _ignored, ...rest } = finalBody;
        const r2 = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(rest),
        });
        if (!r2.ok) throw new Error(`ARK HTTP ${r2.status}: ${(await r2.text()).slice(0, 200)}`);
        return r2.json();
      }
      throw new Error(`ARK HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把 SEGMENT_SYSTEM_PROMPT + 段共享上下文（taste/天气/notes）拼成一坨长 prefix，
 * 调 ensureContext 上传换 context_id。命中失败就返回 null，让上层走旧路径。
 *
 * 注意：必须 N 段共享同一份 prefix，所以 segment-specific 字段（time/title/mood/...）
 * 不能进 cacheable，留给 dynamic 部分。
 */
async function ensurePrefixContext(ctx) {
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) return null;

  const lines = [SEGMENT_SYSTEM_PROMPT.trim(), '', '---', ''];
  if (ctx.tasteSnippet) {
    lines.push('# 用户曲风偏好（taste 摘要 · 选歌时优先匹配）');
    lines.push(ctx.tasteSnippet);
    lines.push('');
  }
  if (ctx.weather) {
    lines.push('# 今日整体氛围（参考）');
    lines.push(
      `- 天气：${ctx.weather.city || ''} · ${ctx.weather.desc || ''} ${ctx.weather.tempMin ?? ''}~${ctx.weather.tempMax ?? ''}°C${ctx.weather.willRain ? ' · 有雨' : ''}`,
    );
    lines.push('');
  }
  if (ctx.notes) {
    lines.push('# 今日提示（来自骨架 notes）');
    lines.push(ctx.notes);
    lines.push('');
  }
  const cacheable = lines.join('\n').trim();

  return ensureContext({ apiKey, model, cacheable, namespace: ARK_CACHE_NAMESPACE });
}

/** cache 命中时的"动态 user 消息"——只含段元信息 + 收尾约束 */
function renderSegmentDynamic(seg, anchorTrack = null) {
  const askCount = anchorTrack ? Math.max(seg.track_count - 1, 1) : seg.track_count;
  const lines = [
    '# 当前段',
    `- time: ${seg.time}`,
    `- slot: ${seg.slot}`,
    `- title: ${seg.title}`,
    `- mood: ${seg.mood}`,
    `- vibe: ${seg.vibe}`,
    `- track_count: ${askCount}`,
  ];
  if (anchorTrack) {
    const aArtist = (anchorTrack.artists || []).join(' / ') || '未知';
    lines.push('');
    lines.push('# 已锁定本段第一首（vibe 里点名的锚定歌，server 已搜到并占位）');
    lines.push(`- ${anchorTrack.name} / ${aArtist}`);
    lines.push(
      `请你**只**输出后续 ${askCount} 首歌（顺接锚定歌的氛围），不要再把这首锚定歌写进 tracks，会被 server 强制去重。`,
    );
  }
  lines.push('');
  lines.push('## 关于报幕高亮标记（highlight）');
  if (anchorTrack) {
    lines.push(
      '段首曲已被锚定歌占位，你输出的 tracks 是顺接它的后续曲。标记 highlight 时可以从你的 tracks[0] 开始选，不用跳过。',
    );
  } else {
    lines.push(
      '你的 tracks[0] 将作为本段第一首歌（会被 slot-open 段开场介绍）。**禁止**在 tracks[0] 上标记 highlight，报幕高亮只从你的 tracks[1] 及之后选。',
    );
  }
  lines.push('');
  lines.push('---');
  lines.push(
    `严格输出 ${askCount} 首歌的 JSON。只输出 JSON。不要前后多余的字。`,
  );
  return lines.join('\n');
}

// =========================================================================
// ncm 搜索 —— LLM 出的歌名 → 真实 trackId
// =========================================================================

async function resolveTracks(llmTracks, want, usedIds) {
  // 多搜几首给去重留余地（ncm 排第一的可能跟其他段冲）
  const overshoot = Math.max(want + 2, Math.ceil(want * 1.5));
  const picks = llmTracks.slice(0, overshoot);
  const out = [];
  for (const cand of picks) {
    if (out.length >= want) break;
    // 搜：歌名 + 空格 + 歌手（提高搜中率）
    const keyword = cand.artist ? `${cand.name} ${cand.artist}` : cand.name;
    let hit;
    try {
      hit = await ncmSearch(keyword);
    } catch {
      hit = null;
    }
    if (!hit) continue;
    if (usedIds.has(hit.id)) continue;
    if (out.find((t) => t.id === hit.id)) continue;
    const entry = {
      id: hit.id,
      name: hit.name,
      artists: hit.artists,
      album: hit.album,
      durationMs: hit.duration,
      source: 'planned',
      reason: cand.reason || '',
    };
    if (cand.highlight) {
      entry.highlight = true;
      entry.highlightAngle = cand.highlight_angle || 'song';
    }
    out.push(entry);
  }
  return out;
}

// =========================================================================
// 兜底层 1：simi 种子扩散
// =========================================================================
//
// 用本段已经搜到的歌当种子，调 NCM 「相似歌曲」接口扩散，再按 mood 关键词严
// 格过滤。命中 ≥1 个 token 才留——比直接抽日推接近段氛围。

async function fillBySimiSeeds(seedIds, want, usedIds, moodTokens) {
  if (!Array.isArray(seedIds) || seedIds.length === 0 || want <= 0) return [];
  const batches = await Promise.all(
    seedIds.map((id) => similarSongs(id, { limit: SIMI_PER_SEED }).catch(() => [])),
  );
  // 平铺合并去重（保留首个出现位置）
  const seen = new Set(usedIds);
  const merged = [];
  for (const arr of batches) {
    for (const s of arr) {
      if (!s?.id || seen.has(s.id)) continue;
      seen.add(s.id);
      merged.push(s);
    }
  }
  if (merged.length === 0) return [];

  // 严格过滤：mood token 命中 ≥1
  const filtered =
    KEYWORD_FILTER_ON && moodTokens.length > 0
      ? merged.filter((s) => matchMoodTokens(s, moodTokens))
      : merged;

  const pool = filtered.length > 0 ? filtered : []; // 严格模式：过滤完没了就放弃，让下一层 dailyPool 接
  pool.sort(() => Math.random() - 0.5);
  return pool.slice(0, want).map((s) => ({
    id: s.id,
    name: s.name,
    artists: s.artists,
    album: s.album,
    durationMs: s.duration ?? s.durationMs ?? 0,
    source: 'simi',
    reason: s.reason || '',
  }));
}

// =========================================================================
// 兜底层 2：dailyPool 盲抽（同样先 mood 过滤）
// =========================================================================

function pickFallback(pool, want, usedIds, moodTokens = []) {
  if (!Array.isArray(pool) || pool.length === 0 || want <= 0) return [];

  // 严格模式：先 mood 关键词过滤；过滤后不够再无过滤补齐
  let primary = pool;
  if (KEYWORD_FILTER_ON && moodTokens.length > 0) {
    primary = pool.filter((s) => matchMoodTokens(s, moodTokens));
  }
  const out = drawUnique(primary, want, usedIds, 'fallback');
  if (out.length < want && primary !== pool) {
    const need = want - out.length;
    const extra = drawUnique(pool, need, new Set([...usedIds, ...out.map((t) => t.id)]), 'fallback');
    out.push(...extra);
  }
  return out;
}

function drawUnique(pool, want, usedIds, source) {
  const shuffled = [...pool].sort(() => Math.random() - 0.5);
  const out = [];
  for (const s of shuffled) {
    if (out.length >= want) break;
    if (!s?.id || usedIds.has(s.id)) continue;
    if (out.find((t) => t.id === s.id)) continue;
    out.push({
      id: s.id,
      name: s.name,
      artists: s.artists,
      album: s.album,
      durationMs: s.duration ?? s.durationMs ?? 0,
      source,
      reason: '',
    });
  }
  return out;
}

// =========================================================================
// mood 关键词解析与匹配
// =========================================================================
//
// 把 seg.mood / vibe / title 切词，再扩展同义词，得到一组小写 token。
// 匹配时把候选歌的 name / artists / album / reason 拼成 meta，做 substring 命中。
// 任意 token 命中即算通过——严格模式由调用方决定「过滤后空了是否退化」。

const MOOD_SYNONYMS = {
  lofi: ['lofi', 'lo-fi', '钢琴', '器乐'],
  '钢琴': ['钢琴', 'piano'],
  '吉他': ['吉他', 'guitar'],
  '器乐': ['器乐', 'instrumental', 'bgm'],
  cinematic: ['cinematic', '配乐', 'score', 'ost'],
  'r&b': ['r&b', 'rnb', '节奏布鲁斯'],
  rnb: ['r&b', 'rnb'],
  jazz: ['jazz', '爵士'],
  '爵士': ['jazz', '爵士'],
  '华语': ['华语', '中文', '国语', '粤语'],
  '中文': ['华语', '中文'],
  '欧美': ['欧美', 'english', 'pop'],
  '日系': ['日系', 'j-pop', 'jpop', '日语'],
  '韩系': ['韩系', 'k-pop', 'kpop', '韩语'],
  '安静': ['安静', '舒缓', '轻', '温柔', 'chill', 'soft'],
  '轻': ['轻', 'light', 'chill'],
  '舒缓': ['舒缓', 'chill', 'soft'],
  '人声': ['人声', '民谣', 'vocal', 'folk', 'acoustic'],
  '民谣': ['民谣', 'folk', 'acoustic'],
  '高能': ['high', 'rock', '摇滚', 'energy'],
  '摇滚': ['rock', '摇滚'],
  '电子': ['电子', 'electronic', 'edm', 'house'],
  '深夜': ['深夜', '夜', '晚安', '睡前', 'sleep', 'night'],
  '睡前': ['睡前', '深夜', '晚安', 'sleep', 'night'],
  '晨': ['晨', '清晨', 'morning'],
  '工作': ['工作', 'focus', 'study'],
  '集中': ['focus', 'study', '集中', '专注'],
  '通勤': ['通勤', 'commute', 'drive'],
  '锻炼': ['workout', 'gym', 'run', '锻炼', '跑步'],
  workout: ['workout', 'gym', 'run', '跑步'],
  '雨': ['雨', 'rain'],
  '室内': ['室内', 'indoor', 'lofi', 'piano'],
  '沉郁': ['沉郁', 'sad', 'mellow', '哀'],
  '暖': ['暖', 'warm', 'cozy'],
};

function parseMoodTokens(seg) {
  const raw = `${seg.mood || ''} ${seg.vibe || ''} ${seg.title || ''}`.toLowerCase();
  if (!raw.trim()) return [];
  // 中英分别切：英文按空白；中文按 / · ， / 等分隔，再以「字符 ≥2」窗口扫描出现过的 mood 同义词 key
  const englishTokens = raw
    .split(/[\s·\/,，;；()（）\-—_|]+/)
    .map((s) => s.trim())
    .filter((s) => s && /[a-z0-9&]/i.test(s) && s.length >= 2);

  const chineseHits = [];
  for (const key of Object.keys(MOOD_SYNONYMS)) {
    if (raw.includes(key.toLowerCase())) chineseHits.push(key);
  }

  // 合并 → 同义词扩展 → 去重
  const set = new Set();
  for (const t of [...englishTokens, ...chineseHits]) {
    const key = t.toLowerCase();
    set.add(key);
    const syns = MOOD_SYNONYMS[key];
    if (syns) for (const s of syns) set.add(s.toLowerCase());
  }
  // 过滤掉过短/无意义的 token
  const STOP = new Set(['the', 'and', 'or', 'a', 'an', 'of', 'to', 'in', 'on', 'for']);
  return [...set].filter((t) => t.length >= 2 && !STOP.has(t));
}

function matchMoodTokens(track, tokens) {
  if (!tokens || tokens.length === 0) return true;
  const meta = `${track.name || ''} ${(track.artists || []).join(' ')} ${track.album || ''} ${track.reason || ''}`.toLowerCase();
  if (!meta.trim()) return false;
  for (const t of tokens) {
    if (meta.includes(t)) return true;
  }
  return false;
}

// =========================================================================
// Prompt
// =========================================================================

const SEGMENT_SYSTEM_PROMPT = `你是 Claudio 的「单段选曲师」。每次只为今日节目单的**一个时段**出一份歌曲列表。

# 你只输出 JSON（不许 markdown 不许解释）：

{
  "tracks": [
    { "name": "歌曲名", "artist": "歌手名", "reason": "≤15 字的氛围匹配理由" }
  ]
}

# 硬规则
1. 出**正好** track_count 首歌（注意：track_count 是 user 传过来的"还需要你出几首"，**不是**段总曲目数；
   如果 user 部分写了"已锁定本段第一首"块，那一首已被 server 占位，你只补 track_count 首接在它后面，
   **不要再把那首锚定歌写进 tracks**——会被 server 强制去重，浪费一个名额）
2. 歌曲必须是**真实存在的、网易云大概率能搜到**的歌（不要编原创/不要拼接歌词当歌名）
3. 必须紧扣段的 mood + vibe，不要塞跟氛围不搭的"用户喜欢的歌"；
   有锚定歌时第一首要"接得上"它的氛围（同曲风/同年代/同情绪段）
4. 同一首歌不能重复；同一段里同一歌手最多 2 首（含锚定歌）
5. 优先选**原唱**而非翻唱（除非翻唱版本本身更出名）
6. 风格、年代、节奏要在段内保持连续，**不要风格跳跃**（lofi 段不要突然来一首高能 rock）
7. artist 字段写**主唱姓名**，feat./合唱可只写主咖
8. 当 mood 与「用户曲风偏好」相容时，**优先**从偏好里挑歌手 / 风格（不要为了凑曲风丢段氛围；只在两者打平时让红心歌手优先）

# 风格用词（reason 字段限制）
- 不许公众号体："沉浸"、"享受"、"治愈"、"温暖"、"美好"
- 直接说氛围/乐器/节奏：比如"钢琴底，慢拍"、"人声温润，无鼓"、"jazzy 切换稳"

# 报幕高亮标记（highlight）
你必须从 tracks 中标记 2~3 首值得 DJ 在播放时做简短报幕的歌。
规则：
  - **只标记 index > 0 的歌**（第一首由段开场 slot-open 介绍，你不可重复标记）
  - 被标记的歌 SHALL 设置 highlight: true 和 highlight_angle 字段
  - highlight_angle 从下面四个值中选： "song"（歌曲向，优先）、"weather"（天气向）、"time"（时段向）、"freeform"（自由向）
  - 约 60% 用 "song" 角度，其余自由分配——让 DJ 有发挥空间
  - 如果歌的资料足够丰富（知名艺人/经典曲目/有故事可讲），优先用 "song"
  - 如果段内合格歌曲不足 2 首，可以只标记 1 首
  - 如果确实没有适合报幕的歌曲，可以不标记（tracks 不带 highlight 字段即可）

  示例：
  { "name": "富士山下", "artist": "陈奕迅", "reason": "钢琴底，慢拍", "highlight": true, "highlight_angle": "song" }
`;

function renderSegmentPrompt(seg, ctx, anchorTrack = null) {
  const askCount = anchorTrack ? Math.max(seg.track_count - 1, 1) : seg.track_count;
  const lines = [];
  lines.push(`# 当前段`);
  lines.push(`- time: ${seg.time}`);
  lines.push(`- slot: ${seg.slot}`);
  lines.push(`- title: ${seg.title}`);
  lines.push(`- mood: ${seg.mood}`);
  lines.push(`- vibe: ${seg.vibe}`);
  lines.push(`- track_count: ${askCount}`);
  if (anchorTrack) {
    const aArtist = (anchorTrack.artists || []).join(' / ') || '未知';
    lines.push('');
    lines.push('# 已锁定本段第一首（vibe 里点名的锚定歌，server 已搜到并占位）');
    lines.push(`- ${anchorTrack.name} / ${aArtist}`);
    lines.push(
      `请你**只**输出后续 ${askCount} 首歌（顺接锚定歌的氛围），不要再把这首锚定歌写进 tracks，会被 server 强制去重。`,
    );
  }
  lines.push('');

  // 用户曲风偏好：选歌时优先匹配这里列出的歌手 / 风格（不冲突 mood 的前提下）
  if (ctx.tasteSnippet) {
    lines.push('# 用户曲风偏好（taste 摘要 · 选歌时优先匹配）');
    lines.push(ctx.tasteSnippet);
    lines.push('');
  }

  if (ctx.weather) {
    lines.push(`# 今日整体氛围（参考）`);
    lines.push(
      `- 天气：${ctx.weather.city || ''} · ${ctx.weather.desc || ''} ${ctx.weather.tempMin ?? ''}~${ctx.weather.tempMax ?? ''}°C${ctx.weather.willRain ? ' · 有雨' : ''}`,
    );
    lines.push('');
  }
  if (ctx.notes) {
    lines.push(`# 今日提示（来自骨架 notes）`);
    lines.push(ctx.notes);
    lines.push('');
  }

  // 报幕高亮标记说明（与 cache 路径 renderSegmentDynamic 保持一致）
  lines.push('## 关于报幕高亮标记（highlight）');
  if (anchorTrack) {
    lines.push(
      '段首曲已被锚定歌占位，你输出的 tracks 是顺接它的后续曲。标记 highlight 时可以从你的 tracks[0] 开始选，不用跳过。',
    );
  } else {
    lines.push(
      '你的 tracks[0] 将作为本段第一首歌（会被 slot-open 段开场介绍）。**禁止**在 tracks[0] 上标记 highlight，报幕高亮只从你的 tracks[1] 及之后选。',
    );
  }

  lines.push('---');
  lines.push(
    `严格输出 ${askCount} 首歌的 JSON。只输出 JSON。不要前后多余的字。`,
  );
  return lines.join('\n');
}

// =========================================================================
// vibe 锚定歌：从 "<artist>《<song>》..." 中拎出歌名/歌手并搜 NCM
// =========================================================================
//
// 背景：scheduler.js 的 SYSTEM_PROMPT 鼓励 vibe 字段"绑到一首歌"上（比如
// "Post Malone《Sunflower》副歌的驾驶适配节奏"）。但 stage 2 的段 LLM 看到
// vibe 后并不一定真把那首点名歌选进 tracks，导致侧边栏描述里写着 Sunflower
// 实际播的是 Circles，体验上"词不达意"。
//
// 修复策略：在调用段 LLM 之前，把 vibe 里的 "<artist>《<song>》" 模式抽出来，
// 自己去 NCM 搜一下；搜到就在 buildScheduleFull 里把它强制设为本段 tracks[0]，
// 同时把 track_count 减 1 让 LLM 只负责后续延续。
//
// 搜不到（小众/笔误/翻唱版本不在 NCM）就静默退化成原行为——不锚定，让 LLM
// 自由选。这样最坏情况只是回到改动前的体验，不会更糟。
function extractVibeAnchor(vibe) {
  if (!vibe || typeof vibe !== 'string') return null;
  // 仅在 vibe 一开头就是 "<artist>《<song>》" 时才匹配，避免把"参考 X《Y》"
  // 这种描述性引用错认成锚定（artist 字段会污染掉"参考 "前缀）。
  const m = vibe.match(/^\s*([^《》]{1,40}?)\s*《([^》]{1,80})》/);
  if (!m) return null;
  const artist = m[1].trim();
  const song = m[2].trim();
  if (!artist || !song) return null;
  // 滤掉描述性前缀（极少见但 LLM 偶尔会写 "比如 林俊杰《...》"）
  if (/^(比如|像|类似|参考|参照|借鉴|仿照|对标)/.test(artist)) return null;
  return { artist, song };
}

/**
 * 把 vibe 里的锚定歌搜成真实 trackId。
 * 命中条件：搜回来的歌名 / 歌手任一与 vibe 里的字串有 substring 重合
 * （NCM 经常带 "(Live)"、"Remastered" 等后缀，硬等值会全 miss）。
 */
async function resolveVibeAnchor(vibe, usedIds) {
  const a = extractVibeAnchor(vibe);
  if (!a) return null;
  const keyword = `${a.song} ${a.artist}`;
  let hit;
  try {
    hit = await ncmSearch(keyword);
  } catch {
    hit = null;
  }
  if (!hit || !hit.id) return null;

  const songLc = a.song.toLowerCase();
  const artistLc = a.artist.toLowerCase();
  const candidates = [
    hit,
    ...((hit.alternatives || []).map((alt) => ({
      id: alt.id,
      name: alt.name,
      artists: alt.artists,
      album: '',
      duration: 0,
    }))),
  ];
  for (const c of candidates) {
    if (!c?.id || usedIds.has(c.id)) continue;
    const nameLc = String(c.name || '').toLowerCase();
    const artistsLc = (c.artists || []).join(' ').toLowerCase();
    const nameOk = nameLc.includes(songLc) || songLc.includes(nameLc);
    const artistOk = artistsLc.includes(artistLc) || artistLc.includes(artistsLc.split(' ')[0] || '');
    if (nameOk && artistOk) {
      console.log(`[scheduler-tracks] anchor: 《${a.song}》/${a.artist} → id=${c.id} (${c.name})`);
      return {
        id: c.id,
        name: c.name,
        artists: c.artists,
        album: c.album || '',
        durationMs: c.duration || 0,
        source: 'anchor',
        reason: `vibe 锚定：${a.artist}《${a.song}》`,
      };
    }
  }
  console.warn(`[scheduler-tracks] anchor miss: 《${a.song}》/${a.artist} → 搜回 "${hit.name}"/"${(hit.artists || []).join('/')}", 字面对不上，跳过`);
  return null;
}

// =========================================================================
// 工具
// =========================================================================

function extractJson(s) {
  if (typeof s !== 'string') return s;
  const fenced = s.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/i);
  if (fenced) return fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}
