/**
 * server/slot-open.js · 段开场长稿（P5 · 2.1）
 *
 * 用途：进入一个新时段时，让 DJ 念一段 80~140 字的开场长口播。
 *
 * 跟 segue.js 的差异：
 *   - segue 是「过桥」：≤30 字，纯衔接
 *   - slot-open 是「开场」：80~140 字，带时间感、段意图、推第一首歌、收尾过桥
 *
 * 触发场景：
 *   - SessionStarter 首次开台（isOpening=true）：相当于「刚开机的第一段」
 *   - useSegueWatcher 段切（isOpening=false）：跟在 segue 短过桥后面，作为新段开场
 *
 * 设计原则（与 segue.js 一致）：
 *   - 极简 prompt：~600 token in / ~150 token out
 *   - 直接 chat/completions（绕开 responses + previous_response_id）——口播跟会话链无关
 *   - 失败给保底 say，**绝不抛异常**到上层
 *   - 不污染 brain-responses.js 的对话链：所有 DJ 口播服务都独立走 ARK，不进 useSession
 *
 * 输入：见 think() 注释
 * 输出：{ say: string }
 */

import { songEnrichmentFromCache } from './adapters/ncm.js';
import { logArkCall } from './lib/brain-utils.js';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_TIMEOUT = Number(process.env.ARK_TIMEOUT_MS) || 30000;

// 默认关闭，很多火山模型不支持 response_format 参数
let modelSupportsJsonFormat = false;

const SLOT_OPEN_SYSTEM = `你是 Claudio 的「段开场长稿」。每进入一个新时段时给一段 80~140 字的开场口播。

# 你只输出 JSON：
{ "say": "..." }

# 结构（不必死按，要自然像电台主播开口）
1. 一句「时间 + 自报家门或当下体感」——用具体时间 + 一个跟 mood/天气/此刻氛围呼应的体感词
   ✓ "清晨六点四十三分，我是 claudio。窗外的雨还没散——"
   ✓ "下午两点半，刚醒过神来。"
   ✗ "早上好，欢迎收听 claudio 电台"
2. 段意图（≤30 字）：你为什么把这段切到这个 mood，跟此刻的天气/状态有什么关系
3. 推这段第一首歌：报歌名+艺人，配**一个具体的听点**——编曲细节、乐器、某段歌词、某个氛围标签——不要泛泛"很美""治愈"
4. 一句过桥到第一首播放（"那就从这首开始"之类，要短，不要"接下来""下一段"）

# 风格硬规则
- 不许公众号体："沉浸""享受""治愈""温暖时光""美好""让我们""属于你的"
- 不许"接下来""下一段""欢迎进入""为大家带来"这种台本腔
- 时间口语化：6:43 写成"六点四十三分"或"快七点"；不要"06:43"或"06 时 43 分"
- 第一人称"我"为主，少"你"，避免说教
- **不要**写"这首送给所有正在努力的你"这类鸡汤式选曲解释——留白是好品味
- 整段念出来 25~40 秒，不超 150 字
- 如果给了上一段（prev_segment），开头可以**自然带一句过桥**——但不要"刚才那段"这种总结口
- 如果上一段同 mood、同语种已经讲过歌手介绍，本段开场不要重复艺人定语

# 关于「第一首歌的听点」
首选材料优先级：
- 创作团队/年份/制作人（有就用一句）
- 编曲特征（"前奏只有一把电钢""副歌前突然加合唱"等具体的）
- 艺人在你听众心里的位置（taste 已注明的）
- 实在没料 → 一句很私人的氛围捕捉，**不要**"很有感觉""值得静静聆听"
`;

