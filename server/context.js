/**
 * server/context.js · prompt 组装
 * 空候选池文案已补提示：NCM搜索不受候选池影响，用户点名歌曲时直接拼query。
 *
 * MVP 版本：粘起 ① 系统提示词 + ② 用户语料 + ③ 环境 + ⑤ 用户输入 + ⑥ 触发原因
 * 暂未接 ④ 已检索记忆（state.db），等 Step 6 再补。
 *
 * 参见 docs/SPEC.md 第 5 节。
 */

import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailyRecommendations } from './adapters/ncm.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const PERSONA_PATH = resolve(ROOT, 'server/prompts/dj-persona.md');
const TASTE_PATH = resolve(ROOT, 'user/taste.md');

// 轻量 mtime 缓存：文件没动就用缓存，动了就重读。
// 不引 chokidar 也能拿到 dj-persona.md / taste.md 的"准热更新"。
let cache = null;

async function readWithMtime(path) {
  const [content, st] = await Promise.all([readFile(path, 'utf-8'), stat(path)]);
  return { content, mtime: st.mtimeMs };
}

export async function loadStaticContext() {
  if (cache) {
    const [pSt, tSt] = await Promise.all([stat(PERSONA_PATH), stat(TASTE_PATH)]);
    if (pSt.mtimeMs === cache.personaMtime && tSt.mtimeMs === cache.tasteMtime) {
      return { persona: cache.persona, taste: cache.taste };
    }
    console.log('[context] static md changed, reloading');
  }
  const [p, t] = await Promise.all([readWithMtime(PERSONA_PATH), readWithMtime(TASTE_PATH)]);
  cache = {
    persona: p.content,
    taste: t.content,
    personaMtime: p.mtime,
    tasteMtime: t.mtime,
  };
  return { persona: cache.persona, taste: cache.taste };
}

/** 让测试脚本能强制刷新缓存 */
export function invalidateContextCache() {
  cache = null;
}

/**
 * 从 taste.md 全文里抽一份"段级 prompt 用的摘要"。
 *
 * 切法：从开头取到 `### 第二层` 之前——这一段含「我是谁」「数据画像速读」
 * 「三层底色 · 第一层 华语男声 R&B」三块最重的判型信号。token 大约 700。
 *
 * 注意：JS 的 \b 是 ASCII-only，对中文不当作词边界，所以 marker 不能用 \b。
 * Fallback：若 marker 不在（taste.md 被人手大改过），直接取前 38 行。
 */
export function tasteSummary(taste) {
  if (typeof taste !== 'string' || !taste.trim()) return '';
  const marker = /^### 第二层/m;
  const m = marker.exec(taste);
  const sliced = m ? taste.slice(0, m.index) : taste.split('\n').slice(0, 38).join('\n');
  return sliced.trim();
}

/**
 * 比 tasteSummary 更瘦的版本，专给"段级 LLM 选曲"用。
 *
 * 切法：拼三段——「我是谁」+「数据画像速读」+「我不希望你给我的东西」。
 *   - 跳过冗长的「三层底色」叙述（具体歌名列表对**段级选歌**冗余，模型只
 *     需要「标签级」信号；详细歌单已经由「数据画像速读」的 top 16 给到了）。
 *   - 但保留禁忌清单——它对 mood 不匹配时的"硬过滤"很关键。
 *
 * token 约 ~700~900（视 taste.md 长度）；比 tasteSummary 省约 600 tokens / 段。
 *
 * Fallback：三段 marker 都没命中 → 退化到 tasteSummary。
 */
