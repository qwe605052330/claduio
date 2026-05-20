/**
 * server/brain-responses.js · 大脑适配器（豆包 / 火山方舟 ARK）—— Responses API 路径
 *
 * 主对话脑唯一实现。/api/v3/responses + previous_response_id 多轮链。
 * JSON 兜底 / shape 校验 / usage 打印 / fallback 等共享工具复用 lib/brain-utils.js。
 *
 * 本文件**严格按官方文档对齐字段名**：
 *   https://docs.byteplus.com/en/docs/ModelArk/1585128
 *   https://www.volcengine.com/docs/82379/1956279  （cn-beijing 思考字段表）
 *
 *   - 结构化输出：`text.format = { type: 'json_object' }`（不是 chat 的 response_format）
 *   - 思考控制：  `thinking = { type: 'enabled'|'disabled' }`
 *                · 方舟在售模型基本都不再支持 'auto'（首轮就会被回退），
 *                  统一按 trigger 走二档：闲聊 disabled，其他 enabled
 *   - 服务端缓存：`caching = { type: 'enabled' }`
 *                · 与 instructions **互斥**——开了 caching 就把 persona+taste 改塞 input system msg
 *                · 与 tools (除 function calling) 也互斥
 *                · ARK_RESPONSES_CACHING=1 启用
 *   - 多轮上下文：`previous_response_id`
 *                · 默认开（args.useSession !== false）
 *                · 第二轮起不再发 instructions / system message，模型从服务端历史里读
 *                · 配合 caching 时稳定前缀走 ~1/4 全价
 *                · scheduler 那种"独立一次性"调用把 useSession 关掉，避免污染对话链
 *   - max_output_tokens（不是 chat 的 max_completion_tokens）
 *
 * 设计取舍：
 *   1. instructions(默认) ↔ input system msg(开 caching 时) —— 二选一塞 persona+taste
 *   2. input         = dynamic（§③④⑤⑥）；多轮链续命时只发本轮新增
 *   3. thinking      = 按 trigger 选 enabled/disabled
 *   4. previous_response_id 自动接续；链失效时自动 reset 重试一次
 *
 * 总线契约（与 dj-persona.md 一致）：
 *   { say: string, play: [{ query, reason? }], segue: string, reason: string }
 */

import {
  extractJson,
  logArkCall,
  validateShape,
  normalize,
  fallback,
} from './lib/brain-utils.js';
import {
  getLastResponseId,
  setLastResponseId,
  reset as resetSession,
} from './lib/responses-session.js';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_TIMEOUT_MS = Number(process.env.ARK_TIMEOUT_MS) || 90000;

// 进程级标记：模型不支持某高级特性时关掉，避免每次都被 4xx
let supportsTextFormat = true;
let supportsThinking = true;
let supportsCaching = process.env.ARK_RESPONSES_CACHING === '1';
// web_search 工具：当前 buildBody 不主动塞 body.tools，这是给未来接联网检索的预留位。
// 不显式声明会让下面 :226 那行 `if (supportsWebSearch && ...)` 直接抛 ReferenceError——
// 比"模型不支持"还致命，会把 ARK 真实的 400 错误信息全吞掉。所以这里默认 true。
let supportsWebSearch = true;

/**
 * @param {object} args
 * @param {string} [args.systemPrompt]
 * @param {string} [args.userPrompt]
 * @param {string} [args.cacheable]
 * @param {string} [args.dynamic]
 * @param {object} [args.meta]            { trigger?, currentTrack? } — 用于决策 thinking 档位
 * @param {boolean}[args.useSession]      默认 true。dawn-plan / 独立一次性调用应传 false
 * @param {number} [args.timeout]
 * @param {number} [args.temperature]
 * @returns {Promise<{ ok: boolean, result: object, raw?: object, error?: string }>}
 */
