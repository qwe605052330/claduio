/**
 * server/adapters/feishu.js · 飞书日历适配器
 *
 * 给上层 4 个能力：
 *   - status()                preflight：app/auth 是否就位
 *   - buildAuthorizeUrl(state) 拼 OAuth 跳转 URL
 *   - exchangeCode(code)      callback 拿 code 换 user token，落盘
 *   - listToday()             拿今日所有日历事件（自动续期 user token）
 *
 * 依赖环境变量：
 *   FEISHU_APP_ID
 *   FEISHU_APP_SECRET
 *   FEISHU_REDIRECT_URI       默认 http://127.0.0.1:8787/api/feishu/callback
 *
 * Token 存放：
 *   data/feishu-token.json    user_access_token + refresh_token + expires_at
 *
 * 飞书文档：
 *   - 自建应用 OAuth：https://open.feishu.cn/document/server-docs/authentication-management/login-state-management/web-application-login
 *   - 日历列表：     https://open.feishu.cn/document/server-docs/calendar-v4/calendar/list
 *   - 事件查询：     https://open.feishu.cn/document/server-docs/calendar-v4/calendar-event/list
 *
 * 权限范围（必须在飞书后台「应用权限」勾选）：
 *   calendar:calendar:readonly
 *   calendar:calendar.event:readonly
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');
const TOKEN_PATH = resolve(ROOT, 'data', 'feishu-token.json');

const FEISHU_BASE = 'https://open.feishu.cn/open-apis';
const DEFAULT_REDIRECT = 'http://127.0.0.1:8787/api/feishu/callback';

// 应用 token 缓存（2 小时过期，提前 5 分钟刷新）
let _appTokenCache = null; // { token, expiresAt }
// 用户 token 内存缓存（落盘后第二次调用就走这个）
let _userTokenCache = null; // { user_access_token, refresh_token, expires_at, refresh_expires_at, name? }

// =========================================================================
// 网络层：飞书 endpoint 在国内时不时撞 ECONNRESET / TLS reset，加重试
// =========================================================================

const TRANSIENT_CAUSES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function isTransient(err) {
  if (!err) return false;
  const code = err.cause?.code || err.code;
  if (code && TRANSIENT_CAUSES.has(code)) return true;
  const msg = (err.cause?.message || err.message || '').toLowerCase();
  return (
    msg.includes('socket disconnected') ||
    msg.includes('client network socket disconnected') ||
    msg.includes('aborted') ||
    msg.includes('fetch failed')
  );
}

async function fetchWithRetry(url, init = {}, opts = {}) {
  const { retries = 2, baseDelayMs = 300, perTryTimeoutMs = 8000 } = opts;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: init.signal || AbortSignal.timeout(perTryTimeoutMs),
      });
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries && isTransient(err)) {
        const wait = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// =========================================================================
// 配置
// =========================================================================

function cfg() {
  return {
    appId: process.env.FEISHU_APP_ID,
    appSecret: process.env.FEISHU_APP_SECRET,
    redirectUri: process.env.FEISHU_REDIRECT_URI || DEFAULT_REDIRECT,
  };
}

function configured() {
  const c = cfg();
  return Boolean(c.appId && c.appSecret);
}

// =========================================================================
// App access token
// =========================================================================

async function getAppAccessToken() {
  const c = cfg();
  if (!configured()) throw new Error('未配 FEISHU_APP_ID / FEISHU_APP_SECRET');
  if (_appTokenCache && _appTokenCache.expiresAt > Date.now() + 5 * 60 * 1000) {
    return _appTokenCache.token;
  }
  const res = await fetchWithRetry(`${FEISHU_BASE}/auth/v3/app_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: c.appId, app_secret: c.appSecret }),
  });
  const j = await res.json();
  if (j.code !== 0) {
    throw new Error(`app_access_token 失败：code=${j.code} msg=${j.msg}`);
  }
  _appTokenCache = {
    token: j.app_access_token,
    expiresAt: Date.now() + (j.expire || 7200) * 1000,
  };
  return _appTokenCache.token;
}

// =========================================================================
// User token 持久化
// =========================================================================

async function loadUserToken() {
  if (_userTokenCache) return _userTokenCache;
  if (!existsSync(TOKEN_PATH)) return null;
  try {
    const j = JSON.parse(await readFile(TOKEN_PATH, 'utf-8'));
    _userTokenCache = j;
    return j;
  } catch {
    return null;
  }
}

async function saveUserToken(t) {
  _userTokenCache = t;
  await mkdir(dirname(TOKEN_PATH), { recursive: true });
  await writeFile(TOKEN_PATH, JSON.stringify(t, null, 2));
}

/**
 * 主接口：返回一个有效的 user_access_token，必要时自动 refresh。
 * 如果用户没授权过 / refresh_token 也过期了 → 抛错，由上层提示重跑 claudio feishu auth。
 */
