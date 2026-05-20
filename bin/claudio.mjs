#!/usr/bin/env node
/**
 * bin/claudio.mjs · Claudio CLI 入口
 *
 * 子命令：
 *   claudio start              体检 → 起草今日 → 起 server
 *   claudio status             只跑体检（不起 server）
 *   claudio --help / -h        帮助
 *   claudio --version / -v     版本号
 *
 * 安装方式：
 *   1. package.json 已加 bin 字段
 *   2. 在项目根跑一次 `npm link`，全局就有 `claudio` 命令了
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import net from 'node:net';

// =========================================================================
// 定位项目根 + 注入 .env（CLI 入口必须自己加载，不像 npm scripts 有 --env-file）
// =========================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = resolve(__dirname, '..');

// 让所有子模块用的相对路径（user/、data/、server/）都基于项目根
process.chdir(PROJECT_ROOT);

// 手动加载 .env（避免依赖 dotenv，省一个 dep）
loadDotenv(resolve(PROJECT_ROOT, '.env'));

// =========================================================================
// 颜色（不依赖 server/preflight，避免循环 import 时机问题）
// =========================================================================

const NO_COLOR = process.env.NO_COLOR || !process.stdout.isTTY;
const c = (s, code) => (NO_COLOR ? String(s) : `\x1b[${code}m${s}\x1b[0m`);
const dim = (s) => c(s, 90);
const red = (s) => c(s, 31);
const green = (s) => c(s, 32);
const yellow = (s) => c(s, 33);
const cyan = (s) => c(s, 36);
const bold = (s) => c(s, 1);
const turquoise = (s) => c(s, '38;5;43'); // 主题色：绿松石

// 统一的阶段头：上下两根细分隔线 + [n/total] + 副标
const RULE = '────────────────────────────────────────';
function step(n, total, sub) {
  console.log(`\n  ${dim(RULE)}`);
  console.log(`  ${bold(`[${n}/${total}]`)}  ${sub}`);
  console.log(`  ${dim(RULE)}\n`);
}

// ---------------------------------------------------------------------------
// 静音 server 侧 [xxx] 标签日志
// ---------------------------------------------------------------------------
//
// 起 server 模块（scheduler / brain-responses / ncm / responses-session / ...）
// 在跑 [3/3] 时会 console.log/warn 一堆 [scheduler] [brain] [ncm] 之类的诊断日志。
// 这些信息对开发有用，但放在 spinner + 流式节目一览旁边非常碎，会把可爱动效冲掉。
// 跑 [3/3] 期间临时拦截，把所有 /^\s*\[[a-z][a-z0-9-]*\]/i 开头的行 swallow。
//
// 用 stack push/pop，避免嵌套调用相互踩。
// ---------------------------------------------------------------------------

const TAG_RE = /^\s*\[[a-z][a-z0-9-]*\]/i;
let muteStack = 0;
const _origLog = console.log.bind(console);
const _origWarn = console.warn.bind(console);
const _origError = console.error.bind(console);
function _filteredLogger(orig) {
  return (...args) => {
    if (muteStack > 0) {
      const first = args[0];
      if (typeof first === 'string' && TAG_RE.test(first)) return;
    }
    orig(...args);
  };
}
console.log = _filteredLogger(_origLog);
console.warn = _filteredLogger(_origWarn);
console.error = _filteredLogger(_origError);
function muteServerTagsBegin() {
  muteStack++;
}
function muteServerTagsEnd() {
  if (muteStack > 0) muteStack--;
}

// ---------------------------------------------------------------------------
// 可爱的"生成中"spinner
// ---------------------------------------------------------------------------
//
// Braille 8 帧旋转，单行原地刷新（\r + \x1b[K 清行）。
// 用法：
//   const sp = createSpinner((frame) => `${frame} 排着 3/6  正在挑 18:00 段`);
//   sp.start();
//   sp.update();      // 触发立即重绘（文案或状态变了）
//   sp.clear();       // 清掉 spinner 行（用来插入新内容）
//   sp.repaint();     // 在新内容下方重画 spinner
//   sp.stop(finalLine?); // 停帧 + 写入收尾行（带换行）
//
// 非 TTY / NO_COLOR 模式：完全静态降级——start 时打一行 "排着…"，update/clear 都是 noop，
// stop 写入收尾行（保持 grep 友好）。
// ---------------------------------------------------------------------------

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
function createSpinner(renderFn, { intervalMs = 80 } = {}) {
  const live = !NO_COLOR && process.stdout.isTTY;
  let i = 0;
  let timer = null;
  let started = false;
  const draw = () => {
    if (!live) return;
    const frame = SPINNER_FRAMES[i++ % SPINNER_FRAMES.length];
    process.stdout.write('\r\x1b[K' + renderFn(turquoise(frame)));
  };
  return {
    start() {
      if (started) return;
      started = true;
      if (live) {
        draw();
        timer = setInterval(draw, intervalMs);
      } else {
        // 静态降级：直接打一帧文案 + 换行
        _origLog('  ' + renderFn(' '));
      }
    },
    update() {
      if (live && started) draw();
    },
    clear() {
      if (live && started) process.stdout.write('\r\x1b[K');
    },
    repaint() {
      if (live && started) draw();
    },
    stop(finalLine) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (live) process.stdout.write('\r\x1b[K');
      if (finalLine != null) _origLog(finalLine);
      started = false;
    },
  };
}

// =========================================================================
// 命令分发
// =========================================================================

const argv = process.argv.slice(2);
const cmd = argv[0];
const sub = argv[1]; // claudio <cmd> <sub>
const flags = new Set(argv.slice(1));

if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  printVersion();
  process.exit(0);
}

const dispatch = {
  start: cmdStart,
  status: cmdStatus,
  stop: cmdStop,
  restart: cmdRestart
};

const handler = dispatch[cmd];
if (!handler) {
  console.error(red(`unknown command: ${cmd}`));
  printHelp();
  process.exit(1);
}

handler({ sub, flags }).catch((err) => {
  console.error(red('\n[claudio] 启动失败：'));
  console.error(err);
  process.exit(1);
});

// =========================================================================
// 子命令实现
// =========================================================================

async function cmdStart({ flags } = {}) {
  printBanner();

  // 解析 start 自己的参数（目前只有 --regen / -r）
  const regen = !!(flags && (flags.has('--regen') || flags.has('-r')));

  // [1/3] 体检
  step(1, 3, dim('点亮信号塔，给各路服务挨个打个招呼…'));
  const { runAll, render, fatal } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/preflight.js')));
  const results = await runAll();
  console.log(render(results));

  if (fatal(results)) {
    console.error(`\n  ${red('×')} 关键组件未就位（见 ×），无法继续。`);
    process.exit(1);
  }

  // [2/3] 今日便条
  step(2, 3, dim('把今天的便条贴上：起床 / 天气 / 日程 / 收藏…'));
  await renderTodayDraft(results);

  // --regen：清空今天的聊天记录、进度、TTS 缓存，同节目单一起重生
  if (regen) {
    const { todayCN } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/lib/chat-transcript.js')));
    const today = todayCN();
    const chatFile = resolve(PROJECT_ROOT, 'data', `chat-${today}.json`);
    const progressFile = resolve(PROJECT_ROOT, 'data', `schedule-progress-${today}.json`);
    const ttsDir = resolve(PROJECT_ROOT, 'cache', 'tts', today);
    const ttsIndex = resolve(PROJECT_ROOT, 'cache', 'tts', `${today}.json`);
    const ttsIndexTmp = resolve(PROJECT_ROOT, 'cache', 'tts', `${today}.json.tmp`);
    for (const f of [chatFile, progressFile, ttsIndex, ttsIndexTmp]) {
      if (existsSync(f)) {
        try {
          (await import('node:fs')).unlinkSync(f);
        } catch {}
      }
    }
    if (existsSync(ttsDir)) {
      try {
        (await import('node:fs')).rmSync(ttsDir, { recursive: true, force: true });
      } catch {}
    }
  }

  // [3/3] 节目单生成（骨架 + 详单）
  const subTitle3 = regen
    ? dim('--regen：把今天的旧节目单作废，让 DJ 重新排一份…')
    : dim('让 DJ 走进控制台，给今天排一份完整歌单…');
  step(3, 3, subTitle3);
  await renderScheduleSection({ regen });

  // 起 server
  console.log(`\n  ${dim(RULE)}`);
  console.log(`  ${turquoise('▸')} 启动 HTTP server…`);
  console.log(`  ${dim(RULE)}\n`);
  const { startServer } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/index.js')));
  const { host, port } = await startServer({ skipPreflight: true, printBanner: false });

  const modelName = process.env.ARK_MODEL || dim('(未配置 ARK_MODEL)');
  console.log(
    `\n  ${bold('Claudio')} ${dim('· 私人电台 v0  已就绪，今晚由你来听')}\n` +
      `  ${turquoise('▸')} ${cyan(`http://${host}:${port}`)}  ${dim('（浏览器打开后点 START 开播）')}\n` +
      `  ${turquoise('▸')} brain  ${cyan(modelName)}\n` +
      `  ${dim('Ctrl+C 关闭')}\n`,
  );
}

async function cmdStatus() {
  printBanner();
  console.log('');
  const { runAll, render } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/preflight.js')));
  const results = await runAll();
  console.log(render(results));
  const modelName = process.env.ARK_MODEL || dim('(未配置 ARK_MODEL)');
  console.log(`\n  ${turquoise('▸')} brain  ${cyan(modelName)}\n`);
}

// =========================================================================
// claudio stop —— 优雅关 / 找不到就强杀
// =========================================================================
//
// 流程：
//   1. ping /api/health 看 server 在不在
//      - 不在 → 仍然走 PID 兜底（前一次进程崩了但端口被占）
//   2. 在的话先调 POST /api/_shutdown（loopback 限定），server 自己 close + exit
//      等最多 3s，每 200ms ping 一次端口；端口拒绝连接即视为干净
//   3. 还活着 → fallback 跨平台 taskkill / kill -9
// =========================================================================

async function cmdStop({ silent } = {}) {
  if (!silent) printBanner();
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const log = (s) => silent || console.log(s);

  log('');
  log(`  ${dim('target')}  ${cyan(`${host}:${port}`)}`);

  // —— 阶段 A: 优雅 ——
  const alive = await isHealthy(host, port, 1000);
  if (alive) {
    log(`  ${dim('alive')}   ${green('✓')} HTTP 200 from /api/health`);
    log(`  ${dim('phase')}   优雅关闭 ${dim('(POST /api/_shutdown)')}`);
    try {
      const r = await fetch(`http://${host}:${port}/api/_shutdown`, {
        method: 'POST',
        signal: AbortSignal.timeout(2000),
      });
      const j = await r.json().catch(() => ({}));
      if (j.pid) log(`  ${dim('pid')}     ${j.pid} ${dim('reported by server')}`);
    } catch (err) {
      log(`  ${yellow('!')}       /api/_shutdown 失败：${err.message}`);
    }
    // 等端口真的不接受连接（最多 3s）
    const closed = await waitPortClosed(host, port, 3000);
    if (closed) {
      log(`  ${green('✓')}       端口 ${port} 已释放\n`);
      return { ok: true, mode: 'graceful' };
    }
    log(`  ${yellow('!')}       3s 后端口仍在监听，转走强杀`);
  } else {
    log(`  ${dim('alive')}   ${dim('×  /api/health 无响应')}`);
  }

  // —— 阶段 B: 强杀 ——
  const pids = findPidsOnPort(port);
  if (pids.length === 0) {
    log(`  ${green('✓')}       端口 ${port} 上没有进程占用，无需 stop\n`);
    return { ok: true, mode: 'noop' };
  }
  log(`  ${dim('phase')}   强制结束 ${dim(`(taskkill /F)`)}  pids=${pids.join(',')}`);
  for (const pid of pids) {
    const ok = killPid(pid);
    log(`  ${ok ? green('✓') : red('×')}       pid ${pid} ${ok ? 'killed' : 'kill failed'}`);
  }
  const closed = await waitPortClosed(host, port, 3000);
  if (!closed) {
    log(`  ${red('×')}       端口 ${port} 仍在监听，请手动检查`);
    if (!silent) console.log('');
    return { ok: false, mode: 'force-failed' };
  }
  log(`  ${green('✓')}       端口 ${port} 已释放\n`);
  return { ok: true, mode: 'force' };
}

// =========================================================================
// claudio restart —— stop + 等端口干净 + start（前台）
// =========================================================================

async function cmdRestart({ flags } = {}) {
  printBanner();
  console.log(`\n  ${bold('[restart]')} 先 stop 再 start`);
  const r = await cmdStop({ silent: false });
  if (!r.ok) {
    console.error(`  ${red('×')} stop 阶段未能释放端口，restart 终止`);
    process.exit(1);
  }
  // start 是前台阻塞的，直接 await（它内部会 listen 然后保持）
  await cmdStart({ flags });
}

// =========================================================================
// 工具：HTTP 探活 / 端口探测 / 找 PID / 杀 PID
// =========================================================================

async function isHealthy(host, port, timeoutMs = 1000) {
  try {
    const r = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** 一次性 TCP connect 探测：能 connect 上 = 端口仍在 listen */