/**
 * @param {object} input
 * @param {object} input.segment            { time, slot, title, mood, vibe }
 * @param {object} input.firstTrack         { id?, name, artist }
 * @param {boolean} [input.isOpening]       true=用户刚开台首次入段；false=日内段切
 * @param {object} [input.weather]          { city, desc, tempMin, tempMax, willRain, summary }
 * @param {object} [input.prevSegment]      { time, title, mood, vibe } — 仅 isOpening=false 时有意义
 * @param {object} [input.prevTrack]        { name, artist } — 上段最后一首
 * @param {string} [input.tasteSnippet]     可选 · 听众画像摘要（caller 已经从 context.js tasteSummary() 拿到）
 * @returns {Promise<{ say: string, ms: number }>}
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
      { role: 'system', content: SLOT_OPEN_SYSTEM },
      { role: 'user', content: usr },
    ],
    temperature: 0.85,
  };
  if (modelSupportsJsonFormat) body.response_format = { type: 'json_object' };

  const res = await fetchArk(body, apiKey);
  const raw = res.choices?.[0]?.message?.content || '';
  let say = '';
  try {
    say = JSON.parse(extractJson(raw))?.say || '';
  } catch {
    say = raw.trim().slice(0, 200);
  }
  if (!say) {
    // 保底——比 segue 那一句长一点点，符合「段开场」的位置
    const t = input.segment?.time || '';
    const title = input.segment?.title || '下一段';
    say = `${t}，${title}。换个气氛听几首。`;
  }
  const ms = Date.now() - t0;
  // slot-open 跟 segue 一样独立走 chat/completions，不接会话链；
  // 但 system prompt 是固定 SLOT_OPEN_SYSTEM，mini/lite 服务端会自动隐式 cache 它的 prefix
  logArkCall('slot-open', {
    route: '/chat/completions',
    ms,
    usage: res?.usage,
    cacheMode: 'implicit',
    extras: [
      `model=${res?.model || '?'}`,
      `slot=${input.segment?.time || '?'}`,
      input.isOpening ? 'open=1st' : 'open=mid',
    ],
  });
  return { say, ms };
}

function renderPrompt({
  segment,
  firstTrack,
  isOpening,
  weather,
  prevSegment,
  prevTrack,
  tasteSnippet,
}) {
  const lines = [];

  // 1. 当前墙钟（精确到分钟，让模型自己口语化）
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  lines.push(`# 当前时间`);
  lines.push(`- 墙钟：${hh}:${mm}`);
  lines.push(`- 段时间：${segment?.time || '?'}`);
  lines.push(`- 触发：${isOpening ? '首次开台（用户刚点 START）' : '日内段切'}`);
  lines.push('');

  // 2. 当前段
  lines.push(`# 进入段`);
  lines.push(`- 标题：${segment?.title || '?'}`);
  lines.push(`- mood：${segment?.mood || '?'}`);
  lines.push(`- vibe：${segment?.vibe || '?'}`);
  lines.push('');

  // 3. 第一首歌 + dossier 摘要
  lines.push(`# 第一首歌`);
  lines.push(`- 歌名：${firstTrack?.name || '?'}`);
  lines.push(`- 艺人：${firstTrack?.artist || '?'}`);
  if (firstTrack?.id) {
    const dossier = trySummarizeDossier(firstTrack.id);
    if (dossier) {
      lines.push('');
      lines.push('## 这首歌的资料卡（你只能挑 1~2 个角度用，不要全堆上）');
      lines.push(dossier);
    }
  }
  lines.push('');

  // 4. 上一段（仅段切场景）
  if (!isOpening && prevSegment) {
    lines.push(`# 刚结束的上一段`);
    lines.push(`- 标题：${prevSegment.title || '?'}`);
    lines.push(`- mood：${prevSegment.mood || '?'}`);
    if (prevTrack) {
      lines.push(`- 上段最后一首：${prevTrack.artist} 《${prevTrack.name}》`);
    }
    lines.push(
      '> 开场可以**自然带一句过桥**——但不要做总结口（避免"刚才那一段..."这种）',
    );
    lines.push('');
  }

  // 5. 天气（一行带过，可选）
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

  // 6. 听众画像摘要（可选）
  if (tasteSnippet && tasteSnippet.trim()) {
    lines.push('# 听众是谁（taste 摘要 · 决定开场口气）');
    lines.push(tasteSnippet.trim());
    lines.push('');
  }

  lines.push('---');
  lines.push('按 system 写一段 80~140 字的开场长稿。只输出 JSON。');
  return lines.join('\n');
}

/**
 * 从 enrich 缓存里拼一份**短到能塞进 prompt** 的资料卡：
 * - 专辑名 + 年份
 * - 创作团队 1 行
 * - 艺人 briefDesc 截 80 字
 * - 歌曲 wiki 截 120 字
 * - 1 条热评截 60 字（情感锚）
 *
 * 没 cache 命中就返回 null（不在线拉——slot-open 要求 < 3s 出，不能等 7 个 weapi）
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
      // 模型不支持 response_format → 退一步重试（同 segue.js）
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
          throw new Error(`slot-open HTTP ${r2.status}: ${(await r2.text()).slice(0, 200)}`);
        return r2.json();
      }
      throw new Error(`slot-open HTTP ${res.status}: ${txt.slice(0, 200)}`);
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