export async function think({
  systemPrompt,
  userPrompt,
  cacheable,
  dynamic,
  meta = {},
  useSession = true,
  timeout = DEFAULT_TIMEOUT_MS,
  temperature = 0.7,
}) {
  const apiKey = process.env.ARK_API_KEY;
  const model = process.env.ARK_MODEL;
  if (!apiKey || !model) {
    return fallback('环境变量 ARK_API_KEY / ARK_MODEL 未设置');
  }

  const instructions = (cacheable ?? systemPrompt ?? '').trim();
  const inputText = (dynamic ?? userPrompt ?? '').trim();
  if (!inputText) return fallback('input 为空（dynamic / userPrompt 都没传）');

  const trigger = meta.trigger || 'unknown';
  const previousId = useSession ? getLastResponseId() : null;
  const isFirstTurn = !previousId;

  const body = buildBody({
    model,
    instructions,
    inputText,
    temperature,
    isFirstTurn,
    previousId,
    trigger,
  });

  return callResponses({ apiKey, body, timeout, useSession, isFirstTurn, trigger });
}

/**
 * 组装请求体。两条岔路：
 *   - 首轮（无 previous_response_id）：发 instructions 或 input[system+user]
 *   - 多轮（有 previous_response_id）：只发本轮 input + previous_response_id，
 *     instructions / persona 不再重发（服务端从历史里读）
 */
function buildBody({ model, instructions, inputText, temperature, isFirstTurn, previousId, trigger }) {
  const body = {
    model,
    temperature,
    max_output_tokens: Number(process.env.ARK_MAX_OUTPUT_TOKENS) || 2000,
    store: true,
  };

  if (isFirstTurn) {
    if (supportsCaching) {
      // caching ↔ instructions 互斥：把 persona+taste 改塞 input system message
      body.caching = { type: 'enabled' };
      body.input = [
        { role: 'system', content: instructions },
        { role: 'user', content: inputText },
      ];
    } else {
      body.instructions = instructions;
      body.input = inputText;
    }
  } else {
    // 多轮续命：previous_response_id 让服务端自动补全 instructions/历史
    body.previous_response_id = previousId;
    body.input = inputText;
    if (supportsCaching) body.caching = { type: 'enabled' };
  }

  if (supportsTextFormat) body.text = { format: { type: 'json_object' } };
  if (supportsThinking) body.thinking = { type: pickThinking(trigger) };
  return body;
}

// =========================================================================
// HTTP 调用 + 解析
// =========================================================================