async function getValidUserAccessToken() {
  const t = await loadUserToken();
  if (!t) throw new Error('未授权，跑 `claudio feishu auth` 走一次浏览器授权');

  // user_access_token 还有 5 分钟以上 → 直接用
  if (t.expires_at && t.expires_at > Date.now() + 5 * 60 * 1000) {
    return t.user_access_token;
  }

  // refresh_token 也过期 → 必须重新走授权
  if (t.refresh_expires_at && t.refresh_expires_at < Date.now()) {
    throw new Error('refresh_token 已过期（默认 30 天），跑 `claudio feishu auth` 重新授权');
  }

  // 用 refresh_token 续
  const appToken = await getAppAccessToken();
  const res = await fetchWithRetry(`${FEISHU_BASE}/authen/v1/refresh_access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: t.refresh_token }),
  });
  const j = await res.json();
  if (j.code !== 0) {
    throw new Error(`refresh_access_token 失败：code=${j.code} msg=${j.msg}`);
  }
  const next = mergeTokenResponse(t, j.data);
  await saveUserToken(next);
  return next.user_access_token;
}

function mergeTokenResponse(prev, data) {
  const now = Date.now();
  return {
    user_access_token: data.access_token,
    refresh_token: data.refresh_token || prev?.refresh_token,
    expires_at: now + (data.expires_in || 7200) * 1000,
    refresh_expires_at: now + (data.refresh_expires_in || 30 * 24 * 3600) * 1000,
    open_id: data.open_id || prev?.open_id,
    union_id: data.union_id || prev?.union_id,
    name: data.name || prev?.name,
    avatar_url: data.avatar_url || prev?.avatar_url,
    granted_at: prev?.granted_at || new Date().toISOString(),
  };
}

// =========================================================================
// OAuth - 拼授权 URL + code 换 token
// =========================================================================

const DEFAULT_SCOPES = [
  'calendar:calendar:readonly',
  'calendar:calendar.event:readonly',
];

export function buildAuthorizeUrl({ state = '', scopes = DEFAULT_SCOPES } = {}) {
  const c = cfg();
  if (!configured()) throw new Error('未配 FEISHU_APP_ID / FEISHU_APP_SECRET');
  const qs = new URLSearchParams({
    app_id: c.appId,
    redirect_uri: c.redirectUri,
    scope: scopes.join(' '),
    state,
    // response_type: 'code', // authen/v1/index 默认就是 code，省略也行
  });
  return `${FEISHU_BASE}/authen/v1/index?${qs.toString()}`;
}

/**
 * 飞书 OAuth callback 收到 code 后调它，落盘 token。
 * @param {string} code
 * @returns {Promise<{ name: string, expires_at: number }>}
 */
export async function exchangeCode(code) {
  if (!code) throw new Error('callback 没带 code');
  const appToken = await getAppAccessToken();
  const res = await fetchWithRetry(`${FEISHU_BASE}/authen/v1/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ grant_type: 'authorization_code', code }),
  });
  const j = await res.json();
  if (j.code !== 0) {
    throw new Error(`access_token 失败：code=${j.code} msg=${j.msg}`);
  }
  const t = mergeTokenResponse(null, j.data);
  await saveUserToken(t);
  return { name: t.name || '(未知)', expires_at: t.expires_at };
}

// =========================================================================
// 拉日历事件
// =========================================================================

/**
 * 拉今日所有日历的事件，按开始时间排序。
 * 返回结构：[{ summary, start: ISOString, end: ISOString, location, attendee_count }]
 */
