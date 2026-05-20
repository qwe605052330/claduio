/**
 * server/preflight.js · 启动体检
 *
 * 给 CLI 和 server/index.js 复用。每个检查项独立运行，并行起跑。
 * 输出统一形态：{ key, label, level, detail?, brief?, ms }
 *   level: 'ok' | 'warn' | 'bad'
 *
 * 单独跑某一项时也能用——CLI status 子命令会拆开调。
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { status as ncmStatus, dailyRecommendations } from './adapters/ncm.js';
import { status as weatherStatus } from './adapters/weather.js';
import { status as feishuStatus } from './adapters/feishu.js';
import { status as doubaoTtsStatus } from './lib/doubao-tts.js';
import { resolveGeo, snapshot as geoSnapshot } from './adapters/geo.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const NCM_DUMP_PATH = resolve(ROOT, 'user/raw/ncm-dump.json');
const PREFS_PATH = resolve(ROOT, 'user/preferences.md');

// =========================================================================
// 颜色（无依赖）
// =========================================================================

const c = (s, code) => `\x1b[${code}m${s}\x1b[0m`;
export const C = {
  dim: (s) => c(s, 90),
  red: (s) => c(s, 31),
  green: (s) => c(s, 32),
  yellow: (s) => c(s, 33),
  cyan: (s) => c(s, 36),
  bold: (s) => c(s, 1),
};

// =========================================================================
// 单项检查
// =========================================================================

async function timed(fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    return { ...r, ms: Date.now() - t0 };
  } catch (err) {
    return { level: 'bad', detail: err.message, ms: Date.now() - t0 };
  }
}

const checks = {
  brain: () =>
    timed(async () => {
      const has = process.env.ARK_API_KEY && process.env.ARK_MODEL;
      return has
        ? { level: 'ok', label: 'brain', brief: process.env.ARK_MODEL }
        : { level: 'bad', label: 'brain', detail: '缺 ARK_API_KEY / ARK_MODEL' };
    }),

  arkCache: () =>
    timed(async () => {
      return { level: 'ok', label: 'ark cache', brief: '懒创建  ttl=86400s' };
    }),

  ncm: () =>
    timed(async () => {
      const ns = await ncmStatus();
      if (!ns.loggedIn) {
        return { level: 'warn', label: 'ncm', detail: '未登录 → 跑 npm run dump-ncm 或填 .env NCM_COOKIE' };
      }
      // 从 ncm-dump.json 读统计（避免 preflight 时打 N 次网络）
      let stat = '';
      if (existsSync(NCM_DUMP_PATH)) {
        try {
          const j = JSON.parse(await readFile(NCM_DUMP_PATH, 'utf-8'));
          const nick = j.user?.nickname || '?';
          const pl = j.playlists?.length || 0;
          const liked = j.likes?.ids?.length || j.likes?.songs?.length || 0;
          const artists = j.followedArtists?.length || 0;
          stat = `登录态 user=${nick}  自建歌单 ${pl}  红心 ${liked}  关注歌手 ${artists}`;
        } catch {
          stat = '登录态';
        }
      } else {
        stat = '登录态  (未 dump，跑 npm run dump-ncm 看完整画像)';
      }
      return { level: 'ok', label: 'ncm', brief: stat };
    }),

  dailyPool: () =>
    timed(async () => {
      const songs = await dailyRecommendations();
      if (songs.length === 0) {
        return { level: 'warn', label: 'daily pool', detail: '拉取失败或未登录' };
      }
      const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
      return { level: 'ok', label: 'daily pool', brief: `${songs.length} 首已就位 · ${day}` };
    }),

  geo: () =>
    timed(async () => {
      // runAll 顶部已经 await resolveGeo()，这里同步读快照即可
      const g = geoSnapshot();
      if (!g) {
        return { level: 'warn', label: 'geo', detail: '未解析（极端情况）' };
      }
      const tag =
        g.source === 'env'
          ? 'env 写死'
          : g.source === 'cache'
            ? 'IP 缓存'
            : g.source === 'ip-api'
              ? 'IP 实时'
              : '默认兜底';
      return {
        level: g.source === 'fallback' ? 'warn' : 'ok',
        label: 'geo',
        brief: `${g.city} (${g.lat}, ${g.lon})  ${tag}`,
      };
    }),

  weather: () =>
    timed(async () => {
      const s = await weatherStatus();
      if (!s.ok) {
        return { level: 'warn', label: 'weather', detail: s.reason };
      }
      return { level: 'ok', label: 'weather', brief: s.brief };
    }),

  feishu: () =>
    timed(async () => {
      const s = await feishuStatus();
      return s.ok
        ? { level: 'ok', label: 'feishu', brief: s.brief }
        : { level: 'warn', label: 'feishu', detail: s.reason };
    }),

  prefs: () =>
    timed(async () => {
      if (!existsSync(PREFS_PATH)) {
        return { level: 'warn', label: 'preferences', detail: '没找到 user/preferences.md，使用默认值' };
      }
      return { level: 'ok', label: 'preferences', brief: 'user/preferences.md' };
    }),

  pwaDist: () =>
    timed(async () => {
      const distDir = resolve(ROOT, 'pwa', 'dist');
      const has = existsSync(resolve(distDir, 'index.html'));
      return has
        ? { level: 'ok', label: 'pwa dist', brief: 'pwa/dist/index.html' }
        : { level: 'warn', label: 'pwa dist', detail: 'dev 走 vite，或先 npm run build' };
    }),

  doubaoTts: () =>
    timed(async () => {
      const s = doubaoTtsStatus();
      return s.ok
        ? { level: 'ok', label: 'doubao tts', brief: `${s.brief} ${s.emotion || ''}` }
        : { level: 'warn', label: 'doubao tts', detail: s.detail || '未配置（将降级到浏览器语音）' };
    }),
};

// =========================================================================
// 跑全套
// =========================================================================

/**
 * @returns {Promise<Array<{ key, label, level, detail?, brief?, ms }>>}
 */
export async function runAll() {
  // geo 必须先于 weather 跑：weather.cfg() 同步读 process.env，所以 LAT/LON
  // 得在 preflight 之前填好（resolveGeo 是 memoized，重复调免费）
  await resolveGeo();
  const entries = await Promise.all(
    Object.entries(checks).map(async ([key, fn]) => {
      const r = await fn();
      return { key, ...r };
    }),
  );
  return entries;
}

/** 把结果 render 成 CLI 那种 ✓/⚠/× 形态 */
export function render(results) {
  const ICON = { ok: C.green('✓'), warn: C.yellow('⚠'), bad: C.red('×') };
  return results
    .map((r) => {
      const head = `  ${ICON[r.level]} ${r.label.padEnd(14)}`;
      const body = r.brief
        ? r.brief
        : r.detail
          ? C.dim(r.detail)
          : '';
      const ms = C.dim(`(${r.ms}ms)`.padStart(9));
      return `${head}${body}  ${ms}`;
    })
    .join('\n');
}

/** 是否所有"硬"组件就位（brain / pwa 之类不能为 bad） */
export function fatal(results) {
  return results.some((r) => r.level === 'bad' && ['brain'].includes(r.key));
}