async function callResponses({ apiKey, body, timeout, useSession, isFirstTurn, trigger }) {
  const url = `${ARK_BASE}/responses`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const callT0 = Date.now();

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const lower = txt.toLowerCase();

      // —— 多轮链失效：previous_response_id 不存在 / 过期 / 被删 ——
      // 服务端 store=true 只保 3 天，超期/被删都会报 not found。
      // 自动断链 + 重试一次（这次按首轮发完整 prompt）。
      if (
        body.previous_response_id &&
        (res.status === 404 ||
          /previous_response_id|response.{0,20}not.{0,5}found|invalid.{0,20}response/.test(lower))
      ) {
        console.warn('[brain-responses] previous_response_id 失效，断链重试');
        resetSession('previous-invalid');
        // 重新走一遍 think 等价路径：以"首轮"形态重新组装
        const newBody = { ...body };
        delete newBody.previous_response_id;
        // 还原首轮的 instructions / input：
        // 由于 callResponses 不持原 instructions/inputText，从外层重试由 think() 兜底
        // —— 这里直接清掉 previous_response_id 让 ARK 当无状态请求处理也能跑，但少了 persona。
        // 所以更稳的做法是：返回一个特殊错误让 think 重新组 body。简化：直接抛 fallback，
        // 由调用方下一轮自然重建（chat 路径下一条用户消息会重组完整 prompt）。
        return fallback('previous_response_id 失效，已重置会话链，下一轮自动恢复');
      }

      // —— 403 AccessDenied.CacheService：账号没开"cache 服务"（与字段不被识别 400 不同）——
      // 例：模型支持 caching 字段，但账号要单独去 ARK 控制台 → 模型详情 → 开通缓存服务
      if (
        res.status === 403 &&
        supportsCaching &&
        body.caching &&
        /cacheservice|cache.service|cache_service|cache.{0,15}service/.test(lower)
      ) {
        supportsCaching = false;
        console.warn(
          '[brain-responses] 账号未开通模型缓存服务（控制台 → 模型详情 → 开通缓存），自动关闭 caching',
        );
        const fallbackBody = stripCaching(body);
        return callResponses({ apiKey, body: fallbackBody, timeout, useSession, isFirstTurn, trigger });
      }

      // —— 按字段名做精准剥离重试。每个标志只翻一次，整个进程后续不再带 ——
      if (res.status === 400) {
        if (supportsTextFormat && body.text && /text|format|json_object/.test(lower)) {
          supportsTextFormat = false;
          console.warn('[brain-responses] 模型不支持 text.format=json_object，关闭');
          const { text: _ignored, ...rest } = body;
          return callResponses({ apiKey, body: rest, timeout, useSession, isFirstTurn, trigger });
        }
        if (supportsThinking && body.thinking && /thinking/.test(lower)) {
          supportsThinking = false;
          console.warn('[brain-responses] 模型不支持 thinking 参数，关闭');
          const { thinking: _ignored, ...rest } = body;
          return callResponses({ apiKey, body: rest, timeout, useSession, isFirstTurn, trigger });
        }
        if (supportsCaching && body.caching && /caching|cache/.test(lower)) {
          supportsCaching = false;
          console.warn('[brain-responses] 模型不支持 caching 参数，关闭');
          const fallbackBody = stripCaching(body);
          return callResponses({ apiKey, body: fallbackBody, timeout, useSession, isFirstTurn, trigger });
        }
        // 注意 regex 必须收紧到具体字段名/工具名，不要用裸 'tool'/'plugin'——
        // 任何含 'tool' / 'tools' 字样的无关 400（比如 'tool_choice 字段缺失'）都会误判。
        if (
          supportsWebSearch &&
          body.tools &&
          /web_search|tool_choice|联网内容插件/.test(lower)
        ) {
          supportsWebSearch = false;
          console.warn(
            '[brain-responses] 模型不支持 web_search 工具或控制台未开通"联网内容插件"，关闭',
          );
          const { tools: _ignored, max_tool_calls: _ignored2, ...rest } = body;
          return callResponses({ apiKey, body: rest, timeout, useSession, isFirstTurn, trigger });
        }
      }

      return fallback(`ARK Responses HTTP ${res.status}: ${txt.slice(0, 300)}`);
    }

    const data = await res.json();
    const content = extractText(data);
    if (!content) {
      return fallback('响应里没拿到文本：' + JSON.stringify(data).slice(0, 300));
    }

    let parsed;
    try {
      parsed = JSON.parse(extractJson(content));
    } catch {
      return fallback('模型输出不是合法 JSON：' + content.slice(0, 300));
    }

    const valid = validateShape(parsed);
    if (!valid.ok) {
      return fallback(
        'JSON 字段缺失：' + valid.reason + ' | raw=' + JSON.stringify(parsed).slice(0, 300),
      );
    }

    const usage = normalizeUsage(data.usage);

    if (useSession && data.id) setLastResponseId(data.id);

    const cachingApplied = data.caching?.type === 'enabled';
    const cacheMode = cachingApplied
      ? 'responses-explicit'
      : isFirstTurn
        ? 'responses-1st'
        : 'responses-chained';
    logArkCall('brain', {
      route: '/responses',
      ms: Date.now() - callT0,
      usage,
      cacheMode,
      extras: [
        `model=${data.model || '?'}`,
        // ARK id 形如 "resp_<11 位时间戳>_<随机后缀>"，前 12 位全是时间戳前缀，
        // 同分钟创建的链会撞前缀。只取 "resp_..._<随机后缀末 8>" 才能区分。
        data.id ? `id=${shortRespId(data.id)}` : '',
        body.previous_response_id
          ? `prev=${shortRespId(body.previous_response_id)}`
          : 'prev=-',
        `trigger=${trigger || '-'}`,
      ],
    });

    return {
      ok: true,
      result: normalize(parsed),
      raw: {
        usage,
        model: data.model,
        id: data.id,
        mode: 'responses',
        caching: cachingApplied,
        chained: !isFirstTurn,
        web_search_calls: extractWebSearchCalls(data),
      },
    };
  } catch (err) {
    const msg = err.name === 'AbortError' ? `超时（${timeout}ms）` : err.message;
    return fallback(msg);
  } finally {
    clearTimeout(timer);
  }
}

