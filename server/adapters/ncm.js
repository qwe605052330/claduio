/**
 * server/adapters/ncm.js · 网易云适配器
 *
 * 给上层提供这些能力：
 *   - search(keyword)         → 最匹配的一首 { id, name, artists, album, duration }
 *   - songUrl(id)             → 可播放的 mp3 直链 + bitrate（依赖登录态 cookie）
 *   - resolve(query)          → search + songUrl 的组合糖
 *   - dailyRecommendations()  → NCM 个性化今日 30 首（每天换一批）
 *   - similarSongs(seedId)    → 给一首种子歌拉相似歌（NCM 算法，氛围接近度高）
 *   - songEnrichment(id)      → 一首歌的"信息卡"聚合（detail+lyric+album+artist+
 *                                 wiki+credits+hotComments），按 trackId 内存缓存
 *
 * Cookie 来源（优先级从高到低）：
 *   1. 进程启动时的环境变量 NCM_COOKIE
 *   2. data/ncm-cookie.json（dump-ncm.mjs 跑完会写）
 *   3. 空 cookie（仍能搜，但 song_url 多半只能拿到试听片段或 null）
 *
 * 设计原则：所有方法在失败时返回 null（或 {error}），不抛异常，让上层决定怎么兜底。
 */

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { weapiRequest, createCookieJar } from '../lib/weapi.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COOKIE_PATH = resolve(__dirname, '../../data/ncm-cookie.json');

// =========================================================================
// Cookie 自举（懒加载、单例）
// =========================================================================

let _jar = null;
let _initPromise = null;

function getJar() {
  if (_jar) return _jar;
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    const jar = createCookieJar();
    try {
      const txt = await readFile(COOKIE_PATH, 'utf-8');
      const saved = JSON.parse(txt);
      for (const [k, v] of Object.entries(saved)) jar.set(k, v);
    } catch {
      /* 文件不存在，跳过 */
    }
    if (process.env.NCM_COOKIE) {
      jar.ingestString(process.env.NCM_COOKIE);
    }
    _jar = jar;
    return jar;
  })();
  return _initPromise;
}

/** 暴露登录态信息，主要给诊断/启动日志用 */
export async function status() {
  const jar = await getJar();
  return {
    loggedIn: jar.isLoggedIn(),
    cookieKeys: Object.keys(jar.snapshot()),
  };
}

// =========================================================================
// 搜索
// =========================================================================

/**
 * @param {string} keyword  例如 "兜圈 林宥嘉"
 * @returns {Promise<null | {
 *   id: number, name: string, artists: string[], album: string,
 *   duration: number,        // ms
 *   alternatives: Array<{ id: number, name: string, artists: string[] }>
 * }>}
 */
export async function search(keyword) {
  const k = keyword?.trim();
  if (!k) return null;
  const jar = await getJar();
  try {
    // 注意：/cloudsearch/get/web 在未登录态会被反爬挡 (code 50000005)；
    // /cloudsearch/pc 不限登录态，字段同样是 result.songs[{id,name,ar,al,dt}]。
    const res = await weapiRequest(
      '/cloudsearch/pc',
      { s: k, type: 1, limit: 5, offset: 0, total: true },
      jar,
    );
    const songs = res?.result?.songs;
    if (!Array.isArray(songs) || songs.length === 0) return null;
    const top = songs[0];
    return {
      id: top.id,
      name: top.name,
      artists: (top.ar || []).map((a) => a.name),
      album: top.al?.name || '',
      duration: top.dt || 0,
      alternatives: songs.slice(1).map((s) => ({
        id: s.id,
        name: s.name,
        artists: (s.ar || []).map((a) => a.name),
      })),
    };
  } catch (err) {
    return { _error: err.message };
  }
}

// =========================================================================
// 直链
// =========================================================================

/**
 * @param {number|number[]} id  单个或一组歌曲 id
 * @returns {Promise<null | {
 *   id: number, url: string|null, br: number, size: number, type: string,
 *   gain: number, freeTrialInfo: any | null
 * } | Array<...>>}
 *
 * 如果你账号没登录或不是会员，VIP 歌曲的 url 会是 null（只能拿试听）。
 */
