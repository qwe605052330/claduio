/**
 * server/lib/brain-utils.js · 大脑共享工具层
 *
 * 主对话脑走 server/brain-responses.js（/api/v3/responses + previous_response_id）。
 * 本文件只放跟 ARK 协议无关的「JSON 兜底 / shape 校验 / usage 打印 / 兜底响应」工具，
 * 由 brain-responses.js 复用，避免双份维护。
 *
 * 总线契约（与 dj-persona.md 中声明一致）：
 *   {
 *     say:    string,
 *     play:   [{ query: string, reason?: string }]
 *     segue:  string,
 *     reason: string
 *   }
 */

/**
 * 容错：豆包偶尔会无视 response_format=json_object 包一层 ```json ... ``` fence，
 * 甚至前后挂一两句解释话。尽量把里面的 JSON 抠出来再 parse。
 */
export function extractJson(s) {
  if (typeof s !== 'string') return s;
  const fenced = s.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/i);
  if (fenced) return fenced[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) return s.slice(first, last + 1);
  return s;
}

export function logUsage(usage, mode) {
  if (!usage) return;
  const cached = usage.prompt_tokens_details?.cached_tokens || 0;
  const prompt = usage.prompt_tokens || 0;
  const ratio = prompt ? Math.round((cached / prompt) * 100) : 0;
  console.log(
    `[brain] mode=${mode} prompt=${prompt}(${cached} cached, ${ratio}%) completion=${usage.completion_tokens || 0}`,
  );
}

/**
 * 统一 ARK 调用日志：每一次 LLM chat 都打一行，把 cache 关键参数摊在台面上。
 *
 * 输出格式：
 *   [scope] route=/path ms=NNN tokens=in→out cached=N/M(P%) cache=mode k1=v1 k2=v2
 *
 * cache 字段对照表：
 *   - 'context-explicit'    走 /context/chat/completions（scheduler-tracks 命中显式 Context Cache）
 *   - 'context-fallback'    显式 Context Cache 调用失败，本次降级走 /chat/completions
 *   - 'responses-explicit'  Responses API 开了 caching:{type:enabled} 字段（brain-responses）
 *   - 'responses-1st'       Responses 多轮链首轮（这一轮是"建链"，下轮才能命中前缀）
 *   - 'responses-chained'   Responses 多轮链续轮（带了 previous_response_id）
 *   - 'implicit'            没显式机制，靠服务端自动隐式 cache（mini/lite 系列默认开启）
 *   - 'none'                明确没有 cache 机制（一次性独立调用）
 *
 * 字段优先级：尽量兼容 Responses API 字段（input_tokens / input_tokens_details）
 * 与 Chat Completions 字段（prompt_tokens / prompt_tokens_details）。
 *
 * @param {string} scope        调用方标记（brain / scheduler / scheduler-tracks / slot-open / segue 等）
 * @param {object} opts
 * @param {string} [opts.route]      实际命中的端点（/responses /chat/completions /context/chat/completions）
 * @param {number} [opts.ms]         本次调用耗时
 * @param {object} [opts.usage]      ARK 返回的 usage 对象（任意字段名都兼容）
 * @param {string} [opts.cacheMode]  缓存机制（见上面对照表）
 * @param {string[]} [opts.extras]   附加 k=v（model / id / seg=18:00 之类）
 */
export function logArkCall(scope, opts = {}) {
  const { route, ms, usage, cacheMode, extras = [] } = opts;
  const u = usage || {};
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const cached =
    u.prompt_tokens_details?.cached_tokens ??
    u.input_tokens_details?.cached_tokens ??
    u.cached_tokens ??
    0;
  const completion = u.completion_tokens ?? u.output_tokens ?? 0;
  const ratio = prompt ? Math.round((cached / prompt) * 100) : 0;

  const parts = [`[${scope}]`];
  if (route) parts.push(`route=${route}`);
  if (ms != null) parts.push(`ms=${ms}`);
  parts.push(`tokens=${prompt}→${completion}`);
  parts.push(`cached=${cached}/${prompt}(${ratio}%)`);
  if (cacheMode) parts.push(`cache=${cacheMode}`);
  for (const e of extras) if (e) parts.push(e);
  console.log(parts.join(' '));
}

/**
 * 从 play[] 元素里挖出可用的搜索 query。
 *
 * dj-persona.md 约定字段是 `{ query, reason }`，但 LLM 偶尔会"漂移"成别的 schema：
 *   - { song, artist, songId, reason }  ← 受 enrichment 里 "NCM songId" 字段名干扰 + scheduler-tracks 的 schema 串味
 *   - { name, artist, reason }          ← scheduler-tracks 用的 schema
 *   - { title, singer, reason }         ← 模型自由发挥
 *   - "2065536321" / "California Winter Dhruv"  ← 直接给字符串，对象壳都没了（mini 模型偶发）
 *
 * 这里做一层兼容：能拿到非空 query 就放行，把 server 兜底拉满；
 * 同步在 dj-persona.md 加硬约束（B 方案）从源头降低漂移率。
 *
 * 注：纯数字字符串大概率是模型瞎编的 NCM songId，搜出来全是 mismatch，宁可丢掉。
 */