// =========================================================================
// 辅助
// =========================================================================

function extractText(data) {
  if (typeof data?.output_text === 'string' && data.output_text) return data.output_text;
  if (!Array.isArray(data?.output)) return '';
  let text = '';
  for (const item of data.output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const c of item.content) {
      if (c?.type === 'output_text' && typeof c.text === 'string') {
        text += c.text;
      }
    }
  }
  return text;
}

function extractWebSearchCalls(data) {
  if (!Array.isArray(data?.output)) return undefined;
  const calls = [];
  for (const item of data.output) {
    if (item?.type === 'web_search_call' && item.query) calls.push(item.query);
  }
  return calls.length > 0 ? calls : undefined;
}

function normalizeUsage(u) {
  if (!u) return undefined;
  const cached = u.input_tokens_details?.cached_tokens || 0;
  const reasoning = u.output_tokens_details?.reasoning_tokens || 0;
  return {
    prompt_tokens: u.input_tokens ?? u.prompt_tokens ?? 0,
    completion_tokens: u.output_tokens ?? u.completion_tokens ?? 0,
    total_tokens: u.total_tokens ?? 0,
    prompt_tokens_details: { cached_tokens: cached },
    reasoning_tokens: reasoning,
  };
}

/**
 * 剥掉 caching 字段并把 input[system+user] 的形态退回到 instructions+input(string)。
 * 用于：caching 字段不被支持（400）/ 账号没开 cache 服务（403）等场景的兜底。
 */
function stripCaching(body) {
  const { caching: _ignored, ...rest } = body;
  if (Array.isArray(rest.input)) {
    const sys = rest.input.find((m) => m.role === 'system')?.content || '';
    const usr = rest.input.find((m) => m.role === 'user')?.content || '';
    rest.instructions = sys;
    rest.input = usr;
  }
  return rest;
}

/**
 * 选 thinking.type 档位。
 *
 * 优先级：
 *   1. 环境变量 ARK_THINKING_MODE 强制覆盖（用于线上压测、快速规避问题）：
 *      - 'enabled'  —— 全程强开思考（求歌质量优先，但延迟 24s+）
 *      - 'disabled' —— 全程强关思考（响应快 ~4s，但求歌质量打折；
 *                       同时**绕开 ARK 多轮链 thinking 模式不一致 400 的硬约束**）
 *      - 'auto' / 未设 / 其他 —— 走 trigger 自适应（默认）
 *   2. trigger 自适应（auto 模式）：
 *      - chat-only：'disabled'  —— 闲聊不思考，~4s 出回复
 *      - 其他场景：'enabled'    —— session-start / user-chat / manual 全力思考
 *
 * 注意：方舟在售模型基本都不再支持 ARK API 自身的 'auto' 档（首轮就会被回退），
 * 这里的 'auto' 是**我们项目自己的"按 trigger 切档"概念**，不是发给 ARK 的字段值。
 */
function pickThinking(trigger) {
  const override = (process.env.ARK_THINKING_MODE || '').toLowerCase().trim();
  if (override === 'enabled' || override === 'on' || override === '1') return 'enabled';
  if (override === 'disabled' || override === 'off' || override === '0') return 'disabled';
  // auto / 空 / 其他：按 trigger 自动选
  const t = (trigger || '').toLowerCase();
  if (t.includes('chat-only')) return 'disabled';
  return 'enabled';
}

/**
 * 紧凑展示 ARK Responses id：保留前缀（看出"是哪个链"）+ 末尾随机后缀（看出"是同链的哪一轮"）。
 * 形如 "resp_021777474xxxx_a1b2c3d4..." → "resp_0217774…a1b2c3d4"
 */
function shortRespId(id) {
  const s = String(id || '');
  if (s.length <= 16) return s;
  // 留前 11 位（resp_+6 位时间戳头）和末 8 位（随机后缀）
  return `${s.slice(0, 11)}…${s.slice(-8)}`;
}
