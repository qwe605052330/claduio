/**
 * server/router.js · 请求分发
 *
 * 三个路由：
 *   POST /api/chat     聊天/触发节目（返回 {say, tracks[]}）
 *   GET  /api/audio    音频代理：?id=xxx 按 NCM 直链 pipe 流回浏览器
 *                      （走代理是为了控制 Referer + 把 http 直链包成同源资源）
 *   GET  /*            静态托管 pwa/
 *
 * 设计原则：
 *   - 不引第三方 web 框架，全部 Node 内置
 *   - 所有错误都包成 JSON，前端能解析
 *   - 音频代理透传 Range 头，让 audio 元素的 seek 能工作
 */

import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, resolve, normalize, sep, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { buildPrompt } from './context.js';
import { think } from './brain-responses.js';
import { refineTrigger } from './lib/trigger.js';
import {
  resolve as resolveTrack,
  songUrl,
  search,
  songEnrichment,
  songEnrichmentFromCache,
} from './adapters/ncm.js';
import { exchangeCode } from './adapters/feishu.js';
import {
  buildSchedule,
  buildScheduleFull,
  readToday as readScheduleToday,
  rebuildSegment,
} from './scheduler.js';
import {
  appendChatMessages,
  readChatTranscript,
  todayCN,
} from './lib/chat-transcript.js';
import { synthesize as doubaoSynthesize, isConfigured as doubaoConfigured } from './lib/doubao-tts.js';
import { tryGet as ttsTryGet, save as ttsSave } from './lib/tts-cache.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// 前端从 vite 构建到 pwa/dist/，server 只负责托管它的产物。
// dev 期间前端走 :5173 的 vite-dev-server，proxy /api → :8787。
const PWA_DIR = resolve(__dirname, '..', 'pwa', 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// =========================================================================
// 入口
// =========================================================================

export async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;

  try {
    if (pathname === '/api/chat/transcript' && req.method === 'GET')
      return await chatTranscriptGet(req, res);
    if (pathname === '/api/chat' && req.method === 'POST') return await chat(req, res);
    if (pathname === '/api/audio' && req.method === 'GET') return await audio(req, res, url);
    if (pathname === '/api/feishu/callback' && req.method === 'GET')
      return await feishuCallback(req, res, url);
    if (pathname === '/api/schedule/today' && req.method === 'GET')
      return await scheduleToday(req, res);
    if (pathname === '/api/schedule/segment' && req.method === 'POST')
      return await scheduleSegmentRebuild(req, res, url);
    if (pathname === '/api/segue' && req.method === 'POST') return await segue(req, res);
    if (pathname === '/api/slot-open' && req.method === 'POST') return await slotOpen(req, res);
    if (pathname === '/api/track-intro' && req.method === 'POST') return await trackIntro(req, res);
    if (pathname === '/api/schedule/progress') {
      if (req.method === 'GET') return await scheduleProgressGet(req, res);
      if (req.method === 'POST') return await scheduleProgressPost(req, res);
    }
    if (pathname === '/api/enrich' && req.method === 'POST') return await enrich(req, res);
    if (pathname === '/api/_shutdown' && req.method === 'POST') return await shutdown(req, res);
    if (pathname === '/api/_reset_session' && req.method === 'POST')
      return await resetSession(req, res);
    if (pathname === '/api/tts' && req.method === 'POST') return await tts(req, res);
    if (pathname === '/api/health') return json(res, 200, { ok: true });
    if (req.method === 'GET') return await staticFile(req, res, pathname);
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error('[router] uncaught:', err);
    if (!res.headersSent) json(res, 500, { error: err.message });
    else res.end();
  }
}

// =========================================================================
// /api/chat —— 让 Claudio 开口 + 返回曲单
// =========================================================================

/**
 * 入参（任意一个组合）：
 *   { message: string }              用户聊天
 *   { trigger: string, env?: {...} } 调度触发（morning-open 等）
 *   { trigger, message, env }        混合
 *
 * 返回：
 *   {
 *     ok: boolean,
 *     ms: number,                   总耗时（脑+所有解析）
 *     say: string,                  DJ 念稿
 *     segue: string,                过场词
 *     reason: string,               内部理由（不给观众看）
 *     tracks: [
 *       { ok, query, name, artists, album, duration,
 *         id, url, bitrate, reason, error?, note? }
 *     ]
 *   }
 */