function pickQuery(p) {
  if (typeof p === 'string') {
    const s = p.trim();
    if (!s) return '';
    if (/^\d{4,}$/.test(s)) return ''; // 纯数字 = 伪造 songId，不要
    return s;
  }
  if (!p || typeof p !== 'object') return '';
  if (typeof p.query === 'string' && p.query.trim()) return p.query.trim();
  // 「歌名 艺人」拼接——按几种常见字段名兼容
  const name = p.song || p.name || p.title || p.track;
  const artist = p.artist || p.artists || p.singer;
  if (name && artist) {
    const a = Array.isArray(artist) ? artist.join(' ') : String(artist);
    return `${String(name).trim()} ${a.trim()}`.trim();
  }
  // 退而求其次：只有名字也能搜（命中率较低，但比直接 reject 强）
  if (name) return String(name).trim();
  return '';
}

/**
 * 兜底 · 从 say 文本里把"1. 歌名 — 歌手；2. ..."这种列表救回来。
 *
 * 触发场景：play[] 全是伪 songId（纯数字字符串），但 say 里把歌名艺人写得很清楚。
 * 命中模式：数字编号（1./1)/1、）+ 歌名 + 破折号（— / – / -）+ 艺人，
 *           然后被分号、换行或下一个数字编号截断。
 *
 * 用全局扫描（而不是按行切片）以容忍开头的前言："给你挑了5首…：1. xxx — yyy；2. ..."。
 */
export function salvageFromSay(say) {
  if (typeof say !== 'string' || !say.trim()) return [];
  const items = [];
  const seen = new Set();
  // 数字编号 + 歌名（懒匹配） + 破折号 + 艺人（直到 ; ；\n 或下一个 "数字." 截断）
  const re = /(?<![A-Za-z0-9])\d+\s*[.\)、）]\s*([^—–\-；;\n]+?)\s*[—–\-]\s*([^；;\n]+?)(?=\s*(?:[；;\n]|\d+\s*[.\)、）]|$))/g;
  let m;
  while ((m = re.exec(say)) !== null) {
    const name = m[1].trim().replace(/^[《〈"']+|[》〉"']+$/g, '');
    const artist = m[2].trim().replace(/[。.;；,，!！?？]+$/g, '');
    if (!name || !artist) continue;
    const query = `${name} ${artist}`;
    if (seen.has(query)) continue;
    seen.add(query);
    items.push({ query, reason: '' });
  }
  return items;
}

export function validateShape(o) {
  if (!o || typeof o !== 'object') return { ok: false, reason: '不是对象' };
  if (typeof o.say !== 'string') return { ok: false, reason: 'say 必须是字符串' };
  if (!Array.isArray(o.play)) return { ok: false, reason: 'play 必须是数组' };
  // 故意不再逐项校验：坏项交给 normalize() 救/丢，只要顶层结构对就放行。
  // 这样既能把数字 id 之类的漂移用 salvageFromSay 兜回来，也避免单条坏项整条 fallback。
  return { ok: true };
}

export function normalize(o) {
  const rawPlay = Array.isArray(o.play) ? o.play : [];
  const dropped = [];
  const play = rawPlay
    .map((p, i) => {
      const q = pickQuery(p);
      if (!q) {
        dropped.push(i);
        return null;
      }
      // 命中兼容路径（非 query 字段）时打点 log，方便观察 LLM 漂移频率
      const isObj = p && typeof p === 'object';
      if (!isObj || !(typeof p.query === 'string' && p.query.trim())) {
        const keys = isObj ? Object.keys(p).join(',') : `<${typeof p}>`;
        console.warn(`[brain] play[${i}] 字段漂移修正：keys=${keys} → query="${q}"`);
      }
      return {
        query: q,
        reason: isObj && p.reason ? String(p.reason) : '',
      };
    })
    .filter(Boolean);

  if (dropped.length > 0) {
    console.warn(`[brain] play 中 ${dropped.length} 项无法救回，已丢弃：idx=${dropped.join(',')}`);
  }

  // 终极兜底 · play 全军覆没但 say 里有"1. 歌名 — 歌手"列表 → 从 say 反推
  let finalPlay = play;
  if (play.length === 0 && rawPlay.length > 0) {
    const recovered = salvageFromSay(o.say);
    if (recovered.length > 0) {
      console.warn(
        `[brain] play 全部漂移失效，从 say 文本救回 ${recovered.length} 首（原始 ${rawPlay.length} 项）`,
      );
      finalPlay = recovered;
    }
  }

  return {
    say: String(o.say ?? ''),
    play: finalPlay,
    segue: String(o.segue ?? ''),
    reason: String(o.reason ?? ''),
  };
}

export function fallback(error, extra = {}) {
  return {
    ok: false,
    error,
    result: {
      say: '',
      play: [],
      segue: '',
      reason: 'fallback: ' + error,
    },
    ...extra,
  };
}