function tcpProbe(host, port, timeoutMs = 500) {
  return new Promise((resolveProbe) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (alive) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolveProbe(alive);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

async function waitPortClosed(host, port, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const alive = await tcpProbe(host, port, 400);
    if (!alive) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** 跨平台找占用某端口的所有 PID */
function findPidsOnPort(port) {
  if (process.platform === 'win32') {
    // netstat -ano 在所有 Win 上都有，比 PowerShell Get-NetTCPConnection 更省启动开销
    const out = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf-8' });
    if (out.status !== 0) return [];
    const pids = new Set();
    for (const raw of out.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      // 例：  TCP    127.0.0.1:8787   0.0.0.0:0    LISTENING    19504
      if (!/\bLISTENING\b/i.test(line)) continue;
      const m = line.match(/\s(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (!m) continue;
      if (Number(m[2]) !== port) continue;
      pids.add(Number(m[3]));
    }
    return [...pids];
  }
  // POSIX: lsof 优先，没 lsof 退到 ss
  let r = spawnSync('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'], { encoding: 'utf-8' });
  if (r.status === 0 && r.stdout.trim()) {
    return r.stdout.trim().split(/\s+/).map(Number).filter(Boolean);
  }
  r = spawnSync('ss', ['-ltnp', `sport = :${port}`], { encoding: 'utf-8' });
  if (r.status === 0) {
    const pids = new Set();
    for (const line of r.stdout.split('\n')) {
      const m = line.match(/pid=(\d+)/);
      if (m) pids.add(Number(m[1]));
    }
    return [...pids];
  }
  return [];
}

function killPid(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  // 别误杀自己（restart 时同进程持有？理论上不会，但兜一下）
  if (pid === process.pid) return false;
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/F', '/PID', String(pid)], { encoding: 'utf-8' });
    return r.status === 0;
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

// =========================================================================
// "今日定制"草稿（[2/3] 输出）
// =========================================================================

async function renderTodayDraft(preflightResults) {
  // 起床时间：从 user/preferences.md 读 wake_time
  const prefs = readPreferences();
  const wake = prefs.wake_time || '08:30';

  // 天气：直接 reuse weather adapter
  const weatherRes = preflightResults.find((r) => r.key === 'weather');
  let weatherLine = dim('未配置（在 .env 填 OWM_KEY 即可）');
  let weatherSub = ''; // 第二行细节
  if (weatherRes?.level === 'ok') {
    const { today } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/adapters/weather.js')));
    const t = await today();
    if (t) {
      const rain = t.willRain ? '  ' + cyan('☔ 今日有雨') : '';
      weatherLine = `${t.city} · ${t.desc} ${t.tempMin}~${t.tempMax}°C${rain}`;
      if (t.summary) weatherSub = dim(t.summary);
    }
  }

  // 音乐统计：从 ncm-dump.json 读
  const ncmStat = readNcmStat();

  // 飞书：根据 preflight 的 level 给不同信息
  // - bad  → 未配 app，给提示
  // - warn → 配了 app 但未授权，提示跑 claudio feishu auth
  // - ok   → 已授权，实拉今日日程列出
  const feishuRes = preflightResults.find((r) => r.key === 'feishu');
  const feishuLines = await renderFeishuLines(feishuRes);

  const lines = [
    `    ${dim('起床')}      ${bold(wake)}     ${dim(prefs._source || '')}`,
    `    ${dim('天气')}      ${weatherLine}`,
    weatherSub ? `              ${weatherSub}` : null,
    `    ${dim('今日日程')}  ${feishuLines[0]}`,
    ...feishuLines.slice(1).map((l) => `              ${l}`),
    `    ${dim('音乐')}      ${ncmStat}`,
  ].filter(Boolean);
  console.log(lines.join('\n'));
}

/**
 * 给 [2/3] 的"今日日程"行返回 1~N 行内容。第 0 行接在 label 后面，剩下的缩进对齐展示。
 */
async function renderFeishuLines(feishuRes) {
  if (!feishuRes || feishuRes.level === 'bad') {
    return [dim('（未配 app，可在 .env 加 FEISHU_APP_ID/SECRET 启用）')];
  }
  if (feishuRes.level === 'warn') {
    return [yellow('未授权') + dim('，跑 ') + cyan('claudio feishu auth') + dim(' 走一次浏览器授权')];
  }
  // ok：实拉今日日程，过滤"未来"+ 当前进行中
  try {
    const { listToday } = await import(toFileUrl(resolve(PROJECT_ROOT, 'server/adapters/feishu.js')));
    const events = (await listToday()) || [];
    if (events.length === 0) {
      return [dim('今天没事，专心整一天')];
    }
    const now = Date.now();
    // 还没结束的：进行中 + 未来
    const upcoming = events.filter((e) => e.end && new Date(e.end).getTime() > now);
    const past = events.length - upcoming.length;

    if (upcoming.length === 0) {
      return [`${bold(events.length)} 件事 ${dim(`（已全部过完）`)}`];
    }

    // 头：今天还剩 N 件 / 共 M 件
    const head =
      past > 0
        ? `还剩 ${bold(upcoming.length)} 件 ${dim(`(共 ${events.length} 件，已过 ${past})`)}`
        : `${bold(upcoming.length)} 件事`;

    const showCount = Math.min(upcoming.length, 3);
    const itemLines = [];
    for (let i = 0; i < showCount; i++) {
      const e = upcoming[i];
      // 进行中标 ▶，未来标空格
      const isNow = new Date(e.start).getTime() <= now;
      const marker = isNow ? turquoise('▶ ') : '  ';
      itemLines.push(marker + formatFeishuEvent(e));
    }
    if (upcoming.length > showCount) {
      itemLines.push(dim(`  +${upcoming.length - showCount} 条…`));
    }
    return [head, ...itemLines];
  } catch (err) {
    return [yellow('拉日程失败') + dim('：' + err.message.slice(0, 80))];
  }
}

function formatFeishuEvent(e) {
  // feishu adapter 给的结构：{ summary, start: ISO, end: ISO, allDay, location, ... }
  let timeStr;
  if (e.allDay) {
    timeStr = '全天    ';
  } else {
    const fmt = (iso) => {
      if (!iso) return '';
      try {
        const d = new Date(iso);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      } catch {
        return '';
      }
    };
    timeStr = `${fmt(e.start)}–${fmt(e.end)}`;
  }
  const title = e.summary || '(无标题)';
  const loc = e.location ? dim(`  @${e.location}`) : '';
  return `${dim(timeStr)}  ${title}${loc}`;
}

function readPreferences() {
  const p = resolve(PROJECT_ROOT, 'user/preferences.md');
  if (!existsSync(p)) return { _source: '(默认)' };
  try {
    const txt = readFileSync(p, 'utf-8');
    const out = { _source: 'user/preferences.md' };
    // 简单的 `- key: value` / `key: value` 抓取
    for (const line of txt.split('\n')) {
      const m = line.match(/^\s*-?\s*([a-z_]+)\s*:\s*([^#\n]+?)(?:\s*#.*)?$/i);
      if (m) out[m[1]] = m[2].trim();
    }
    return out;
  } catch {
    return { _source: '(读取失败，用默认)' };
  }
}

async function renderScheduleSection({ regen = false } = {}) {
  const t0 = Date.now();
  const { buildScheduleFull } = await import(
    toFileUrl(resolve(PROJECT_ROOT, 'server/scheduler.js'))
  );

  // ---- spinner 状态 ----
  //
  // 段是并发跑的（max(单段) 总耗时），但 CLI 这边按下标顺序"假装队列"漏出：
  //   - spinner 文案锚到 nextEmitIdx：「正在挑 ${当前要漏的那段.time} ${title}」
  //     即使后面段已经 done 在 pending 里排队，用户看到的是「在挑早段」。
  //   - 段块之间留 FLUSH_GAP_MS 间隔，避免多段同 tick 完成时一闪而过。
  //
  let cacheHit = false;
  let totalSegs = 0;
  let startedFirst = false; // 首次 start 时印标题"节目一览"

  // 按 idx 顺序发射段块，乱序到达就 buffer：
  //   nextEmitIdx = 下一个等待发射的段下标
  //   pending     = 已完成但还没到顺序的段：idx → progress payload
  //   segByIdx    = 'start' 时记录每段元信息，供 spinner 文案查询
  let nextEmitIdx = 0;
  const pending = new Map();
  const segByIdx = new Map();

  // 段块漏出的最小间隔；后台多段同时 done 时不会一坨涌出
  const FLUSH_GAP_MS = 220;
  let flushTimer = null;

  const renderSpinnerLine = (frame) => {
    const cur = segByIdx.get(nextEmitIdx);
    const label = cur ? `正在挑 ${cur.time} ${cur.title}` : '';
    const progress = totalSegs ? `${nextEmitIdx}/${totalSegs}` : '?';
    return (
      `  ${frame}  ${dim('排着')}  ${bold(progress)}` +
      (label ? `  ${dim(label)}` : '')
    );
  };

  const sp = createSpinner(renderSpinnerLine);

  // 漏一段：clear spinner → 段块 → repaint。若 pending 还有下一段，
  // 排个 timer 隔 FLUSH_GAP_MS 再漏，营造"DJ 一段一段挑"的节奏。
  const flushOne = () => {
    flushTimer = null;
    if (!pending.has(nextEmitIdx)) return;
    const p = pending.get(nextEmitIdx);
    pending.delete(nextEmitIdx);
    sp.clear();
    renderSegBlock(p.segment, p.tracks || [], p.status, p.error);
    nextEmitIdx++;
    sp.repaint();
    if (pending.has(nextEmitIdx)) {
      flushTimer = setTimeout(flushOne, FLUSH_GAP_MS);
    }
  };

  const scheduleFlush = () => {
    if (flushTimer || !pending.has(nextEmitIdx)) return;
    flushTimer = setTimeout(flushOne, FLUSH_GAP_MS);
  };

  // 收尾：把还没漏出的段同步冲完，每段间还是隔 FLUSH_GAP_MS，
  // 这样 buildScheduleFull 已返回但用户视觉上仍是"DJ 还在最后几段"
  const drainAll = async () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    while (nextEmitIdx < totalSegs && pending.has(nextEmitIdx)) {
      const p = pending.get(nextEmitIdx);
      pending.delete(nextEmitIdx);
      sp.clear();
      renderSegBlock(p.segment, p.tracks || [], p.status, p.error);
      nextEmitIdx++;
      sp.repaint();
      if (nextEmitIdx < totalSegs && pending.has(nextEmitIdx)) {
        await new Promise((r) => setTimeout(r, FLUSH_GAP_MS));
      }
    }
  };

  const onProgress = (p) => {
    if (p.phase === 'cache-hit') {
      cacheHit = true;
      return;
    }
    if (p.status === 'start') {
      totalSegs = p.total;
      if (p.segment) segByIdx.set(p.idx, p.segment);
      if (!startedFirst) {
        startedFirst = true;
        console.log(`    ${dim('节目一览  ')}${dim('（DJ 一边翻片柜一边往这儿贴 ↓）')}\n`);
        sp.start();
      }
      sp.update();
      return;
    }
    // ok / fallback / error → 段已出，存 buffer 等顺序
    pending.set(p.idx, p);
    scheduleFlush();
    sp.update();
  };

  // 跑生成时静音 server 侧 [xxx] 噪声日志
  // regen=true 直接强制重排，绕过当天缓存
  let out;
  muteServerTagsBegin();
  try {
    out = await buildScheduleFull({ onProgress, force: regen });
  } catch (err) {
    if (flushTimer) clearTimeout(flushTimer);
    sp.stop();
    muteServerTagsEnd();
    console.log(`    ${red('×')} ${err.message}`);
    return;
  }
  muteServerTagsEnd();

  // 收尾：把还没漏出的剩余段按节奏全部刷出来
  await drainAll();

  const ms = Date.now() - t0;
  const items = out.schedule || [];

  if (items.length === 0) {
    sp.stop();
    console.log(`    ${yellow('⚠')} schedule 为空。`);
    return;
  }

  if (cacheHit) {
    // cache-hit：spinner 没真正启动（onProgress 永远拿不到 start），直接走旧的一把梭
    sp.stop();
    console.log(
      `    ${green('✓')} ${dim('今日已经排过了，直接复用昨晚那张单子（detailed）。')}\n`,
    );
    renderScheduleSummary(items);
    if (out.notes) console.log(`\n    ${dim('▸ 今日提示：')}${out.notes}`);
    return;
  }

  // 新生成：尾部统计 + 口语化收尾，spinner 行原地替换
  const sm = out.meta?.tracks_summary || {};
  const total = sm.total ?? items.length;
  const okN = sm.ok ?? 0;
  const fbN = sm.fallback ?? 0;
  const allOk = okN === total && fbN === 0;
  const lead = allOk
    ? `${green('✓')} ${dim('排完啦：')}${bold(items.length)}${dim(' 段都齐')}`
    : `${yellow('✓')} ${dim('排完了：')}${bold(items.length)}${dim(' 段')}`;
  const tail =
    `  ${lead}${dim('，详单 ')}${bold(okN)}${dim('/' + total)}` +
    (fbN ? `${dim('（兜底 ')}${yellow(fbN + ' 段')}${dim('）')}` : '') +
    `${dim('  ' + (ms / 1000).toFixed(1) + 's')}`;
  sp.stop(tail);
  if (out.notes) console.log(`\n    ${dim('▸ 今日提示：')}${out.notes}`);
}

/**
 * 单段块渲染（流式 + 一览复用）：
 *   段头一行 + 段内全部歌曲。
 *
 * mode:
 *   'streaming' —— 流式新生成。状态由 status 决定（ok/fallback/error），不打"当前段/过往段"
 *   'past'      —— overview 模式 + 此段已过：整段置灰
 *   'current'   —— overview 模式 + 此段进行中：序号绿松石、歌名加粗
 *   'future'    —— overview 模式 + 此段未到：歌手 dim、歌名常态
 *
 * 段头视觉：
 *   {marker}  {time}  {title}  {mood}  {tail}
 */
function renderSegBlock(seg, tracks, mode, errMsg) {
  const cnt = (tracks || []).length;
  const t = seg.time || '--:--';
  const title = seg.title || '';
  const mood = seg.mood || '';
  const vibe = seg.vibe || '';

  let marker;
  let timeStr;
  let titleStr;
  let moodStr;
  if (mode === 'past') {
    marker = dim('·');
    timeStr = dim(t);
    titleStr = dim(title);
    moodStr = dim(mood);
  } else if (mode === 'current') {
    marker = turquoise('▶');
    timeStr = bold(turquoise(t));
    titleStr = title;
    moodStr = cyan(mood);
  } else if (mode === 'future') {
    marker = ' ';
    timeStr = t;
    titleStr = title;
    moodStr = cyan(mood);
  } else {
    // streaming
    marker =
      mode === 'fallback' ? yellow('⚠') :
      mode === 'error'    ? red('×')   :
                            green('✓');
    timeStr = bold(t);
    titleStr = title;
    moodStr = cyan(mood);
  }

  const tail = `  ${dim(vibe)} ${dim(`(${cnt}首)`)}`;
  console.log('');
  console.log(`    ${marker}  ${timeStr}  ${titleStr}  ${moodStr}${tail}`);

  if (mode === 'error' && cnt === 0) {
    console.log(`        ${red(errMsg || '段生成失败')}`);
    return;
  }
  if (cnt === 0) {
    console.log(`        ${dim('（详情未生成，下次 claudio start 会补齐）')}`);
    return;
  }

  for (let j = 0; j < tracks.length; j++) {
    const tk = tracks[j];
    const idxStr = String(j + 1).padStart(2, '0');
    const ar = (tk.artists && tk.artists[0]) || '?';
    const nm = `《${tk.name}》`;
    let line;
    if (mode === 'past') {
      line = `${dim(idxStr)}  ${dim(ar)}  ${dim('·')}  ${dim(nm)}`;
    } else if (mode === 'current') {
      line = `${turquoise(idxStr)}  ${dim(ar)}  ${dim('·')}  ${bold(nm)}`;
    } else {
      // future / streaming
      line = `${dim(idxStr)}  ${dim(ar)}  ${dim('·')}  ${nm}`;
    }
    console.log(`        ${line}`);
  }
}

/**
 * cache-hit 复用：把整张节目单按"当前段/过往段/未来段"画出来。
 */
function renderScheduleSummary(items) {
  const now = new Date();
  const cur = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  let curIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].time <= cur) {
      curIdx = i;
      break;
    }
  }

  console.log(`    ${dim('节目一览')}`);
  for (let i = 0; i < items.length; i++) {
    const s = items[i];
    const mode =
      i === curIdx ? 'current' : curIdx >= 0 && i < curIdx ? 'past' : 'future';
    renderSegBlock(s, s.tracks || [], mode);
  }
}

function readNcmStat() {
  const p = resolve(PROJECT_ROOT, 'user/raw/ncm-dump.json');
  if (!existsSync(p)) return dim('未 dump（npm run dump-ncm 拉一下）');
  try {
    const j = JSON.parse(readFileSync(p, 'utf-8'));
    const liked = j.likes?.ids?.length || j.likes?.songs?.length || 0;
    const pl = j.playlists?.length || 0;
    const artists = j.followedArtists?.length || 0;
    return `红心 ${bold(liked)} / 自建歌单 ${bold(pl)} / 关注歌手 ${bold(artists)}`;
  } catch {
    return dim('dump 损坏');
  }
}

// =========================================================================
// 工具
// =========================================================================

function loadDotenv(path) {
  if (!existsSync(path)) return;
  try {
    const txt = readFileSync(path, 'utf-8');
    for (const raw of txt.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      // 去掉首尾引号
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      // 已有的优先（让 shell export 能覆盖 .env）
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch (err) {
    console.warn(yellow(`[claudio] .env 加载失败：${err.message}`));
  }
}

function toFileUrl(p) {
  // Windows 路径要 file:// 协议才能 import
  return new URL(`file://${p.replace(/\\/g, '/')}`).href;
}

function printBanner() {
  console.log(
    '\n' +
      `  ${turquoise(bold('Claudio'))} ${dim('· 私人电台')}\n` +
      `  ${dim('─────────────────')}`,
  );
}

function printVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(PROJECT_ROOT, 'package.json'), 'utf-8'));
    console.log(`claudio v${pkg.version}`);
  } catch {
    console.log('claudio v?');
  }
}

function printHelp() {
  console.log(`
${bold('claudio')} · 私人电台 CLI

${bold('用法：')}
  claudio start              体检 → 起草今日 → 起 server（前台）
  claudio start --regen      ${dim('同上，但作废今天缓存让 DJ 重新排（别名 -r）')}
  claudio stop               优雅关 server（必要时强杀占 8787 的进程）
  claudio restart            stop + 等端口释放 + start
  claudio restart --regen    ${dim('同上，重启时顺手重排今日节目单')}
  claudio status             只跑体检，不起 server
  claudio feishu auth        飞书 OAuth 授权（要先 claudio start）
  claudio --help             这份帮助
  claudio --version          版本号

${bold('环境变量：')}
  见 ${cyan('.env.example')}。.env 会被 CLI 自动加载（不需要 --env-file）。
  ${dim('PORT/HOST 也认；默认 127.0.0.1:8787。')}

${bold('安装：')}
  在项目根跑一次 ${cyan('npm link')}，之后 ${cyan('claudio start')} 全局可用。
`);
}