export async function listToday() {
  if (!configured()) return null;

  const userToken = await getValidUserAccessToken();

  // 1) 拿日历列表
  const calRes = await fetchWithRetry(`${FEISHU_BASE}/calendar/v4/calendars`, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  const calJ = await calRes.json();
  if (calJ.code !== 0) {
    throw new Error(`/calendars code=${calJ.code} msg=${calJ.msg}`);
  }
  const calendars = calJ.data?.calendar_list || [];
  if (!calendars.length) return [];

  // 2) 算今日 [00:00, 24:00) 的 unix 秒（按本地时区，本机 timezone）
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start.getTime() + 24 * 3600 * 1000);
  const startSec = Math.floor(start.getTime() / 1000);
  const endSec = Math.floor(end.getTime() / 1000);

  // 3) 并发拉每个日历的事件
  const all = (
    await Promise.all(
      calendars.map(async (cal) => {
        const qs = new URLSearchParams({
          start_time: String(startSec),
          end_time: String(endSec),
          page_size: '50',
        });
        const r = await fetchWithRetry(
          `${FEISHU_BASE}/calendar/v4/calendars/${cal.calendar_id}/events?${qs}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        const jj = await r.json();
        if (jj.code !== 0) {
          console.warn(`[feishu] calendar ${cal.summary || cal.calendar_id} 拉事件失败 code=${jj.code} msg=${jj.msg}`);
          return [];
        }
        const items = jj.data?.items || [];
        return items.map((ev) => normalizeEvent(ev, cal));
      }),
    )
  ).flat();

  // 4) 过滤掉已取消、按开始时间排序
  return all
    .filter((e) => e && !e.cancelled && e.start && e.end)
    .sort((a, b) => +new Date(a.start) - +new Date(b.start));
}

function normalizeEvent(ev, cal) {
  // 飞书事件的 start/end 是 { date: 'YYYY-MM-DD' } 全天事件 或 { timestamp: '...' } 秒
  // 这里统一成 ISO 字符串
  const tsStart = parseFeishuTime(ev.start_time);
  const tsEnd = parseFeishuTime(ev.end_time);
  return {
    summary: ev.summary || '(无标题)',
    start: tsStart,
    end: tsEnd,
    allDay: Boolean(ev.start_time?.date && !ev.start_time?.timestamp),
    location: ev.location?.name || '',
    cancelled: ev.status === 'cancelled',
    organizer: ev.organizer_calendar_id || '',
    attendee_count: ev.attendees_count || 0,
    calendarName: cal.summary || '',
    eventId: ev.event_id,
  };
}

function parseFeishuTime(t) {
  if (!t) return null;
  if (t.timestamp) return new Date(Number(t.timestamp) * 1000).toISOString();
  if (t.date) return new Date(t.date + 'T00:00:00').toISOString();
  return null;
}

// =========================================================================
// preflight 用
// =========================================================================

/**
 * @returns {Promise<{ ok: boolean, level: 'ok'|'warn', reason?: string, brief?: string }>}
 */
export async function status() {
  if (!configured()) {
    return { ok: false, level: 'warn', reason: '未配 FEISHU_APP_ID/SECRET，今日日程从 user/today.md 读' };
  }
  const t = await loadUserToken();
  if (!t) {
    return { ok: false, level: 'warn', reason: 'app 已配但未授权，跑 `claudio feishu auth`' };
  }
  if (t.refresh_expires_at && t.refresh_expires_at < Date.now()) {
    return { ok: false, level: 'warn', reason: 'refresh_token 已过期，重跑 `claudio feishu auth`' };
  }
  // 试着续一次（如果 user_access_token 还有效就直接返回，不浪费一次 refresh）
  try {
    await getValidUserAccessToken();
    const remainDays = Math.max(0, Math.round((t.refresh_expires_at - Date.now()) / 86400000));
    return {
      ok: true,
      level: 'ok',
      brief: `已授权 user=${t.name || '?'}  refresh_token 还剩 ${remainDays}d`,
    };
  } catch (err) {
    return { ok: false, level: 'warn', reason: err.message.slice(0, 80) };
  }
}

// =========================================================================
// 导出
// =========================================================================

export { configured };
