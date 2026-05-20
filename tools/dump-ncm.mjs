#!/usr/bin/env node
/**
 * dump-ncm.mjs · 网易云品味原料导出
 *
 * 用途：从网易云**完整**抓取你的歌单（每个歌单的全部曲目）/ 听歌排行 /
 *      "我喜欢的音乐"（展开成歌曲明细）/ 关注的歌手（全部，分页），
 *      产出两个文件供 LLM 喂料：
 *        user/raw/ncm-dump.json    机器读
 *        user/raw/ncm-summary.md   人 / LLM 读
 *      同时把登录得到的 cookie 持久化到：
 *        data/ncm-cookie.json
 *      之后 server/adapters/ncm.js 会自动复用这份 cookie，无需再扫码。
 *
 *      注意：本脚本不再做任何"前 N 个 / 前 M 首"的截断。如果你的歌单非常多，
 *      整体耗时会随 playlist 数量线性增长（每个歌单 ~150ms 间隔）。
 *
 * 实现：直接调网易云官方 weapi 接口，加密协议在 server/lib/weapi.js。
 *
 * 跑法：
 *   node tools/dump-ncm.mjs
 *   # 跟着提示扫码（用网易云手机 App 扫）
 *   # 或预先把 cookie 字符串塞进环境变量：
 *   #   $env:NCM_COOKIE="MUSIC_U=xxx; __csrf=yyy"; node tools/dump-ncm.mjs
 */

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import {
  weapiRequest,
  createCookieJar,
} from '../server/lib/weapi.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const RAW_OUT_DIR = resolve(PROJECT_ROOT, 'user/raw');
const COOKIE_PATH = resolve(PROJECT_ROOT, 'data/ncm-cookie.json');

// =========================================================================
// Cookie jar：先尝试读持久化文件，再读环境变量
// =========================================================================

const jar = createCookieJar();

async function bootstrapCookie() {
  // 1) 尝试读 data/ncm-cookie.json
  try {
    const txt = await readFile(COOKIE_PATH, 'utf-8');
    const saved = JSON.parse(txt);
    for (const [k, v] of Object.entries(saved)) jar.set(k, v);
    if (jar.isLoggedIn()) console.log(`[cookie] 复用 ${COOKIE_PATH}`);
  } catch {
    /* 没有持久化文件，跳过 */
  }
  // 2) 环境变量覆盖（高于持久化文件）
  if (process.env.NCM_COOKIE) {
    jar.ingestString(process.env.NCM_COOKIE);
    console.log('[cookie] 用 NCM_COOKIE 环境变量覆盖');
  }
}

const api = (path, payload = {}) => weapiRequest(path, payload, jar);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// =========================================================================
// 二维码登录
// =========================================================================

async function qrLogin() {
  console.log('\n[登录] 申请二维码...');
  const k = await api('/login/qrcode/unikey', { type: 1 });
  const unikey = k.unikey;
  if (!unikey) throw new Error('拿不到 qr unikey：' + JSON.stringify(k));

  const qrUrl = `https://music.163.com/login?codekey=${unikey}`;
  console.log('[登录] 请用网易云音乐 App 扫码登录');
  console.log('         URL: ' + qrUrl);

  await renderQR(qrUrl);

  process.stdout.write('[登录] 等待扫码');
  let lastCode = 0;
  while (true) {
    await sleep(2000);
    const s = await api('/login/qrcode/client/login', { key: unikey, type: 1 });
    if (s.code !== lastCode) {
      lastCode = s.code;
      const tag =
        { 800: '已过期', 801: '等扫码', 802: '已扫码·待确认', 803: '登录成功' }[s.code] || s.code;
      process.stdout.write(`\n[登录] ${tag}`);
    } else {
      process.stdout.write('.');
    }
    if (s.code === 803) {
      console.log('\n[登录] ✓ MUSIC_U cookie 已写入会话');
      return;
    }
    if (s.code === 800) throw new Error('二维码已过期，请重跑脚本');
  }
}

async function renderQR(url) {
  try {
    const qrcode = (await import('qrcode-terminal')).default;
    console.log('');
    qrcode.generate(url, { small: true });
    console.log('');
    return;
  } catch {}
  const imgUrl =
    'https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=' + encodeURIComponent(url);
  console.log('[登录] 终端里没法画二维码，已尝试在浏览器打开图：');
  console.log('         ' + imgUrl);
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '""', imgUrl], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [imgUrl], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [imgUrl], { detached: true, stdio: 'ignore' }).unref();
  }
  console.log('         （浏览器没自动开就手动复制 URL）');
}