export async function songUrl(id, br = 320000) {
  const ids = Array.isArray(id) ? id : [id];
  if (!ids.length) return null;
  const jar = await getJar();
  try {
    // /weapi/song/enhance/player/url/v1 是更新版（v2 也行）
    const res = await weapiRequest(
      '/song/enhance/player/url/v1',
      { ids, level: 'exhigh', encodeType: 'mp3' },
      jar,
    );
    const data = res?.data;
    if (!Array.isArray(data)) return null;
    const mapped = data.map((d) => ({
      id: d.id,
      url: d.url || null,
      br: d.br || 0,
      size: d.size || 0,
      type: d.type || '',
      gain: d.gain || 0,
      freeTrialInfo: d.freeTrialInfo || null,
    }));
    return Array.isArray(id) ? mapped : mapped[0];
  } catch (err) {
    return { _error: err.message };
  }
}

// =========================================================================
// 组合糖：从一句 query 直接到可播放的 url
// =========================================================================

/**
 * @param {string} query  豆包给的 "歌名 艺人" 形式
 * @returns {Promise<{
 *   ok: boolean,
 *   query: string,
 *   matched?: { id, name, artists, album, duration },
 *   url?: string|null,
 *   bitrate?: number,
 *   error?: string,
 *   note?: string,             // 例如 "VIP 歌曲，仅试听"
 * }>}
 */
export async function resolve_(query) {
  const q = query?.trim();
  if (!q) return { ok: false, query, error: 'empty query' };

  const m = await search(q);
  if (!m || m._error) {
    return { ok: false, query, error: m?._error || 'no result' };
  }

  const u = await songUrl(m.id);
  if (!u || u._error) {
    return {
      ok: false,
      query,
      matched: { id: m.id, name: m.name, artists: m.artists, album: m.album, duration: m.duration },
      error: u?._error || 'no url',
    };
  }

  const note = u.url
    ? null
    : u.freeTrialInfo
      ? '该曲为 VIP/付费，未登录会员只能拿试听'
      : '直链为空（可能下架）';

  return {
    ok: !!u.url,
    query: q,
    matched: { id: m.id, name: m.name, artists: m.artists, album: m.album, duration: m.duration },
    url: u.url,
    bitrate: u.br,
    note,
  };
}

// 避开 JS 关键字，导出名 resolve（与 path.resolve 不冲突，这个文件没引）
export { resolve_ as resolve };

// =========================================================================
// 每日推荐 30 首（NCM 个性化算法每天换一批）
// =========================================================================

// 内存缓存：当天 (YYYY-MM-DD) 首次调走网络，后续都用缓存。
// NCM 服务端逻辑也是每天 0 点刷一次，本地多请求一次没意义，反而费 cookie。
let _dailyCache = null; // { day: 'YYYY-MM-DD', songs: [...] }

function todayCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<Array<{
 *   id: number, name: string, artists: string[], album: string,
 *   duration: number, reason: string,
 * }>>}
 */
