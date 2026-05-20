/**
 * server/adapters/weather.js · 天气适配器（OpenWeather 免费档）
 *
 * 给上层 2 个能力：
 *   - now()         → 当前实况（温度、天气、风力）
 *   - today()       → 今日全天（最高 / 最低、白天概况、是否下雨）
 *
 * 依赖环境变量：
 *   OWM_KEY      OpenWeather 免费档 API key（https://openweathermap.org/api）
 *   OWM_LAT      纬度，例如 31.23
 *   OWM_LON      经度，例如 121.47
 *   OWM_CITY     城市名（仅用于显示，不参与请求）
 *
 * ⚠️ 关于 endpoint 选择：
 *   早期版本用 /data/3.0/onecall（One Call 3.0），但**那个不在免费档**——
 *   需要单独订阅 "One Call by Call" plan（要绑信用卡，免费 key 直调会 401）。
 *   现在改成两个完全免费的基础接口：
 *     GET /data/2.5/weather   当前实况
 *     GET /data/2.5/forecast  未来 5 天，3 小时步长
 *   两个接口拼起来效果接近 One Call，且不需要任何额外订阅。
 *
 * 没 key / 没 lat,lon 时所有方法返回 null，上层降级到从 user/today.md 读手填的天气行。
 *
 * 简单内存缓存 10 分钟——天气这种东西没必要每次启动都打 API。
 */

const WEATHER_URL = 'https://api.openweathermap.org/data/2.5/weather';
const FORECAST_URL = 'https://api.openweathermap.org/data/2.5/forecast';
const CACHE_MS = 10 * 60 * 1000;

let _cache = null; // { at, weather, forecast }

function cfg() {
  return {
    key: process.env.OWM_KEY,
    lat: process.env.OWM_LAT,
    lon: process.env.OWM_LON,
    city: process.env.OWM_CITY || '本地',
  };
}

async function fetchPair() {
  const c = cfg();
  if (!c.key || !c.lat || !c.lon) return null;
  if (_cache && Date.now() - _cache.at < CACHE_MS) return _cache;

  const qs = `lat=${encodeURIComponent(c.lat)}&lon=${encodeURIComponent(c.lon)}&units=metric&lang=zh_cn&appid=${c.key}`;
  const [wRes, fRes] = await Promise.all([
    fetch(`${WEATHER_URL}?${qs}`, { signal: AbortSignal.timeout(8000) }),
    fetch(`${FORECAST_URL}?${qs}`, { signal: AbortSignal.timeout(8000) }),
  ]);

  if (!wRes.ok) {
    const txt = await wRes.text().catch(() => '');
    throw new Error(`OWM weather HTTP ${wRes.status}: ${txt.slice(0, 120)}`);
  }
  if (!fRes.ok) {
    const txt = await fRes.text().catch(() => '');
    throw new Error(`OWM forecast HTTP ${fRes.status}: ${txt.slice(0, 120)}`);
  }

  const weather = await wRes.json();
  const forecast = await fRes.json();
  _cache = { at: Date.now(), weather, forecast };
  return _cache;
}

/**
 * @returns {Promise<null | { city: string, temp: number, desc: string, wind: string, icon: string }>}
 */
export async function now() {
  try {
    const data = await fetchPair();
    if (!data?.weather) return null;
    const c = cfg();
    const w = data.weather;
    return {
      city: c.city,
      temp: Math.round(w.main?.temp ?? 0),
      desc: w.weather?.[0]?.description || '',
      wind: windDesc(w.wind?.speed),
      icon: w.weather?.[0]?.icon || '',
    };
  } catch (err) {
    console.warn('[weather] now error:', err.message);
    return null;
  }
}

/**
 * @returns {Promise<null | {
 *   city: string,
 *   tempMin: number, tempMax: number,
 *   desc: string,           // 比如 "多云转阴"
 *   summary: string,        // 3 个时段的简要描述（早/午/晚）
 *   willRain: boolean,
 *   icon: string,
 * }>}
 */