function tryCli(cmd, args) {
  try {
    const r = spawnSync(cmd, args, {
      stdio: ['ignore', 'inherit', 'ignore'],
      shell: process.platform === 'win32',
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

// =========================================================================
// 业务接口
// =========================================================================

const ncm = {
  loginStatus: () => api('/w/nuser/account/get', {}),
  userPlaylist: (uid, limit = 100, offset = 0) =>
    api('/user/playlist', { uid, limit, offset, includeVideo: true }),
  // n 给到 100k：单歌单要全拉，s=0 关闭收藏者前 8 名提取（节省返回体）
  playlistDetail: (id) => api('/v6/playlist/detail', { id, n: 100000, s: 0, t: -1 }),
  userRecord: (uid, type) => api('/v1/play/record', { uid, type }),
  likeList: (uid) => api('/song/like/get', { uid }),
  artistSublist: (limit = 100, offset = 0) => api('/artist/sublist', { limit, offset, total: true }),
  /** 把 song id 数组批量解析成 { id, name, ar, al } */
  songsDetail: (ids) =>
    api('/v3/song/detail', { c: JSON.stringify(ids.map((id) => ({ id }))) }),
};

// =========================================================================
// 通用分页
// =========================================================================

/**
 * 通用分页 helper。
 * @param {(limit:number, offset:number) => Promise<any>} fetcher
 * @param {string} dataKey  返回体里数组字段的 key（playlist / data 等）
 * @param {string} label    打印用
 * @param {number} pageSize
 */
async function paginate(fetcher, dataKey, label, pageSize = 100) {
  const all = [];
  let offset = 0;
  while (true) {
    const resp = await fetcher(pageSize, offset);
    const items = resp?.[dataKey] || [];
    all.push(...items);
    process.stdout.write(`\r        ${label}: ${all.length}`);
    const more = resp?.more ?? resp?.hasMore;
    if (items.length < pageSize || more === false) break;
    offset += pageSize;
    await sleep(150);
  }
  process.stdout.write('\n');
  return all;
}

/**
 * 把 likes 那种 ids 数组分批 expand 成完整歌曲信息。
 */
async function expandSongs(ids) {
  if (!ids?.length) return [];
  const out = [];
  const BATCH = 500;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    try {
      const resp = await ncm.songsDetail(slice);
      const songs = (resp.songs || []).map((s) => ({
        id: s.id,
        name: s.name,
        artists: (s.ar || []).map((a) => a.name),
        album: s.al?.name,
      }));
      out.push(...songs);
    } catch (e) {
      console.log(`\n        批 ${i}-${i + slice.length} 解析失败：${e.message}`);
    }
    process.stdout.write(`\r        红心展开: ${out.length}/${ids.length}`);
    await sleep(200);
  }
  process.stdout.write('\n');
  return out;
}

// =========================================================================
// 主流程
// =========================================================================

async function main() {
  await bootstrapCookie();

  // 验证 cookie 是否还有效；无效就重登
  let profile = null;
  if (jar.isLoggedIn()) {
    try {
      const r = await ncm.loginStatus();
      profile = r.profile;
      if (!profile?.userId) throw new Error('cookie 失效');
      console.log(`[cookie] 有效，用户：${profile.nickname}`);
    } catch {
      console.log('[cookie] 失效或无效，走二维码登录');
      profile = null;
    }
  }
  if (!profile) {
    await qrLogin();
    const r = await ncm.loginStatus();
    profile = r.profile;
    if (!profile?.userId) {
      throw new Error('登录后仍取不到 profile：' + JSON.stringify(r).slice(0, 200));
    }
  }

  // 立刻持久化 cookie，让 server 能用
  await persistCookie();

  const uid = profile.userId;
  console.log(`\n[拉取] 用户：${profile.nickname} (uid: ${uid})`);

  const t0 = Date.now();

  console.log('[拉取] 我的歌单（全部，分页）...');
  const playlistListAll = await paginate(
    (limit, offset) => ncm.userPlaylist(uid, limit, offset),
    'playlist',
    '我的歌单',
    100,
  );

  // 只保留自建歌单（pl.creator.userId === uid）。
  // 收藏的别人的歌单不算"我的品味"——是别人的品味，剔除。
  const playlistList = playlistListAll.filter((pl) => pl.creator?.userId === uid);
  const skipped = playlistListAll.length - playlistList.length;
  console.log(
    `        自建 ${playlistList.length} 个，跳过收藏 ${skipped} 个`,
  );
  if (skipped > 0) {
    const skippedNames = playlistListAll
      .filter((pl) => pl.creator?.userId !== uid)
      .map((pl) => `${pl.name}（by ${pl.creator?.nickname}）`);
    for (const name of skippedNames) console.log('          - ' + name);
  }

  console.log(`[拉取] 逐个自建歌单的完整曲目详情（共 ${playlistList.length} 个）...`);
  const playlistDetails = [];
  for (const [i, pl] of playlistList.entries()) {
    try {
      const detail = await ncm.playlistDetail(pl.id);
      const tracks = (detail.playlist?.tracks || []).map((t) => ({
        id: t.id,
        name: t.name,
        artists: (t.ar || []).map((a) => a.name),
        album: t.al?.name,
      }));
      playlistDetails.push({
        id: pl.id,
        name: pl.name,
        description: pl.description || '',
        trackCount: pl.trackCount,
        creator: pl.creator?.nickname,
        isMine: pl.creator?.userId === uid,
        tracks,
      });
      const tag = `${i + 1}/${playlistList.length} · ${pl.name}（${tracks.length}/${pl.trackCount}）`;
      process.stdout.write('\r        ' + tag.padEnd(72).slice(0, 72));
      await sleep(150);
    } catch (e) {
      console.log(`\n        歌单 ${pl.name} 拉取失败：${e.message}`);
    }
  }
  process.stdout.write('\n');

  console.log('[拉取] 听歌排行（最近一周）...');
  const recordWeek = await ncm.userRecord(uid, 1).catch((e) => {
    console.log('        失败：' + e.message + '（账户可能未公开听歌记录）');
    return { weekData: [] };
  });

  console.log('[拉取] 听歌排行（所有时间）...');
  const recordAll = await ncm.userRecord(uid, 0).catch(() => ({ allData: [] }));

  console.log('[拉取] 我喜欢的音乐 id 列表...');
  const likeList = await ncm.likeList(uid).catch(() => ({ ids: [] }));
  const likeIds = likeList.ids || [];
  console.log(`        ${likeIds.length} 首`);

  console.log('[拉取] 展开"我喜欢的音乐"为歌曲详情...');
  const likedSongs = await expandSongs(likeIds);

  console.log('[拉取] 关注的歌手（全部，分页）...');
  const followedArtistsRaw = await paginate(
    (limit, offset) => ncm.artistSublist(limit, offset),
    'data',
    '关注歌手',
    100,
  );

  const dump = {
    fetchedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    user: {
      userId: profile.userId,
      nickname: profile.nickname,
      signature: profile.signature,
      gender: profile.gender,
      city: profile.city,
    },
    playlists: playlistDetails,
    record: {
      week: (recordWeek.weekData || []).map(formatRecordItem),
      all: (recordAll.allData || []).map(formatRecordItem),
    },
    likes: {
      ids: likeIds,
      songs: likedSongs,
    },
    followedArtists: followedArtistsRaw.map((a) => ({
      id: a.id,
      name: a.name,
      albumSize: a.albumSize,
      musicSize: a.musicSize,
    })),
  };

  await mkdir(RAW_OUT_DIR, { recursive: true });
  const jsonPath = resolve(RAW_OUT_DIR, 'ncm-dump.json');
  const mdPath = resolve(RAW_OUT_DIR, 'ncm-summary.md');
  await writeFile(jsonPath, JSON.stringify(dump, null, 2), 'utf-8');
  await writeFile(mdPath, renderMarkdown(dump), 'utf-8');

  console.log('\n[完成] 产出：');
  console.log('  ' + jsonPath);
  console.log('  ' + mdPath);
  console.log('  ' + COOKIE_PATH + '   (cookie，server 会复用)');
  console.log('\n下一步：把 ncm-summary.md 喂给文字模型，让它帮你起草 user/taste.md。\n');
}

async function persistCookie() {
  await mkdir(dirname(COOKIE_PATH), { recursive: true });
  await writeFile(COOKIE_PATH, JSON.stringify(jar.snapshot(), null, 2), 'utf-8');
}

function formatRecordItem(it) {
  return {
    name: it.song?.name,
    artists: (it.song?.ar || []).map((a) => a.name),
    album: it.song?.al?.name,
    playCount: it.playCount,
    score: it.score,
  };
}

// =========================================================================
// markdown 渲染
// =========================================================================

function renderMarkdown(d) {
  const L = [];
  const likedSongs = d.likes?.songs || [];
  const likedIdsLen = d.likes?.ids?.length || 0;

  L.push('# 我的网易云数据快照（完整版）');
  L.push('');
  L.push(`> 抓取时间：${d.fetchedAt}　|　耗时 ${(d.elapsedMs / 1000).toFixed(1)}s`);
  L.push(`> 用户：${d.user.nickname}（uid: ${d.user.userId}）`);
  if (d.user.signature) L.push(`> 签名：${d.user.signature}`);
  L.push('');
  L.push('**数据规模**');
  L.push('');
  L.push(`- 歌单：${d.playlists.length} 个`);
  L.push(`- 我喜欢的音乐：${likedIdsLen} 首（已展开 ${likedSongs.length} 首明细）`);
  L.push(`- 关注歌手：${d.followedArtists.length}`);
  L.push(`- 听歌排行 · 周：${d.record.week.length} · 全部时间：${d.record.all.length}`);
  L.push('');
  L.push('---');
  L.push('');

  L.push('## 1. 听歌排行 · 最近一周');
  L.push('');
  if (!d.record.week.length) {
    L.push('_（无数据，可能账号听歌记录未公开）_');
  } else {
    for (const it of d.record.week) {
      L.push(`- **${it.name}** — ${(it.artists || []).join(' / ')}　_播放 ${it.playCount} 次_`);
    }
  }
  L.push('');

  L.push('## 2. 听歌排行 · 所有时间');
  L.push('');
  if (!d.record.all.length) {
    L.push('_（无数据）_');
  } else {
    for (const it of d.record.all) {
      L.push(`- **${it.name}** — ${(it.artists || []).join(' / ')}　_播放 ${it.playCount} 次_`);
    }
  }
  L.push('');

  L.push(`## 3. 我喜欢的音乐（${likedSongs.length} 首）`);
  L.push('');
  if (likedSongs.length) {
    const byArtist = new Map();
    for (const s of likedSongs) {
      for (const a of s.artists || []) {
        if (!byArtist.has(a)) byArtist.set(a, []);
        byArtist.get(a).push(s.name);
      }
    }
    const sortedArtists = [...byArtist.entries()].sort((a, b) => b[1].length - a[1].length);
    L.push('### 3.1 红心数 ≥ 2 的艺人（按收藏数倒序）');
    L.push('');
    const heavy = sortedArtists.filter(([, ss]) => ss.length >= 2);
    if (!heavy.length) L.push('_（每位艺人都只收藏了 1 首）_');
    for (const [name, songs] of heavy) {
      const head = songs.slice(0, 8).join('、');
      const tail = songs.length > 8 ? `… 还有 ${songs.length - 8} 首` : '';
      L.push(`- **${name}**（${songs.length} 首）：${head}${tail}`);
    }
    L.push('');
    L.push('### 3.2 红心完整列表');
    L.push('');
    for (const s of likedSongs) {
      L.push(`- ${s.name} — ${(s.artists || []).join(' / ')}`);
    }
  } else {
    L.push('_（未拿到红心明细）_');
  }
  L.push('');

  L.push(`## 4. 我的歌单（${d.playlists.length} 个）`);
  L.push('');
  for (const pl of d.playlists) {
    L.push(`### ${pl.isMine ? '🟢 自建' : '⚪ 收藏'} · ${pl.name}（${pl.trackCount} 首）`);
    if (pl.description) L.push(`> ${pl.description.replace(/\n/g, ' ')}`);
    L.push('');
    if (pl.tracks?.length) {
      L.push(`曲目（已抓 ${pl.tracks.length} / ${pl.trackCount}）：`);
      for (const t of pl.tracks) {
        L.push(`- ${t.name} — ${(t.artists || []).join(' / ')}`);
      }
    }
    L.push('');
  }

  L.push(`## 5. 关注的歌手（${d.followedArtists.length}）`);
  L.push('');
  L.push(d.followedArtists.map((a) => a.name).join(' · ') || '_（无）_');
  L.push('');

  L.push('---');
  L.push('');
  L.push('> 这份摘要的目的是给文字模型当"原料"。');
  L.push('> 请配合 docs/SPEC.md 第 11.5 节的提示词模板使用。');
  return L.join('\n');
}

main().catch((err) => {
  console.error('\n× 失败：', err.message);
  if (process.env.DEBUG && err.stack) console.error(err.stack);
  process.exit(1);
});
