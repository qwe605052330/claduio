/**
 * server/lib/responses-session.js
 *
 * Responses API 多轮会话链的单用户实现。
 *
 * Claudio 是单用户、本机运行的私人电台，不需要 sessionId 隔离——
 * 进程内维护一个 globalLastResponseId 就够：
 *   - 第一轮 chat：no lastResponseId → think 发完整 prompt（instructions + input）
 *   - 第二轮起：has lastResponseId → think 只发本轮 input + previous_response_id，
 *               让 ARK 服务端自动补全历史和稳定前缀
 *
 * 这就是 Responses API 比 Chat API 省 token 的核心机制：
 *   - 历史轮次的 input + output、模型的 reasoning 都不再重发
 *   - 配合 caching=enabled 还能让稳定前缀走 ~1/4 全价
 *
 * 链断的几种情况：
 *   1. 服务重启（lastResponseId 内存清空）→ 自然新链
 *   2. 用户长时间不交互（默认 30 分钟无活动 → 主动 reset，避免接到太陈旧的链）
 *   3. previous_response_id 失效（>3 天或被删）→ ARK 4xx → brain-responses 自动 reset 重试
 *   4. 用户 / DJ 显式说"换个话题" → 留 reset() API 给以后接
 */

const SESSION_TTL_MS = Number(process.env.ARK_RESPONSES_SESSION_TTL_MS) || 30 * 60 * 1000;

let lastResponseId = null;
let lastTouchedAt = 0;
let resetCounter = 0; // 重置次数，便于 log 观察

/**
 * 拿到当前可复用的 lastResponseId。
 * 如果距上次活动超过 TTL，会主动清空——避免接到一条陈旧的链让模型困惑。
 */
export function getLastResponseId() {
  if (!lastResponseId) return null;
  if (Date.now() - lastTouchedAt > SESSION_TTL_MS) {
    console.log(
      `[responses-session] TTL 到期（${Math.round((Date.now() - lastTouchedAt) / 60000)}min 无活动），重置链`,
    );
    reset('ttl-expired');
    return null;
  }
  return lastResponseId;
}

/**
 * 把本轮成功的 response.id 存下来，下一轮做 previous_response_id。
 */
export function setLastResponseId(id) {
  if (!id) return;
  lastResponseId = id;
  lastTouchedAt = Date.now();
}

/**
 * 主动断链。理由：
 *   - 'ttl-expired'   长时间无活动
 *   - 'previous-invalid'  ARK 4xx 报 previous_response_id 不存在/失效
 *   - 'manual'        用户/调用方显式断
 *   - 'shutdown'      进程退出
 */
export function reset(reason = 'manual') {
  if (lastResponseId) {
    resetCounter += 1;
    console.log(`[responses-session] reset (#${resetCounter}, reason=${reason})`);
  }
  lastResponseId = null;
  lastTouchedAt = 0;
}

/**
 * 给 status / debug 用。
 */
export function snapshot() {
  return {
    lastResponseId,
    age_ms: lastResponseId ? Date.now() - lastTouchedAt : null,
    ttl_ms: SESSION_TTL_MS,
    reset_count: resetCounter,
  };
}