export async function today() {
  try {
    const data = await fetchPair();
    if (!data?.forecast?.list?.length) return null;
    const c = cfg();

    const tzOffsetSec = data.forecast.city?.timezone ?? 8 * 3600; // 本地时区偏移（秒）
    const todayKey = localDateKey(Date.now() / 1000, tzOffsetSec);

    const todayItems = data.forecast.list.filter(
      (item) => localDateKey(item.dt, tzOffsetSec) === todayKey,
    );

    if (!todayItems.length) {
      // 今日已经过了 forecast 起点（罕见，比如启动时是 23:30）→ 退化用 weather + 明天首段
      return fallbackToday(data);
    }

    let min = Infinity;
    let max = -Infinity;
    let willRain = false;
    for (const it of todayItems) {
      const tMin = it.main?.temp_min ?? it.main?.temp;
      const tMax = it.main?.temp_max ?? it.main?.temp;
      if (tMin != null) min = Math.min(min, tMin);
      if (tMax != null) max = Math.max(max, tMax);
      if ((it.pop ?? 0) > 0.4 || /rain/i.test(it.weather?.[0]?.main || '')) {
        willRain = true;
      }
    }

    // summary：覆盖今日剩余的所有 3h 段位，相邻相同描述合并、最多 6 段
    const segments = [];
    for (const it of todayItems) {
      const h = hourOf(it.dt, tzOffsetSec);
      const desc = it.weather?.[0]?.description || '';
      const temp = Math.round(it.main?.temp ?? 0);
      // 相邻相同描述合并（保留前者，但更新温度成最新）
      const prev = segments[segments.length - 1];
      if (prev && prev.desc === desc) {
        prev.temp = temp;
        continue;
      }
      segments.push({ h, desc, temp });
      if (segments.length >= 6) break;
    }
    const summary = segments.map((s) => `${s.h}:00 ${s.desc} ${s.temp}°C`).join(' · ');

    // desc：首段→尾段不同就 "X 转 Y"，否则用首段
    const firstDesc = todayItems[0]?.weather?.[0]?.description || '';
    const lastDesc = todayItems[todayItems.length - 1]?.weather?.[0]?.description || '';
    const desc =
      firstDesc && lastDesc && firstDesc !== lastDesc
        ? `${firstDesc}转${lastDesc}`
        : firstDesc || lastDesc || data.weather?.weather?.[0]?.description || '';

    return {
      city: c.city,
      tempMin: Math.round(Number.isFinite(min) ? min : data.weather?.main?.temp ?? 0),
      tempMax: Math.round(Number.isFinite(max) ? max : data.weather?.main?.temp ?? 0),
      desc,
      summary,
      willRain,
      icon: todayItems[0]?.weather?.[0]?.icon || data.weather?.weather?.[0]?.icon || '',
    };
  } catch (err) {
    console.warn('[weather] today error:', err.message);
    return null;
  }
}

function fallbackToday(data) {
  const c = cfg();
  const w = data.weather;
  const t = Math.round(w?.main?.temp ?? 0);
  return {
    city: c.city,
    tempMin: Math.round(w?.main?.temp_min ?? t),
    tempMax: Math.round(w?.main?.temp_max ?? t),
    desc: w?.weather?.[0]?.description || '',
    summary: '',
    willRain: /rain/i.test(w?.weather?.[0]?.main || ''),
    icon: w?.weather?.[0]?.icon || '',
  };
}

function localDateKey(unixSec, tzOffsetSec) {
  // 把 UTC 时间戳偏到本地时区，再取 YYYY-MM-DD
  const d = new Date((unixSec + tzOffsetSec) * 1000);
  return d.toISOString().slice(0, 10);
}

function hourOf(unixSec, tzOffsetSec) {
  const d = new Date((unixSec + tzOffsetSec) * 1000);
  return d.getUTCHours().toString().padStart(2, '0');
}

function windDesc(mps) {
  if (mps == null) return '';
  const lvl = mps < 0.3 ? 0 : mps < 1.6 ? 1 : mps < 3.4 ? 2 : mps < 5.5 ? 3 : mps < 8.0 ? 4 : 5;
  return `风 ${lvl} 级`;
}

/** preflight 调它快速看是否就位 */
export async function status() {
  const c = cfg();
  if (!c.key) return { ok: false, reason: '未配 OWM_KEY' };
  if (!c.lat || !c.lon) return { ok: false, reason: '未配 OWM_LAT / OWM_LON' };
  try {
    const data = await fetchPair();
    if (!data?.weather) return { ok: false, reason: '响应缺 current weather' };
    const w = data.weather;
    return {
      ok: true,
      city: c.city,
      brief: `${c.city} · ${w.weather?.[0]?.description || '?'} ${Math.round(w.main?.temp ?? 0)}°C`,
    };
  } catch (err) {
    return { ok: false, reason: err.message.slice(0, 100) };
  }
}
