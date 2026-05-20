/**
 * server/adapters/geo.js · 自动地理定位
 *
 * 解决"OWM_LAT/LON/CITY 写死在 .env 里"的问题，让用户出差换城市也能跟着走。
 *
 * 三层兜底（按优先级）：
 *   1. .env 显式配 OWM_LAT/OWM_LON     —— 用户主动覆盖（VPN/代理/想固定坐标）
 *   2. data/geo.json 缓存（24h 内有效） —— 上次 IP 解析结果，避免每次启动都打 API
 *   3. 调 ip-api.com 实时解析            —— 免费、免注册、45次/分钟
 *   4. 全失败 → fallback 上海 (31.23, 121.47)
 *
 * 解析完后**把结果回填到 process.env.OWM_LAT/LON/CITY**，下游 weather.js
 * 一行代码不用改：它继续 process.env 拿，由本模块在启动时填好。
 *
 * 调用契约：
 *   - resolve()    在 startServer 顶部 await 一次
 *   - snapshot()   同步返回当前生效来源（preflight 用）
 *
 * 隐私说明：
 *   - 不传任何账号信息，仅 ip-api 自己看到我们的出口 IP（跟你浏览器访问任何
 *     网站的暴露面一样）
 *   - 缓存文件 data/geo.json 只存 lat/lon/city/at 时间戳，无 IP 原文
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');
const CACHE_PATH = resolve(ROOT, 'data', 'geo.json');
const CACHE_TTL_MS = 24 * 3600 * 1000; // 24h

// 兜底坐标（上海陆家嘴）—— IP 失败时不让 weather 直接挂掉
const FALLBACK = { lat: 31.23, lon: 121.47, city: '上海', source: 'fallback' };

let _snapshot = null; // { lat, lon, city, source, at }
let _resolving = null; // 并发去重：preflight 和 startServer 同时跑时，第二个等第一个

/**
 * 启动时调一次。把生效的 lat/lon/city 回填 process.env，下游 weather.js 直接用。
 *
 * **memoized**：本进程生命周期内多次调用是 noop。CLI 的 preflight、startServer
 * 的 preflight、startServer 自己 skipPreflight=true 分支都各自调一次也安全。
 *
 * @returns {Promise<{ lat: number, lon: number, city: string, source: string }>}
 */
export async function resolveGeo() {
  if (_snapshot) return _snapshot;
  if (_resolving) return _resolving;
  _resolving = _resolveOnce().finally(() => { _resolving = null; });
  return _resolving;
}

async function _resolveOnce() {
  // 1. .env 优先
  if (process.env.OWM_LAT && process.env.OWM_LON) {
    _snapshot = {
      lat: Number(process.env.OWM_LAT),
      lon: Number(process.env.OWM_LON),
      city: process.env.OWM_CITY || '本地',
      source: 'env',
      at: Date.now(),
    };
    return _snapshot;
  }

  // 2. cache（24h 内）
  const cached = await readCache();
  if (cached) {
    applyToEnv(cached);
    _snapshot = { ...cached, source: 'cache' };
    return _snapshot;
  }

  // 3. ip-api.com
  try {
    const fresh = await fetchFromIpApi();
    if (fresh) {
      await writeCache(fresh);
      applyToEnv(fresh);
      _snapshot = { ...fresh, source: 'ip-api' };
      console.log(
        `[geo] ip-api 解析成功 → ${fresh.city} (${fresh.lat}, ${fresh.lon})`,
      );
      return _snapshot;
    }
  } catch (err) {
    console.warn('[geo] ip-api 失败：', err.message);
  }

  // 4. 兜底
  applyToEnv(FALLBACK);
  _snapshot = { ...FALLBACK, at: Date.now() };
  console.warn(
    `[geo] 所有解析路径失败，降级到默认坐标 ${FALLBACK.city}（${FALLBACK.lat}, ${FALLBACK.lon}）`,
  );
  return _snapshot;
}

/** 同步读当前生效来源，preflight 展示用 */
export function snapshot() {
  return _snapshot;
}

// =========================================================================
// 实现细节
// =========================================================================

async function fetchFromIpApi() {
  // ip-api 免费档：HTTP（HTTPS 要付费），fields 精简到 4 个，单次 ~100B
  // 注意 status 字段：success / fail（fail 时 message 给原因，比如 'private range'）
  const url = 'http://ip-api.com/json/?fields=status,message,city,lat,lon';
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (j.status !== 'success') {
    throw new Error(`ip-api fail: ${j.message || 'unknown'}`);
  }
  return {
    lat: j.lat,
    lon: j.lon,
    city: j.city || '本地',
    at: Date.now(),
  };
}

async function readCache() {
  try {
    const raw = await readFile(CACHE_PATH, 'utf-8');
    const j = JSON.parse(raw);
    if (!j.at || Date.now() - j.at > CACHE_TTL_MS) return null;
    if (typeof j.lat !== 'number' || typeof j.lon !== 'number') return null;
    return j;
  } catch {
    return null;
  }
}

async function writeCache(geo) {
  try {
    await mkdir(dirname(CACHE_PATH), { recursive: true });
    await writeFile(CACHE_PATH, JSON.stringify(geo, null, 2));
  } catch (err) {
    console.warn('[geo] cache 写入失败：', err.message);
  }
}

function applyToEnv(geo) {
  // 注意：只覆盖未配的字段，已经在 .env 里写死的 LAT/LON 已经在 step 1 截走了，
  // 这里到达说明 .env 没配，可以放心写。
  process.env.OWM_LAT = String(geo.lat);
  process.env.OWM_LON = String(geo.lon);
  if (!process.env.OWM_CITY) process.env.OWM_CITY = geo.city;
}