export async function dailyRecommendations({ force = false } = {}) {
  const day = todayCN();
  if (!force && _dailyCache && _dailyCache.day === day) return _dailyCache.songs;

  const jar = await getJar();
  if (!jar.isLoggedIn()) {
    // 未登录就算了——这是个性化接口，没 cookie 拿到的就是冷推荐
    return [];
  }

  try {
    const res = await weapiRequest('/v3/discovery/recommend/songs', {}, jar);
    const list = res?.data?.dailySongs;
    if (!Array.isArray(list) || list.length === 0) {
      console.warn('[ncm] dailyRecommendations: empty response', JSON.stringify(res).slice(0, 200));
      return [];
    }
    const songs = list.map((s) => ({
      id: s.id,
      name: s.name,
      artists: (s.ar || []).map((a) => a.name),
      album: s.al?.name || '',
      duration: s.dt || 0,
      reason: s.reason || '',
    }));
    _dailyCache = { day, songs };
    console.log(`[ncm] daily recommendations: ${songs.length} songs (${day})`);
    return songs;
  } catch (err) {
    console.warn('[ncm] dailyRecommendations error:', err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 相似歌曲：给一首种子，让 NCM 算法吐出风格/听感接近的扩散池
// ---------------------------------------------------------------------------
//
// 这是详单兜底的「氛围维度」兜底——比红心/周榜更贴段 mood，因为 NCM 的同源
// 算法本身就是按音色/编曲/受众做的相似度。和 dailyPool 的区别：
//   - dailyPool 是用户画像维度（你这个人喜欢什么）
//   - simiSong 是种子相似维度（这首歌附近有什么）
//
// 进程内按 seedId 当日缓存，避免一天打 N 次。

const _simiCache = new Map(); // key = `${day}:${seedId}` → Track[]

/**
 * @param {number} seedId
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<Array<{ id, name, artists, album, duration, reason }>>}
 */
export async function similarSongs(seedId, { limit = 10 } = {}) {
  const id = Number(seedId);
  if (!Number.isFinite(id) || id <= 0) return [];
  const day = todayCN();
  const cacheKey = `${day}:${id}`;
  if (_simiCache.has(cacheKey)) return _simiCache.get(cacheKey);

  const jar = await getJar();
  if (!jar.isLoggedIn()) {
    // simi/song 接口对未登录态会兜底返回，但字段经常空——少打就少打
    _simiCache.set(cacheKey, []);
    return [];
  }

  try {
    const res = await weapiRequest(
      '/v1/discovery/simiSong',
      { songid: id, limit, offset: 0 },
      jar,
    );
    const list = res?.songs;
    if (!Array.isArray(list) || list.length === 0) {
      _simiCache.set(cacheKey, []);
      return [];
    }
    const out = list.map((s) => ({
      id: s.id,
      name: s.name,
      artists: (s.artists || []).map((a) => a.name),
      album: s.album?.name || '',
      duration: s.duration || 0,
      reason: `simi:${id}`,
    }));
    _simiCache.set(cacheKey, out);
    return out;
  } catch (err) {
    console.warn('[ncm] similarSongs error:', err.message);
    _simiCache.set(cacheKey, []);
    return [];
  }
}

// =========================================================================
// 单首歌的"信息卡" —— 给 DJ 当聊资
// =========================================================================
//
// 目标：用户说"这首歌的鼓点真好"/"这词写得绝"/"这是哪张专辑"，DJ 能不反问、
// 顺着话头聊创作背景、词意、专辑概念、词曲编排团队。
//
// 拼一首歌的 dossier 需要并发拉 7 个 weapi 接口；每个 endpoint 都包成
// "失败返回 null" 的形态，allSettled 兜底，谁挂了谁挂，整体不爆。
// =========================================================================

/**
 * 基础元数据（name/ar/al/dt/alia/publishTime/no/cd/mark/transNames）
 */
export async function songDetail(id) {
  if (!id) return null;
  const jar = await getJar();
  try {
    // /v3/song/detail 要求 c 是 JSON 字符串数组
    const res = await weapiRequest(
      '/v3/song/detail',
      { c: JSON.stringify([{ id: Number(id) }]) },
      jar,
    );
    const s = res?.songs?.[0];
    if (!s) return null;
    return {
      id: s.id,
      name: s.name,
      alias: s.alia || [],
      transNames: s.tns || [],
      artists: (s.ar || []).map((a) => ({ id: a.id, name: a.name })),
      album: s.al ? { id: s.al.id, name: s.al.name, picUrl: s.al.picUrl } : null,
      duration: s.dt || 0,
      no: s.no || 0,
      cd: s.cd || '01',
      publishTime: s.publishTime || 0, // ms epoch
      mark: s.mark || 0,
      pop: s.pop || 0,
    };
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 歌词（原词 + 翻译 + 罗马音 + 贡献者）
 *   返回 { lyric, tlyric?, romalrc?, lyricUser?, transUser? }
 */
export async function lyric(id) {
  if (!id) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest(
      '/song/lyric',
      { id: String(id), lv: -1, kv: -1, tv: -1 },
      jar,
    );
    if (res?.uncollected) return { uncollected: true };
    if (res?.nolyric) return { nolyric: true };
    const out = {};
    if (res?.lrc?.lyric) out.lyric = res.lrc.lyric;
    if (res?.tlyric?.lyric) out.tlyric = res.tlyric.lyric;
    if (res?.romalrc?.lyric) out.romalrc = res.romalrc.lyric;
    if (res?.lyricUser?.nickname) out.lyricUser = res.lyricUser.nickname;
    if (res?.transUser?.nickname) out.transUser = res.transUser.nickname;
    return Object.keys(out).length ? out : null;
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 专辑详情（描述、出版公司、tag、type）
 */
export async function albumDetail(albumId) {
  if (!albumId) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest(
      '/v1/album/' + Number(albumId),
      { id: Number(albumId) },
      jar,
    );
    const a = res?.album;
    if (!a) return null;
    return {
      id: a.id,
      name: a.name,
      description: a.description || '',
      briefDesc: a.briefDesc || '',
      publishTime: a.publishTime || 0,
      company: a.company || '',
      type: a.type || '',
      subType: a.subType || '',
      tags: a.tags || '',
      artist: a.artist ? { id: a.artist.id, name: a.artist.name } : null,
      size: a.size || 0,
    };
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 歌手简介（briefDesc + introduction 段落）
 */
export async function artistDesc(artistId) {
  if (!artistId) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest('/artist/introduction', { id: Number(artistId) }, jar);
    return {
      briefDesc: res?.briefDesc || '',
      introduction: Array.isArray(res?.introduction)
        ? res.introduction
            .map((b) => `${b.ti ? `【${b.ti}】` : ''}${b.txt || ''}`.trim())
            .filter(Boolean)
        : [],
    };
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 歌曲百科（创作背景、灵感故事、相关推荐）—— "关于这首歌"那张页
 * 网易云这接口字段经常调整，能拿到啥就拿啥。
 */
export async function songWiki(id) {
  if (!id) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest(
      '/song/play/about/block/page',
      { songId: String(id) },
      jar,
    );
    // 不同账号/版本返回结构差异较大；统一抽出 blocks[].creatives[].uiElement.textLinks[].text
    const blocks = res?.data?.blocks || res?.blocks || [];
    if (!Array.isArray(blocks) || blocks.length === 0) return null;
    const sections = [];
    for (const b of blocks) {
      // 文本块（创作背景、专辑介绍、歌词解读……）
      const title = b?.uiElement?.subTitle?.title || b?.uiElement?.mainTitle?.title || '';
      const creatives = b?.creatives || [];
      const paragraphs = [];
      for (const c of creatives) {
        const t = c?.uiElement?.mainTitle?.title || c?.uiElement?.textLinks?.map((x) => x.text).join('') || '';
        if (t && t.length > 8) paragraphs.push(t);
      }
      if (paragraphs.length) sections.push({ title, paragraphs });
    }
    return sections.length ? { sections } : null;
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 创作团队（词作 / 曲作 / 编曲 / 制作 / 混音 / 母带 / OP / SP）
 *   返回 { groups: [{ role, names: [] }] }
 */
export async function songCredits(id) {
  if (!id) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest('/song/play/about/block/page', { songId: String(id) }, jar);
    const blocks = res?.data?.blocks || res?.blocks || [];
    // 该接口里常含一个 "songMakerInfo" 的 block，creatives 列出制作人员
    for (const b of blocks) {
      const code = b?.code || b?.blockCode;
      if (code !== 'songMakerInfo' && !/credit|maker/i.test(String(code))) continue;
      const groups = [];
      for (const c of b?.creatives || []) {
        const role = c?.uiElement?.subTitle?.title || c?.uiElement?.mainTitle?.title || '';
        const names = (c?.resources || c?.uiElement?.textLinks || [])
          .map((x) => x.text || x.name || x.resourceTitle)
          .filter(Boolean);
        if (role && names.length) groups.push({ role, names });
      }
      if (groups.length) return { groups };
    }
    return null;
  } catch (err) {
    return { _error: err.message };
  }
}

/**
 * 热评（前 N 条），content 截断
 */
export async function hotComments(id, limit = 5) {
  if (!id) return null;
  const jar = await getJar();
  try {
    const res = await weapiRequest(
      '/v1/resource/hotcomments/R_SO_4_' + Number(id),
      { rid: 'R_SO_4_' + Number(id), limit, offset: 0, beforeTime: 0 },
      jar,
    );
    const list = res?.hotComments || [];
    return list.slice(0, limit).map((c) => ({
      user: c?.user?.nickname || '匿名',
      content: (c?.content || '').replace(/\s+/g, ' ').trim(),
      likedCount: c?.likedCount || 0,
    }));
  } catch (err) {
    return { _error: err.message };
  }
}

// -------------------------------------------------------------------------
// songEnrichment：把上面 7 个原子能力打包成一份 dossier
// -------------------------------------------------------------------------

const ENRICH_CACHE = new Map(); // id -> { ts, data }
const ENRICH_TTL_MS = 24 * 3600 * 1000; // 一首歌的元数据一天内基本不变
const ENRICH_MAX = 200; // 简易 LRU 上限，避免长时间运行内存膨胀

function cacheGet(id) {
  const hit = ENRICH_CACHE.get(id);
  if (!hit) return null;
  if (Date.now() - hit.ts > ENRICH_TTL_MS) {
    ENRICH_CACHE.delete(id);
    return null;
  }
  // touch（move to tail）
  ENRICH_CACHE.delete(id);
  ENRICH_CACHE.set(id, hit);
  return hit.data;
}

function cachePut(id, data) {
  ENRICH_CACHE.set(id, { ts: Date.now(), data });
  if (ENRICH_CACHE.size > ENRICH_MAX) {
    // 删最旧的
    const firstKey = ENRICH_CACHE.keys().next().value;
    if (firstKey != null) ENRICH_CACHE.delete(firstKey);
  }
}

/**
 * @param {number|string} id
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{
 *   id: number,
 *   detail?: object | null,
 *   album?: object | null,
 *   artist?: object | null,
 *   lyric?: object | null,
 *   wiki?: object | null,
 *   credits?: object | null,
 *   hotComments?: object[] | null,
 *   _ms?: number,
 *   _from?: 'cache'|'fresh',
 * }>}
 */
export async function songEnrichment(id, { force = false } = {}) {
  const sid = Number(id);
  if (!Number.isFinite(sid) || sid <= 0) return null;
  if (!force) {
    const c = cacheGet(sid);
    if (c) return { ...c, _from: 'cache' };
  }

  const t0 = Date.now();
  const detail = await songDetail(sid);
  const albumId = detail?.album?.id;
  const artistId = detail?.artists?.[0]?.id;

  // 后续 6 个并发；任意失败不影响其余
  const [lyr, alb, art, wiki, credits, hot] = await Promise.allSettled([
    lyric(sid),
    albumId ? albumDetail(albumId) : Promise.resolve(null),
    artistId ? artistDesc(artistId) : Promise.resolve(null),
    songWiki(sid),
    songCredits(sid),
    hotComments(sid, 5),
  ]).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : null)));

  const data = {
    id: sid,
    detail: detail && !detail._error ? detail : null,
    album: alb && !alb._error ? alb : null,
    artist: art && !art._error ? art : null,
    lyric: lyr && !lyr._error ? lyr : null,
    wiki: wiki && !wiki._error ? wiki : null,
    credits: credits && !credits._error ? credits : null,
    hotComments: Array.isArray(hot) ? hot : null,
    _ms: Date.now() - t0,
  };
  cachePut(sid, data);
  return { ...data, _from: 'fresh' };
}

/** 仅查 cache，不发请求；用于 /api/chat 内联读 dossier 而不阻塞 */
export function songEnrichmentFromCache(id) {
  const sid = Number(id);
  if (!Number.isFinite(sid) || sid <= 0) return null;
  return cacheGet(sid);
}

/** 调试/统计 */
export function enrichCacheStats() {
  return { size: ENRICH_CACHE.size, max: ENRICH_MAX, ttlMs: ENRICH_TTL_MS };
}
