/**
 * server/lib/ark-context.js · 火山方舟"上下文缓存"管理器
 *
 * 火山方舟的 prompt cache 不是 OpenAI 那种隐式自动命中——必须先调
 * POST /api/v3/context/create 拿到 context_id，再调
 * POST /api/v3/context/chat/completions 时把 context_id 带上。
 *
 * 我们用 mode=common_prefix：把 persona + taste 这一坨"固定前缀"
 * 预先丢上去，每次对话只发"环境 + 用户输入 + 触发"这一小段。
 *
 * 命中价 ~1/4 全价；24h ttl；prefix 7-8k token 占用费可忽略。
 *
 * 失效策略：
 *   - 进程内单例（持久化没必要，重启不亏什么）
 *   - 按 sha256(cacheable) 当 key，prefix 文本变了就重建
 *   - 距离过期 < 5min 时也提前重建
 *   - 创建失败 / 命中后调用失败 → 上层降级到普通 chat（透明）
 */

import { createHash } from 'node:crypto';

const ARK_BASE = process.env.ARK_BASE || 'https://ark.cn-beijing.volces.com/api/v3';
const REFRESH_BEFORE_MS = 5 * 60 * 1000; // 还剩 5 分钟时提前刷新
const DEFAULT_TTL_SEC = 86400; // 24h；调用方可显式覆盖

// 多 namespace 状态：namespace -> { contextId, hash, expiresAt }
//   - scheduler-tracks 用 namespace='segment' 缓 segment system + tasteSnippetMini
//   - 老调用不传 namespace → 落到 'default'
const states = new Map();
// 防止并发请求时同时建多个 context（按 namespace 隔离）
const pendings = new Map();

// backoff：create 失败后短期内不再尝试，避免每次 chat 都浪费一次 round-trip
// 永久级失败（如模型不支持 common_prefix）跨 namespace 共享——同一进程同一模型，再试也是白搭
let backoffUntil = 0;
const SHORT_BACKOFF_MS = 60 * 1000; // 网络/限流类暂时性失败 → 1 min
const PERMANENT_BACKOFF_MS = 1 << 30; // ~12 天 ≈ 进程生命周期，模型不支持时锁死

function shortHash(s) {
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

/**
 * 拿当前可用的 context_id；没有 / 失效就建新的。
 * 失败返回 null，调用方应降级。
 *
 * @param {object} args
 * @param {string} args.apiKey
 * @param {string} args.model        endpoint id 或模型名
 * @param {string} args.cacheable    要缓存的 prefix（system 内容）
 * @param {number} [args.ttl]        秒，默认 86400（24h）
 * @param {string} [args.namespace]  缓存命名空间，默认 'default'。不同调用方
 *                                   应该用不同 namespace 避免互相覆盖 context。
 * @returns {Promise<string|null>}
 */
export async function ensureContext({ apiKey, model, cacheable, ttl, namespace = 'default' }) {
  if (!apiKey || !model || !cacheable) return null;
  if (Date.now() < backoffUntil) return null;
  const finalTtl = Number(ttl ?? DEFAULT_TTL_SEC);
  const h = shortHash(cacheable);
  const now = Date.now();

  const cur = states.get(namespace);
  if (cur && cur.hash === h && cur.expiresAt - now > REFRESH_BEFORE_MS) {
    return cur.contextId;
  }

  const inflight = pendings.get(namespace);
  if (inflight) return inflight;

  const p = createContext({ apiKey, model, cacheable, ttl: finalTtl, hash: h, namespace }).finally(
    () => {
      pendings.delete(namespace);
    },
  );
  pendings.set(namespace, p);
  return p;
}

async function createContext({ apiKey, model, cacheable, ttl, hash, namespace }) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${ARK_BASE}/context/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        mode: 'common_prefix',
        ttl,
        messages: [{ role: 'system', content: cacheable }],
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      // 三类"硬不支持"，进程生命周期内不再重试：
      //   - 400 InvalidParameter mode      : 模型本身不支持 common_prefix
      //   - 404 ResourceNotFound endpoint  : ARK_MODEL 填的是模型名而非 endpoint id（Context API 只吃 ep-xxx）
      //   - 错误信息含 not support / unsupported : 兜底
      const looksUnsupported =
        (res.status === 400 &&
          (/InvalidParameter[^"]*mode/i.test(txt) ||
            /not\s+support/i.test(txt) ||
            /unsupported/i.test(txt))) ||
        (res.status === 404 && /endpoint/i.test(txt));
      if (looksUnsupported) {
        backoffUntil = Date.now() + PERMANENT_BACKOFF_MS;
        const hint =
          res.status === 404
            ? `ARK_MODEL=${model} 填的是模型名，Context API 只吃 endpoint id（形如 ep-xxxx）。在火山方舟控制台基于 doubao-1.5-pro-32k 建一个 endpoint，把 ep-xxxx 填回 .env。`
            : `当前模型不支持 common_prefix 模式，换一个支持 prompt cache 的模型（如 doubao-1.5-pro-32k）。`;
        console.warn(`[ark-context] 已永久禁用本进程的 cache。${hint}`);
      } else {
        backoffUntil = Date.now() + SHORT_BACKOFF_MS;
        console.warn(
          `[ark-context] create failed: ${res.status} ${txt.slice(0, 200)} (1 分钟后再试)`,
        );
      }
      return null;
    }
    const data = await res.json();
    const id = data?.id;
    if (!id) {
      console.warn('[ark-context] create no id:', JSON.stringify(data).slice(0, 200));
      backoffUntil = Date.now() + SHORT_BACKOFF_MS;
      return null;
    }
    states.set(namespace, {
      contextId: id,
      hash,
      expiresAt: Date.now() + ttl * 1000,
    });
    console.log(
      `[ark-context] created ${id}  ns=${namespace}  prefix=${cacheable.length}ch  ttl=${ttl}s  took=${Date.now() - t0}ms`,
    );
    return id;
  } catch (err) {
    console.warn('[ark-context] create error:', err.message);
    backoffUntil = Date.now() + SHORT_BACKOFF_MS;
    return null;
  }
}

/** 当前 context 已被 ARK 拒绝时调用（例如返回 4xx context_invalid） */
export function invalidateContext(namespace = 'default') {
  const cur = states.get(namespace);
  if (cur) {
    console.log(`[ark-context] invalidated ns=${namespace} ${cur.contextId}`);
    states.delete(namespace);
  }
}

/** preflight / 调试用：拿某 namespace 的快照（默认 'default' 兼容旧调用） */
export function snapshot(namespace = 'default') {
  const cur = states.get(namespace);
  if (!cur) return { active: false };
  return {
    active: true,
    namespace,
    contextId: cur.contextId,
    hash: cur.hash,
    expiresInSec: Math.max(0, Math.floor((cur.expiresAt - Date.now()) / 1000)),
  };
}