async function chat(req, res) {
  const t0 = Date.now();
  const body = await readJson(req);
  const rawTrigger = body.trigger || (body.message ? 'user-chat' : 'manual');
  const userInput = body.message || '';
  const env = { ...defaultEnv(), ...(body.env || {}) };

  // 闲聊降级：user-chat 里没"求歌"信号 → chat-only，brain-responses 走 thinking=disabled
  // 闲聊 4-6s 出回复（vs enabled 24s+）。dj-persona 看到 chat-only trigger 自然倾向 play=[]，
  // 但模型仍可主动推歌（看具体话题）。
  const trigger = refineTrigger(rawTrigger, userInput);
  if (trigger !== rawTrigger) {
    const verb = trigger === 'chat-only' ? '降级' : '重分类';
    console.log(`[chat-in] trigger ${verb} ${rawTrigger} → ${trigger}`);
  }

  // 如果前端报了"现在在播这首"，顺手从 enrich cache 里捞一份信息卡塞进 env，
  // brain 就能聊词、聊创作背景、聊编曲。cache miss 时不阻塞——前端切歌时会
  // POST /api/enrich 预热，所以正常情况下用户开口聊时已经 hit。
  if (env.currentTrack?.id != null) {
    const sid = Number(env.currentTrack.id);
    let dossier = songEnrichmentFromCache(sid);
    if (!dossier) {
      // 没预热到（首播 / 刚切完歌就立刻发消息）：在线拉一次，超时短一点
      try {
        dossier = await Promise.race([
          songEnrichment(sid),
          new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
      } catch {
        dossier = null;
      }
    }
    if (dossier) env.enrichment = dossier;
  }

  // 调试可见性：让用户能在 server log 里直接看到本轮 brain 看到的"短期记忆"
  // queue: played/current/pending 三档分别是几首
  const _q = env.queue || env.recentTracks || [];
  const _qPlayed = _q.filter((t) => t?.status === 'played').length;
  const _qCurrent = _q.filter((t) => t?.status === 'current').length;
  const _qPending = _q.filter((t) => t?.status === 'pending').length;
  const _qFallback = !env.queue && env.recentTracks ? '(legacy)' : '';
  console.log(
    '[chat-in]',
    `cur=${env.currentTrack ? env.currentTrack.name + ' [' + env.currentTrack.id + ']' : '-'}`,
    `queue=${_q.length}${_qFallback}(P${_qPlayed}/C${_qCurrent}/N${_qPending})`,
    `dialog=${(env.recentDialog || []).length}`,
    `enrich=${env.enrichment ? 'hit' : 'miss'}`,
  );

  // 主对话脑走 Responses API 多轮链：buildPrompt 不再渲染 §③c 最近对话
  // （模型从 previous_response_id 读历史），省 ~600 token/轮。
  const prompt = await buildPrompt({ trigger, userInput, env });
  const r = await think({
    ...prompt,
    meta: { trigger, currentTrack: env.currentTrack },
    useSession: true, // 主对话接会话链；scheduler / segue / slot-open 走独立 ARK 调用，不会污染
  });

  // 简短一行：哪个 trigger / 多长的话 / 几首歌 / 是否兜底 / 是否走对话链
  const chainTag = r.raw?.chained === true ? 'chained' : r.raw?.chained === false ? '1st' : '';
  console.log(
    '[chat]',
    `trigger=${trigger}`,
    `ok=${r.ok}`,
    `say.len=${r.result?.say?.length ?? 0}`,
    `play=${r.result?.play?.length ?? 0}`,
    chainTag,
    r.error ? `error=${r.error}` : '',
  );

  if (!r.ok) {
    return json(res, 200, {
      ok: false,
      ms: Date.now() - t0,
      say: r.result?.say || '（脑子卡了一下）',
      segue: '',
      reason: r.error || '',
      tracks: [],
    });
  }

  // 并发解析所有 query → 直链
  const plays = r.result.play || [];
  const tracks = await Promise.all(
    plays.map(async (p) => {
      const got = await resolveTrack(p.query);
      return {
        ok: !!(got && got.ok && got.url),
        query: p.query,
        reason: p.reason || '',
        ...(got?.matched
          ? {
              id: got.matched.id,
              name: got.matched.name,
              artists: got.matched.artists,
              album: got.matched.album,
              duration: got.matched.duration,
              url: got.url ? `/api/audio?id=${got.matched.id}` : null,
              bitrate: got.bitrate,
            }
          : {}),
        ...(got?.error ? { error: got.error } : {}),
        ...(got?.note ? { note: got.note } : {}),
      };
    }),
  );

  // 去重 safety net：哪怕 brain 违反了 dj-persona 的 §③b 规则把队列里已有的曲又推一遍，
  // 这里也按 (id) / (name+主艺人) 把它从结果里剔除，前端永远看不到。
  // 涵盖三类：①此刻在播 ②已播过 ③已排队（cursor 之后还没轮到）。
  // 老客户端可能传的是 env.recentTracks（无 status，全归 played），也兼容。
  const banned = new Set();
  const addBan = (id, name, artist) => {
    if (id != null) banned.add('id:' + Number(id));
    if (name) {
      const a = (artist || '').split(/\s*\/\s*/)[0] || '';
      banned.add('na:' + normForBan(name) + '|' + normForBan(a));
    }
  };
  if (env.currentTrack?.id != null) addBan(env.currentTrack.id, env.currentTrack.name, env.currentTrack.artist);
  for (const t of env.queue || env.recentTracks || []) addBan(t?.id, t?.name, t?.artist);
  const dedupedTracks = [];
  const dropped = [];
  // seenInBatch 同时用来抓 brain 内部"两个 query 解析到同一首歌"的情况
  const seenInBatch = new Set();
  for (const t of tracks) {
    const idKey = t.id != null ? 'id:' + Number(t.id) : null;
    const firstArtist = Array.isArray(t.artists) ? t.artists[0] : (t.artists || '').split(/\s*\/\s*/)[0];
    const naKey = t.name ? 'na:' + normForBan(t.name) + '|' + normForBan(firstArtist || '') : null;
    if ((idKey && banned.has(idKey)) || (naKey && banned.has(naKey))) {
      dropped.push(`${t.name || t.query}${idKey ? '#' + t.id : ''} (vs §③b)`);
      continue;
    }
    if ((idKey && seenInBatch.has(idKey)) || (naKey && seenInBatch.has(naKey))) {
      dropped.push(`${t.name || t.query}${idKey ? '#' + t.id : ''} (本轮重复)`);
      continue;
    }
    if (idKey) seenInBatch.add(idKey);
    if (naKey) seenInBatch.add(naKey);
    dedupedTracks.push(t);
  }
  if (dropped.length > 0) {
    console.warn('[chat-out] brain 违反去重，server 已剔除:', dropped.join('; '));
  }

  // 搜歌情况汇总
  const isSearchMode = trigger === 'user-chat' || trigger === 'mood-music';
  const searchedCount = plays.length;
  const foundCount = dedupedTracks.filter((t) => t.ok).length;
  console.log(
    '[chat-out]',
    `搜歌模式=${isSearchMode ? '是' : '否'}(${trigger})`,
    searchedCount > 0 ? `搜了=${searchedCount}首` : '未搜歌',
    searchedCount > 0 ? `命中=${foundCount}首` : '',
  );

  try {
    const entries = [];
    const trimmed = String(userInput || '').trim();
    if (trimmed) {
      entries.push({ role: 'user', text: trimmed, timestamp: Date.now() });
    }
    entries.push({
      role: 'dj',
      text: r.result.say || '',
      timestamp: Date.now(),
      ...(dedupedTracks.length ? { picks: dedupedTracks } : {}),
    });
    await appendChatMessages(entries);
  } catch (e) {
    console.warn('[chat-transcript] append failed:', e.message);
  }

  json(res, 200, {
    ok: true,
    ms: Date.now() - t0,
    say: r.result.say || '',
    segue: r.result.segue || '',
    reason: r.result.reason || '',
    tracks: dedupedTracks,
  });
}

/** 名字归一化用于去重比对：去除空白、繁简差异忽略、转小写、去标点 */
function normForBan(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

// =========================================================================
// /api/chat/transcript —— 当日聊天记录（重启 / 刷新恢复 ChatRoom）
// =========================================================================

async function chatTranscriptGet(req, res) {
  try {
    const day = todayCN();
    const { messages, lastTouchedAt } = await readChatTranscript(day);
    json(res, 200, { ok: true, day, messages, lastTouchedAt });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
}

// =========================================================================
// /api/audio?id=xxx —— 流式音频代理
// =========================================================================
//
// 为啥要代理：
//   - NCM 直链是 http://m701.music.126.net/...，浏览器里 audio 元素直拉
//     有时被反爬挡，且 https 主页拉 http 资源会报 mixed content。
//   - 包一层我们能控制 Referer / UA，对前端是同源资源。
// =========================================================================

async function audio(req, res, url) {
  const id = Number(url.searchParams.get('id'));
  if (!Number.isFinite(id) || id <= 0) {
    return json(res, 400, { error: 'id required' });
  }

  const u = await songUrl(id);
  if (!u || !u.url) {
    return json(res, 404, { error: 'no playable url for this id', detail: u });
  }

  // 透传 Range，让 audio 元素能 seek
  const upstreamHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Safari/537.36',
    Referer: 'https://music.163.com/',
  };
  if (req.headers.range) upstreamHeaders.Range = req.headers.range;

  const upstream = await fetch(u.url, { headers: upstreamHeaders });

  // 转头几个有意义的字段
  const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
  for (const h of passthrough) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('cache-control', 'private, max-age=300');
  res.statusCode = upstream.status;

  if (!upstream.body) return res.end();

  // 把 fetch 的 ReadableStream 喂给 Node res
  const reader = upstream.body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!res.write(Buffer.from(value))) {
      await new Promise((r) => res.once('drain', r));
    }
  }
  res.end();
}

// =========================================================================
// /api/feishu/callback —— OAuth 回调
// =========================================================================

async function feishuCallback(req, res, url) {
  const code = url.searchParams.get('code');
  const errOauth = url.searchParams.get('error');
  if (errOauth) {
    return htmlResp(res, 400, oauthResultHtml({ ok: false, message: `飞书拒绝授权：${errOauth}` }));
  }
  if (!code) {
    return htmlResp(res, 400, oauthResultHtml({ ok: false, message: '回调缺 code 参数' }));
  }
  try {
    const t = await exchangeCode(code);
    console.log('[feishu] ✓ 授权完成 user=%s, token expires at %s', t.name, new Date(t.expires_at).toISOString());
    return htmlResp(
      res,
      200,
      oauthResultHtml({
        ok: true,
        message: `已为 ${t.name} 授权完成`,
        sub: '可以关掉这个标签了，回到终端会自动收到通知。',
      }),
    );
  } catch (err) {
    console.error('[feishu] callback error:', err);
    return htmlResp(res, 500, oauthResultHtml({ ok: false, message: err.message }));
  }
}

function oauthResultHtml({ ok, message, sub = '' }) {
  const color = ok ? '#5eead4' : '#fb7185';
  const icon = ok ? '✓' : '×';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Claudio · 飞书授权</title>
<style>
  body{background:#0a0e0d;color:#e6ece8;font-family:ui-monospace,Menlo,Consolas,monospace;
    display:grid;place-items:center;min-height:100vh;margin:0;padding:32px;}
  .card{max-width:520px;border:1px solid #1f2629;border-radius:16px;padding:40px;background:#11161a;
    text-align:center;}
  .icon{color:${color};font-size:48px;line-height:1;margin-bottom:16px;}
  h1{color:${color};margin:0 0 12px;font-size:18px;letter-spacing:.2em;font-weight:normal;}
  p{color:#8a9794;line-height:1.6;margin:8px 0;}
  .sub{color:#54605d;font-size:12px;margin-top:24px;}
</style></head><body><div class="card">
<div class="icon">${icon}</div>
<h1>CLAUDIO · 飞书</h1>
<p>${escapeHtml(message)}</p>
${sub ? `<p class="sub">${escapeHtml(sub)}</p>` : ''}
</div></body></html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function htmlResp(res, status, html) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(html);
}

// =========================================================================
// /api/schedule/today（重排已下沉到 CLI: claudio start --regen）
// =========================================================================

async function scheduleToday(req, res) {
  const cached = await readScheduleToday();
  // 缓存里已经是详单（meta.generated_full=true）就直接返；只有骨架就补齐
  if (cached?.meta?.generated_full) {
    return json(res, 200, { ok: true, cached: true, ...cached });
  }
  try {
    const out = await buildScheduleFull();
    json(res, 200, { ok: true, cached: false, ...out });
  } catch (err) {
    // 详单失败兜底回骨架，至少前端能看到时段
    try {
      const fallback = cached || (await buildSchedule());
      json(res, 200, { ok: true, cached: false, fallback: true, ...fallback });
    } catch (e2) {
      json(res, 500, { ok: false, error: err.message + ' / ' + e2.message });
    }
  }
}

/**
 * POST /api/schedule/segment/:idx —— 单独重生成第 idx 时段
 * 返回 { ok, schedule, status, regenerated, error? }
 */
async function scheduleSegmentRebuild(req, res, url) {
  const idx = Number(url.searchParams.get('idx'));
  if (!Number.isFinite(idx) || idx < 0) {
    return json(res, 400, { ok: false, error: 'valid idx required (?idx=0)' });
  }
  try {
    const result = await rebuildSegment(idx);
    if (!result.ok) {
      return json(res, 400, result);
    }
    json(res, 200, { ok: true, ...result });
  } catch (err) {
    console.warn('[schedule] segment rebuild failed:', err.message);
    json(res, 500, { ok: false, error: err.message });
  }
}

// =========================================================================
// /api/segue —— 段过场口播（P3）
// =========================================================================
//
// 前端 useSegueWatcher 在跨段时调；输入 from/to 段元数据 + 可选 lastTrack/firstTrack。
// 返回 { say: string }。失败时返回兜底 say。
// =========================================================================

async function segue(req, res) {
  try {
    const body = await readJson(req);
    const { from, to, lastTrack, firstTrack } = body || {};
    if (!to?.title) return json(res, 400, { ok: false, error: 'missing to.title' });
    const { think: segueThink } = await import('./segue.js');
    const t0 = Date.now();
    const out = await segueThink({ from, to, lastTrack, firstTrack });
    const ms = Date.now() - t0;
    json(res, 200, { ok: true, ms, ...out });
  } catch (err) {
    console.warn('[segue] failed:', err.message);
    json(res, 200, {
      ok: true,
      fallback: true,
      say: '换个气氛，下一段来了。',
      error: err.message,
    });
  }
}

// =========================================================================
// /api/slot-open · 段开场长稿（P5 · 2.1）
// =========================================================================
//
// 入参：{ segment, firstTrack, isOpening?, weather?, prevSegment?, prevTrack? }
// 出参：{ ok, say, ms, fallback? }
//
// 跟 /api/segue 的差异：
//   - segue 是「过桥」，≤30 字
//   - slot-open 是「开场」，80~140 字，带时间感、推第一首歌、过桥到播放
//
// 失败时**总是**返回 200 + fallback say，前端永远拿得到能念的字（语义跟 segue 一致）
// =========================================================================
async function slotOpen(req, res) {
  let body = {};
  try {
    body = await readJson(req);
  } catch (err) {
    return json(res, 400, { ok: false, error: 'invalid JSON body' });
  }
  const { segment, firstTrack } = body || {};
  if (!segment?.title) {
    return json(res, 400, { ok: false, error: 'missing segment.title' });
  }
  if (!firstTrack?.name) {
    return json(res, 400, { ok: false, error: 'missing firstTrack.name' });
  }

  // 幂等：已播报过的段直接返回（用 time+slot 组合避免同名 slot 误判）
  if (segment.slot && segment.time && await checkScheduleSegmentOpened(segment.time, segment.slot)) {
    return json(res, 200, { ok: true, say: '', alreadyOpened: true });
  }

  try {
    const { loadStaticContext, tasteSummary } = await import('./context.js');
    const { taste } = await loadStaticContext().catch(() => ({ taste: '' }));
    const tasteSnippet = tasteSummary(taste);

    let weather = body.weather;
    if (!weather) {
      const { today: weatherToday } = await import('./adapters/weather.js');
      weather = await weatherToday().catch(() => null);
    }

    const { think: slotOpenThink } = await import('./slot-open.js');
    const t0 = Date.now();
    const out = await slotOpenThink({ ...body, weather, tasteSnippet });
    const ms = Date.now() - t0;
    const say = out.say || '';
    if (say.trim()) {
      try {
        await appendChatMessages([
          {
            role: 'dj',
            text: say,
            timestamp: Date.now(),
            meta: { source: 'slot-open', isOpening: !!body.isOpening, slot: segment.slot || '', time: segment.time || '' },
          },
        ]);
      } catch (e) {
        console.warn('[chat-transcript] slot-open append failed:', e.message);
      }
    }
    // 标记段已播报
    if (segment.slot && segment.time) await markScheduleSegmentOpened(segment.time, segment.slot);
    json(res, 200, { ok: true, ms, ...out });
  } catch (err) {
    console.warn('[slot-open] failed:', err.message);
    const fallbackSay = `${segment.time || ''} ${segment.title}，先放着听。`;
    if (fallbackSay.trim()) {
      try {
        await appendChatMessages([
          {
            role: 'dj',
            text: fallbackSay.trim(),
            timestamp: Date.now(),
            meta: { source: 'slot-open', fallback: true, slot: segment.slot || '', time: segment.time || '' },
          },
        ]);
      } catch (e) {
        console.warn('[chat-transcript] slot-open fallback append failed:', e.message);
      }
    }
    // fallback 不标记 opened——LLM 未成功，下次可重试
    json(res, 200, {
      ok: true,
      fallback: true,
      say: fallbackSay,
      error: err.message,
    });
  }
}

// =========================================================================
// /api/track-intro · 段内歌曲报幕
// =========================================================================
//
// 入参：{ track, segment, highlightAngle?, weather?, tasteSnippet? }
// 出参：{ ok, say, angle, ms, fallback? }
//
// 跟 /api/slot-open 的差异：
//   - slot-open 是「段开场」：80~140 字，时间 + 段意图 + 第一首歌
//   - track-intro 是「歌报幕」：50~100 字，围绕一首歌 + 自选角度
//
// 失败时**总是**返回 200 + fallback say
// =========================================================================
async function trackIntro(req, res) {
  let body = {};
  try {
    body = await readJson(req);
  } catch (err) {
    return json(res, 400, { ok: false, error: 'invalid JSON body' });
  }
  const { track } = body || {};
  if (!track?.name) {
    return json(res, 400, { ok: false, error: 'missing track.name' });
  }

  try {
    const { loadStaticContext, tasteSummary } = await import('./context.js');
    const { taste } = await loadStaticContext().catch(() => ({ taste: '' }));
    const tasteSnippet = tasteSummary(taste);

    let weather = body.weather;
    if (!weather) {
      const { today: weatherToday } = await import('./adapters/weather.js');
      weather = await weatherToday().catch(() => null);
    }

    const { think: trackIntroThink } = await import('./track-intro.js');
    const t0 = Date.now();
    const out = await trackIntroThink({ ...body, weather, tasteSnippet });
    const ms = Date.now() - t0;
    const say = out.say || '';

    // 二次检查：并发请求可能已由另一个 handler 标记为 announced
    const alreadyAnnounced = body.track?.id
      ? await checkScheduleTrackAnnounced(Number(body.track.id))
      : false;

    if (!alreadyAnnounced) {
      if (say.trim()) {
        try {
          await appendChatMessages([
            {
              role: 'dj',
              text: say,
              timestamp: Date.now(),
              meta: { source: 'track-intro', trackId: String(body.track?.id || '') },
            },
          ]);
        } catch (e) {
          console.warn('[chat-transcript] track-intro append failed:', e.message);
        }
      }
      // 持久化 announced 到 schedule JSON
      if (body.track?.id) {
        try {
          await markScheduleTrackAnnounced(Number(body.track.id));
        } catch (e) {
          console.warn('[track-intro] mark announced in schedule failed:', e.message);
        }
      }
    }
    json(res, 200, { ok: true, ms, ...out });
  } catch (err) {
    console.warn('[track-intro] failed:', err.message);
    const fallbackSay = `${track.artist ? track.artist + '的' : ''}《${track.name || '这首歌'}》。`;

    // fallback 路径也做 announced 检查
    const alreadyAnnounced = track?.id
      ? await checkScheduleTrackAnnounced(Number(track.id))
      : false;

    if (!alreadyAnnounced) {
      if (fallbackSay.trim()) {
        try {
          await appendChatMessages([
            {
              role: 'dj',
              text: fallbackSay.trim(),
              timestamp: Date.now(),
              meta: { source: 'track-intro', fallback: true, trackId: String(track.id || '') },
            },
        ]);
      } catch (e) {
        console.warn('[chat-transcript] track-intro fallback append failed:', e.message);
      }
    }
    // fallback 也持久化（用户听到了保底报幕也算报幕过）
    if (track?.id) {
      try {
        await markScheduleTrackAnnounced(Number(track.id));
      } catch (e) {
        console.warn('[track-intro] mark announced (fallback) in schedule failed:', e.message);
      }
    }
    } // if (!alreadyAnnounced)
    json(res, 200, {
      ok: true,
      fallback: true,
      say: fallbackSay,
      angle: body.highlightAngle || 'song',
      error: err.message,
    });
  }
}

/**
 * 在今日 schedule JSON 中标记某首歌 announced = true
 */
async function markScheduleTrackAnnounced(trackId) {
  const { todayCN } = await import('./lib/chat-transcript.js');
  const day = todayCN();
  const path = resolve(__dirname, '..', 'data', `schedule-${day}.json`);
  if (!existsSync(path)) return;
  try {
    const raw = await readFile(path, 'utf-8');
    const data = JSON.parse(raw);
    let found = false;
    for (const seg of data.schedule || []) {
      for (const t of seg.tracks || []) {
        if (t.id === trackId) {
          t.announced = true;
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (found) {
      await writeFile(path, JSON.stringify(data, null, 2));
    }
  } catch (err) {
    console.warn('[track-intro] markScheduleTrackAnnounced write failed:', err.message);
  }
}

/**
 * 检查今日 schedule JSON 中某首歌是否已标记 announced
 */
async function checkScheduleTrackAnnounced(trackId) {
  const { todayCN } = await import('./lib/chat-transcript.js');
  const day = todayCN();
  const path = resolve(__dirname, '..', 'data', `schedule-${day}.json`);
  if (!existsSync(path)) return false;
  try {
    const raw = await readFile(path, 'utf-8');
    const data = JSON.parse(raw);
    for (const seg of data.schedule || []) {
      for (const t of seg.tracks || []) {
        if (t.id === trackId && t.announced) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 在今日 schedule JSON 中标记某个段 opened = true（按 time+slot 精确匹配）
 */
async function markScheduleSegmentOpened(time, slot) {
  const day = todayCN();
  const path = resolve(__dirname, '..', 'data', `schedule-${day}.json`);
  if (!existsSync(path)) return;
  try {
    const raw = await readFile(path, 'utf-8');
    const data = JSON.parse(raw);
    let found = false;
    for (const seg of data.schedule || []) {
      if (seg.time === time && seg.slot === slot) {
        seg.opened = true;
        found = true;
        break;
      }
    }
    if (found) {
      await writeFile(path, JSON.stringify(data, null, 2));
    }
  } catch (err) {
    console.warn('[slot-open] markScheduleSegmentOpened write failed:', err.message);
  }
}

/**
 * 检查今日 schedule JSON 中某个段是否已标记 opened（按 time+slot 精确匹配）
 */
async function checkScheduleSegmentOpened(time, slot) {
  const day = todayCN();
  const path = resolve(__dirname, '..', 'data', `schedule-${day}.json`);
  if (!existsSync(path)) return false;
  try {
    const raw = await readFile(path, 'utf-8');
    const data = JSON.parse(raw);
    for (const seg of data.schedule || []) {
      if (seg.time === time && seg.slot === slot && seg.opened) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// =========================================================================
// /api/schedule/progress —— 重启恢复（P4 启发式 R）
// =========================================================================
//
// 数据：data/schedule-progress-YYYY-MM-DD.json
//   {
//     playedIds:   number[],    // 已播 mainQueue 里的 trackId（只记 main）
//     currentSlotIdx: number,   // 当前段下标（写入瞬间）
//     lastTouchedAt: number,    // ms epoch
//   }
//
// 前端 onEnded 时 POST 一次（增量，server 这边内部去重 merge）；
// SessionStarter 启动时 GET 一次，按"启动时刻 vs 段进度"算重头/续播。
//
// 文件按当天滚动；昨天的文件不会被读到。
// =========================================================================

function progressFilePath() {
  const day = todayCN();
  return resolve(__dirname, '..', 'data', `schedule-progress-${day}.json`);
}

async function scheduleProgressGet(req, res) {
  const path = progressFilePath();
  if (!existsSync(path)) return json(res, 200, { ok: true, empty: true });
  try {
    const txt = await readFile(path, 'utf-8');
    const j = JSON.parse(txt);
    json(res, 200, { ok: true, ...j });
  } catch (err) {
    json(res, 200, { ok: true, empty: true, error: err.message });
  }
}

async function scheduleProgressPost(req, res) {
  try {
    const body = await readJson(req);
    const path = progressFilePath();
    let cur = { playedIds: [], currentSlotIdx: -1, lastTouchedAt: 0 };
    if (existsSync(path)) {
      try {
        cur = JSON.parse(await readFile(path, 'utf-8'));
      } catch {
        // 损坏就重建
      }
    }
    // 合并 playedIds（去重）
    const setIds = new Set(cur.playedIds || []);
    for (const id of body.playedIds || []) {
      if (Number.isFinite(id)) setIds.add(Number(id));
    }
    const next = {
      playedIds: [...setIds],
      currentSlotIdx:
        typeof body.currentSlotIdx === 'number' ? body.currentSlotIdx : cur.currentSlotIdx,
      lastTouchedAt: Date.now(),
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(next, null, 2));
    json(res, 200, { ok: true, saved: next.playedIds.length });
  } catch (err) {
    json(res, 500, { ok: false, error: err.message });
  }
}

// =========================================================================
// /api/enrich · 预热单首歌的"信息卡"
// =========================================================================
//
// 前端切歌时（cursor change）顺手 POST 一发，server 内部并发拉 7 个 weapi
// 接口、合成 dossier、按 trackId 缓存 24h。
// 后续 /api/chat 命中时直接读 cache，0 延迟把 dossier 塞进 prompt。
//
// 入参：{ id: number }   出参：{ ok, ms, from: 'cache'|'fresh', has: { detail, lyric, ... } }
// =========================================================================

// =========================================================================
// /api/_shutdown · 让正在跑的 server 优雅退出
// =========================================================================
//
// 只接受 loopback (127.0.0.1 / ::1) 来源，避免外部触发。
// 处理流程：
//   1. 立刻回 200 ok（让 CLI 知道收到了）
//   2. 回完之后异步 emit('claudio:shutdown')；server/index.js 监听后
//      server.close() + process.exit(0)
//
// 设计成"先回响应再退出"是因为：如果先 close server 再 res.end，
// CLI 会拿到 ECONNRESET 而不是 200，看不出是优雅退出还是网络错。
// =========================================================================

/**
 * /api/_reset_session · 主动断 Responses API 多轮会话链
 * 用于：用户/DJ 想换话题、调试时不想接前一条链。
 */
async function resetSession(req, res) {
  const { reset, snapshot } = await import('./lib/responses-session.js');
  const before = snapshot();
  reset('manual');
  const after = snapshot();
  json(res, 200, { ok: true, before, after });
}

// =========================================================================
// /api/tts —— 豆包大模型语音合成
// =========================================================================
//
// 入参：{ text: string, speedRatio?: number }
// 出参：mp3 音频二进制（Content-Type: audio/mpeg）
// 失败返回 JSON { ok: false, error: string }
// =========================================================================

async function tts(req, res) {
  if (!doubaoConfigured()) {
    return json(res, 200, { ok: false, error: 'doubao-tts not configured' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    return json(res, 400, { ok: false, error: 'invalid JSON body' });
  }
  const text = String(body?.text || '').trim();
  if (!text) {
    return json(res, 400, { ok: false, error: 'text required' });
  }
  const speedRatio = Number(body?.speedRatio) || 1.0;
  const emotion = String(body?.emotion || '').trim() || undefined;

  const cached = await ttsTryGet(text, speedRatio, emotion);
  if (cached) {
    res.setHeader('content-type', 'audio/mpeg');
    res.setHeader('content-length', cached.length);
    res.setHeader('cache-control', 'private, max-age=300');
    res.setHeader('x-tts-cache', 'hit');
    res.statusCode = 200;
    res.end(cached);
    return;
  }

  try {
    const t0 = Date.now();
    const audioBuf = await doubaoSynthesize(text, { speedRatio, emotion, encoding: 'mp3' });
    const ms = Date.now() - t0;
    console.log('[tts]', `len=${text.length}`, `ms=${ms}`, `bytes=${audioBuf.length}`);
    await ttsSave(text, speedRatio, emotion, audioBuf);
    res.setHeader('content-type', 'audio/mpeg');
    res.setHeader('content-length', audioBuf.length);
    res.setHeader('cache-control', 'private, max-age=300');
    res.setHeader('x-tts-ms', ms);
    res.setHeader('x-tts-cache', 'miss');
    res.statusCode = 200;
    res.end(audioBuf);
  } catch (err) {
    console.warn('[tts] failed:', err.message);
    json(res, 200, { ok: false, error: err.message });
  }
}

async function shutdown(req, res) {
  const ra = req.socket.remoteAddress || '';
  const isLoopback =
    ra === '127.0.0.1' ||
    ra === '::1' ||
    ra === '::ffff:127.0.0.1' ||
    ra === 'localhost';
  if (!isLoopback) {
    return json(res, 403, { error: 'shutdown only accepted from loopback', remote: ra });
  }
  const pid = process.pid;
  console.log(`[shutdown] received from ${ra}, pid=${pid} will exit shortly`);
  json(res, 200, { ok: true, pid, msg: 'shutting down' });
  // 给 res.end 一点点时间把字节写出去，再 emit 触发关闭
  setTimeout(() => process.emit('claudio:shutdown'), 50);
}

async function enrich(req, res) {
  const t0 = Date.now();
  const body = await readJson(req);
  const id = Number(body?.id);
  if (!Number.isFinite(id) || id <= 0) {
    return json(res, 400, { error: 'id required' });
  }
  try {
    const data = await songEnrichment(id);
    const has = {
      detail: !!data?.detail,
      lyric: !!data?.lyric,
      album: !!data?.album,
      artist: !!data?.artist,
      wiki: !!data?.wiki,
      credits: !!data?.credits,
      hotComments: Array.isArray(data?.hotComments) && data.hotComments.length > 0,
    };
    console.log(
      '[enrich]',
      `id=${id}`,
      `from=${data?._from || 'unknown'}`,
      `ms=${Date.now() - t0}`,
      'has=' + Object.entries(has).filter(([, v]) => v).map(([k]) => k).join(','),
    );
    return json(res, 200, { ok: true, ms: Date.now() - t0, from: data?._from || 'unknown', has });
  } catch (err) {
    return json(res, 500, { ok: false, error: err.message });
  }
}

// =========================================================================
// 静态文件（pwa/）
// =========================================================================

async function staticFile(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // 防御 path traversal
  rel = posix.normalize(rel);
  if (rel.includes('..') || rel.includes('\0')) return json(res, 400, { error: 'bad path' });

  const filePath = resolve(PWA_DIR, '.' + rel);
  // 二次确认仍在 pwa/dist 内
  if (!normalize(filePath + sep).startsWith(normalize(PWA_DIR + sep))) {
    return json(res, 400, { error: 'bad path' });
  }

  try {
    const s = await stat(filePath);
    if (!s.isFile()) throw new Error('not a file');
    const data = await readFile(filePath);
    res.setHeader('content-type', MIME[extname(filePath)] || 'application/octet-stream');
    res.setHeader('cache-control', 'no-cache');
    res.statusCode = 200;
    res.end(data);
  } catch {
    // 给 dev 期间一个友好提示：dist 不存在的时候不要返回干巴巴的 404
    if (pathname === '/' || pathname === '/index.html') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(devLandingHtml());
      return;
    }
    json(res, 404, { error: 'not found', path: pathname });
  }
}

function devLandingHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Claudio · server</title>
<style>
  body{background:#0a0e0d;color:#e6ece8;font-family:ui-monospace,Menlo,Consolas,monospace;
    display:grid;place-items:center;min-height:100vh;margin:0;padding:32px;}
  .card{max-width:560px;border:1px solid #1f2629;border-radius:16px;padding:32px;background:#11161a;}
  h1{color:#5eead4;margin:0 0 16px;font-size:18px;letter-spacing:.2em;}
  code{color:#5eead4;}
  p{color:#8a9794;line-height:1.6;}
  .hint{color:#54605d;font-size:12px;margin-top:24px;}
</style></head><body><div class="card">
<h1>CLAUDIO · API ONLY</h1>
<p>这台 Node 服务只暴露 <code>/api/*</code>。前端构建产物在 <code>pwa/dist/</code> 还不存在。</p>
<p>本地开发：另开一个终端跑 <code>npm run dev:web</code>（或一起 <code>npm run dev</code>），然后打开
<a href="http://localhost:5173" style="color:#5eead4;">http://localhost:5173</a>。</p>
<p>或者构建一次：<code>npm run build</code>，再用 <code>npm start</code> 让本服务托管成品。</p>
<div class="hint">/api/health · /api/chat · /api/audio?id=xxx</div>
</div></body></html>`;
}

// =========================================================================
// helpers
// =========================================================================

function json(res, status, obj) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new Error('invalid JSON body');
  }
}

function defaultEnv() {
  const d = new Date();
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return { now: `${yyyy}-${mm}-${dd} ${hh}:${mi} ${wk}` };
}

// 给 server/index.js 启动时打印用
export { search as _search };