export function tasteSnippetMini(taste) {
  if (typeof taste !== 'string' || !taste.trim()) return '';
  const sections = [];
  // 「## 我是谁」段
  const m1 = /^(## 我是谁\b[^\n]*\n[\s\S]*?)(?=^## )/m.exec(taste);
  if (m1) sections.push(m1[1].trim());
  // 「## 数据画像速读」段
  const m2 = /^(## 数据画像速读[^\n]*\n[\s\S]*?)(?=^## )/m.exec(taste);
  if (m2) sections.push(m2[1].trim());
  // 「## 我不希望你给我的东西」段（禁忌清单）—— 用 ## 或 --- 截断
  const m3 = /^(## 我不希望你给我的东西[^\n]*\n[\s\S]*?)(?=^## |^---\s*$)/m.exec(taste);
  if (m3) sections.push(m3[1].trim());
  if (sections.length === 0) return tasteSummary(taste);
  return sections.join('\n\n---\n\n');
}

/**
 * 渲染"此刻在播这首歌"的资料卡。
 *
 * 设计原则：
 *   1. 用户口头说"这首/它/这歌"时，brain 应该默认指这块内容，不要再反问。
 *   2. 总 token 预算 ≤ 800，控制在：detail 1 行、专辑 2 行、歌手 2 行、
 *      创作团队 1 行、wiki 摘要 ≤ 300 字、歌词截前 24 行（含副歌大概率）、
 *      热评 3 条 × ≤ 50 字。
 *   3. 没有 enrichment 时只输出"基础卡"也够 brain 知道在播啥。
 */
function renderNowPlaying(currentTrack, enrichment) {
  if (!currentTrack && !enrichment) return '';

  const lines = [];
  lines.push('## ③a 此刻在播');
  lines.push('');

  // 基础卡：永远输出。enrichment.detail 优先（更准），否则用前端传上来的 currentTrack
  const d = enrichment?.detail;
  const baseName = d?.name || currentTrack?.name || '';
  const baseArtists = d?.artists?.map((a) => a.name).join(' / ') || currentTrack?.artist || '';
  const baseAlbum = d?.album?.name || enrichment?.album?.name || currentTrack?.album || '';
  const baseId = d?.id || currentTrack?.id || '';
  const aliasNote = d?.alias?.length ? `（别名：${d.alias.join('、')}）` : '';
  const yearNote = d?.publishTime
    ? `${new Date(d.publishTime).getFullYear()} 年`
    : enrichment?.album?.publishTime
      ? `${new Date(enrichment.album.publishTime).getFullYear()} 年`
      : '';

  lines.push(`- **曲目**：《${baseName}》— ${baseArtists}${aliasNote}`);
  if (baseAlbum) lines.push(`- **专辑**：${baseAlbum}${yearNote ? '（' + yearNote + '）' : ''}`);
  if (baseId) lines.push(`- **NCM songId**：${baseId}`);

  // 创作团队
  if (enrichment?.credits?.groups?.length) {
    const cred = enrichment.credits.groups
      .slice(0, 6)
      .map((g) => `${g.role}: ${g.names.slice(0, 2).join('/')}`)
      .join(' · ');
    lines.push(`- **创作团队**：${cred}`);
  }

  // 专辑介绍（截 200 字）
  if (enrichment?.album?.description) {
    const desc = truncateCJK(enrichment.album.description.replace(/\s+/g, ' '), 200);
    if (desc) lines.push(`- **专辑介绍**：${desc}`);
  }

  // 歌手介绍：briefDesc 优先，否则 introduction 第一段
  if (enrichment?.artist) {
    const a = enrichment.artist;
    const txt =
      a.briefDesc || (Array.isArray(a.introduction) ? a.introduction[0] : '') || '';
    const slim = truncateCJK(txt.replace(/\s+/g, ' '), 200);
    if (slim) lines.push(`- **歌手简介**：${slim}`);
  }

  // 歌曲百科 / 创作背景
  if (enrichment?.wiki?.sections?.length) {
    const wikiTxt = enrichment.wiki.sections
      .flatMap((s) => s.paragraphs)
      .join(' ')
      .replace(/\s+/g, ' ');
    const slim = truncateCJK(wikiTxt, 300);
    if (slim) lines.push(`- **创作背景 / 百科**：${slim}`);
  }

  // 歌词（截前 24 行，去掉时间戳）
  if (enrichment?.lyric?.lyric) {
    const cleaned = stripLrcTimestamps(enrichment.lyric.lyric);
    const head = cleaned.split('\n').filter(Boolean).slice(0, 24).join(' / ');
    if (head) {
      lines.push('- **歌词节选**（前 24 行 / 完整词在内部）：');
      lines.push('  > ' + truncateCJK(head, 500));
    }
    if (enrichment.lyric.tlyric) {
      const trans = stripLrcTimestamps(enrichment.lyric.tlyric)
        .split('\n')
        .filter(Boolean)
        .slice(0, 8)
        .join(' / ');
      if (trans) lines.push(`  > 译: ${truncateCJK(trans, 200)}`);
    }
  } else if (enrichment?.lyric?.nolyric) {
    lines.push('- **歌词**：纯音乐 / 无歌词');
  }

  // 热评（3 条）
  if (enrichment?.hotComments?.length) {
    lines.push('- **网易云热评**：');
    for (const c of enrichment.hotComments.slice(0, 3)) {
      const txt = truncateCJK(c.content, 50);
      if (txt) lines.push(`  · @${c.user}（${c.likedCount}赞）：${txt}`);
    }
  }

  lines.push('');
  lines.push(
    '> 用户提到"这首/它/这歌/这词/这鼓点/这编曲"等指代词时，**默认就是上面这首**，不要反问"是哪首"。',
  );
  lines.push('');
  lines.push('---');
  lines.push('');

  return lines.join('\n');
}

function truncateCJK(s, n) {
  if (!s) return '';
  s = String(s).trim();
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + '…';
}

/**
 * §③b 当前播放队列（已播 / 在播 / 已排队 三档分组）。
 *
 * 这一段的核心目的是**做 brain 推荐时的禁用池**——之前模型出现两类问题：
 *   1. 用户在听《玩乐》，问要不要这个歌手的别的，模型把《玩乐》又推一遍
 *   2. 队列后面已经排了《玩乐》（DJ 之前推的还没轮到播），用户说"再来几首"
 *      模型又推《玩乐》——结果同一首歌在队列里出现两次
 *
 * 解法：把整个 queue（含 cursor 之后的 pending）都喂给 brain，三类全部禁推。
 * 也顺便给"上一首""队列里那首"等指代留个清单可查。
 */
/**
 * 把前端传来的 env.queue（带 status）或老字段 env.recentTracks（无 status）
 * 归一成统一格式。老字段兜底当全部 played 处理（保证不破坏旧客户端）。
 */
function normalizeQueueInput(queue, recentTracks, current) {
  if (Array.isArray(queue) && queue.length > 0) {
    const curId = current?.id != null ? Number(current.id) : null;
    return queue.map((t) => ({
      id: Number(t.id),
      name: String(t.name || ''),
      artist: String(t.artist || ''),
      status:
        t.status === 'current' || t.status === 'pending' || t.status === 'played'
          ? t.status
          : curId != null && Number(t.id) === curId
            ? 'current'
            : 'played',
    }));
  }
  if (Array.isArray(recentTracks) && recentTracks.length > 0) {
    const curId = current?.id != null ? Number(current.id) : null;
    return recentTracks.map((t) => ({
      id: Number(t.id),
      name: String(t.name || ''),
      artist: String(t.artist || ''),
      status: curId != null && Number(t.id) === curId ? 'current' : 'played',
    }));
  }
  return [];
}

function renderQueue(queue) {
  if (!Array.isArray(queue) || queue.length === 0) return '';

  const played = queue.filter((t) => t.status === 'played');
  const current = queue.find((t) => t.status === 'current');
  const pending = queue.filter((t) => t.status === 'pending');

  const lines = [
    '## ③b 当前播放队列（**所有这些曲目都不可再出现在本轮 play[]**）',
    '',
    '> 三类——已播过的、此刻在播的、已经排在后面将自动播放的——**都算"队列里有"**，',
    '> 推歌时一律避开。哪怕用户说"再来几首"，也不要给已经在队列里的曲目。',
    '',
  ];

  if (played.length > 0) {
    // 已播按时间近→远展示，最近播过的在前
    lines.push('### 已播过（不要重听，除非用户明确点名）');
    for (const t of [...played].reverse()) {
      lines.push(`- ${t.name} — ${t.artist}  [id=${t.id}]`);
    }
    lines.push('');
  }

  if (current) {
    lines.push('### 此刻正在播 ★');
    lines.push(`- ${current.name} — ${current.artist}  [id=${current.id}]`);
    lines.push('');
  }

  if (pending.length > 0) {
    lines.push('### 已排队（DJ 之前推的，按顺序自动播——再推就是重排）');
    for (const t of pending) {
      lines.push(`- ${t.name} — ${t.artist}  [id=${t.id}]`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

function stripLrcTimestamps(lrc) {
  return String(lrc || '')
    .replace(/\[\d{1,2}:\d{1,2}(?:\.\d+)?\]/g, '')
    .replace(/\[(by|ti|ar|al|offset|kana):[^\]]*\]/gi, '')
    .trim();
}

/**
 * 把候选池渲染成给模型看的清单。
 * 留 reason（NCM 推的理由）让模型理解算法意图，比如"因你常听方大同"。
 */
function renderDailyPool(songs) {
  if (!songs || songs.length === 0) {
    return '_（拉取失败或未登录，本次没有候选池——推荐/发现请从 taste.md 里挑。用户点名具体歌曲时直接拼 query，NCM 搜索不受候选池影响）_';
  }
  return songs
    .map((s, i) => {
      const ar = s.artists.join('/');
      const reason = s.reason ? `  · ${s.reason}` : '';
      return `${i + 1}. ${s.name} — ${ar}${reason}`;
    })
    .join('\n');
}

/**
 * 把 prompt 拆成两段：
 *   - cacheable: persona + taste（每次对话**都不变**，可上 ARK context cache）
 *   - dynamic  : 环境 + 输入 + 触发（每次都变）
 *
 * 同时保留 systemPrompt / userPrompt 字段作为 brain-responses.js 的兜底入参。
 *
 * @param {object} args
 * @param {string} args.trigger      触发原因 ID，如 morning-open / user-chat / track-skip
 * @param {string} [args.userInput]  用户消息或工具结果
 * @param {object} [args.env]        { now, weather, calendar, ... }
 * @returns {Promise<{ systemPrompt: string, userPrompt: string, cacheable: string, dynamic: string }>}
 */
export async function buildPrompt({ trigger, userInput = '', env = {} }) {
  const { persona, taste } = await loadStaticContext();
  const now =
    env.now || new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

  // 拿今日候选池（NCM 个性化算法每天换一批；当天内本地缓存）
  const daily = await dailyRecommendations();

  // 静态前缀（可缓存）：persona + taste 全文。
  // 文件没改 → cache 命中 ~100%；改了 → ark-context 检测 hash 不一致 → 自动重建。
  const cacheable = [
    persona.trim(),
    '',
    '---',
    '',
    '# ② 用户语料（taste.md）',
    '',
    taste.trim(),
  ].join('\n');

  // 当前在播这首歌的"信息卡"（前端切歌时已预热到 server cache）
  const nowPlayingBlock = renderNowPlaying(env.currentTrack, env.enrichment);
  // 整个播放队列（已播/在播/排队三档）——给 brain 当"短期记忆 + 推荐去重池"
  // 兼容旧字段 recentTracks（无 status 时全部归类为 played）
  // 注意：§③c 最近对话不再前端注入，模型从 Responses API previous_response_id 接续历史。
  // 但 currentTrack / queue / enrichment 仍要每轮发——这些是"实时状态"，
  // 服务端历史里的旧值早已过时（用户切歌了、队列变了）。
  const queueData = normalizeQueueInput(env.queue, env.recentTracks, env.currentTrack);
  const queueBlock = renderQueue(queueData);

  // 动态部分（每次对话都不一样）
  const dynamic = [
    '# ③ 此刻的环境',
    '',
    `- 时间：${now}`,
    env.weather ? `- 天气：${env.weather}` : null,
    env.calendar ? `- 日程：${env.calendar}` : null,
    '',
    nowPlayingBlock,
    queueBlock,
    '---',
    '',
    '# ④ 今日候选池（网易云今日为我算的 30 首，每天换一批）',
    '',
    '> **候选池 ≠ 全曲库**。这 30 首只是 NCM 算法当天推荐的"发现"种子，不是库存查询范围。',
    '> 用户点名具体艺人/歌曲时——直接把「歌名 艺人」拼成 query 放进 play[]，服务端会去 NCM 全库搜索。',
    '> **禁止**说"候选池/候选歌单里没有"——哪怕候选池里确实没出现，NCM 搜到就是有。',
    '',
    renderDailyPool(daily),
    '',
    '---',
    '',
    '# ⑤ 当前输入',
    '',
    userInput?.trim() || '_（无具体用户输入）_',
    '',
    '---',
    '',
    '# ⑥ 触发原因',
    '',
    trigger,
    '',
    '---',
    '',
    '现在请按你的 system prompt 输出 JSON（且仅 JSON）。',
  ]
    .filter((x) => x !== null && x !== '')
    .join('\n');

  // 降级路径用：旧版结构是 system=persona, user=taste+动态
  const userPromptLegacy = [
    '# ② 用户语料（taste.md）',
    '',
    taste.trim(),
    '',
    '---',
    '',
    dynamic,
  ].join('\n');

  return {
    systemPrompt: persona,
    userPrompt: userPromptLegacy,
    cacheable,
    dynamic,
  };
}
