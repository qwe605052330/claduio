/**
 * server/index.js · 入口 + startServer() 导出
 *
 * 既能直接 `node --env-file=.env server/index.js` 跑（兼容旧 npm scripts），
 * 也被 bin/claudio.mjs 当作模块 import 调 startServer()。
 *
 * preflight 逻辑搬到 server/preflight.js，这里只负责起 HTTP server。
 */

import http from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from './router.js';
import { runAll, render, fatal, C } from './preflight.js';
import { resolveGeo } from './adapters/geo.js';
import { buildScheduleFull, readToday } from './scheduler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '127.0.0.1';

// =========================================================================
// 节目单生成 + 输出（dev / npm start 启动时复用）
// =========================================================================

async function ensureSchedule({ print = true } = {}) {
  const cached = await readToday();
  if (cached?.meta?.generated_full) {
    if (print) {
      console.log(`  ${C.green('✓')} 今日节目单已缓存（${(cached.schedule || []).length} 段）`);
      printScheduleSummary(cached.schedule || []);
    }
    return cached;
  }
  if (print) {
    console.log(`  ${C.cyan('▸')} 正在生成今日节目单…`);
  }
  const out = await buildScheduleFull({ onProgress: makeSimpleProgress() });
  if (print) {
    const items = out.schedule || [];
    const sm = out.meta?.tracks_summary || {};
    const total = sm.total ?? items.length;
    const okN = sm.ok ?? 0;
    const fbN = sm.fallback ?? 0;
    console.log(
      `  ${C.green('✓')} 节目单就绪：${C.bold(items.length)} 段，详单 ${okN}/${total}` +
      (fbN ? `（兜底 ${fbN} 段）` : ''),
    );
    printScheduleSummary(items);
    if (out.notes) console.log(`\n    ${C.dim('▸ 今日提示：')}${out.notes}`);
  }
  return out;
}

function printScheduleSummary(items) {
  if (!items?.length) return;
  const now = new Date();
  const curTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  let curIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].time <= curTime) { curIdx = i; break; }
  }
  for (let i = 0; i < items.length; i++) {
    const s = items[i];
    const cnt = (s.tracks || []).length;
    const isCur = i === curIdx;
    const isPast = curIdx >= 0 && i < curIdx;
    const marker = isCur ? C.cyan('▶') : isPast ? C.dim('·') : ' ';
    const t = isCur ? C.bold(C.cyan(s.time)) : isPast ? C.dim(s.time) : s.time;
    const title = isPast ? C.dim(s.title) : s.title;
    const mood = isPast ? C.dim(s.mood) : C.cyan(s.mood);
    const tail = `  ${C.dim(s.vibe || '')} ${C.dim(`(${cnt}首)`)}`;
    console.log(`    ${marker}  ${t}  ${title}  ${mood}${tail}`);
  }
}

function makeSimpleProgress() {
  let total = 0;
  let done = 0;
  return (p) => {
    if (p.phase === 'cache-hit') return;
    if (p.status === 'start') { total = p.total; return; }
    if (['ok', 'fallback', 'error'].includes(p.status)) {
      done++;
      const seg = p.segment || {};
      const statusChar =
        p.status === 'fallback' ? C.yellow('⚠') :
        p.status === 'error'    ? C.red('✗') : C.green('✓');
      console.log(
        `    ${statusChar}  ${seg.time}  ${seg.title}  ` +
        `${C.dim(`(${done}/${total})`)}`,
      );
    }
  };
}

// =========================================================================
// HTTP server 工厂
// =========================================================================

function buildServer() {
  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    const orig = res.end.bind(res);
    res.end = function (...args) {
      const dt = Date.now() - t0;
      const code = res.statusCode;
      const colorCode =
        code >= 500
          ? C.red(code)
          : code >= 400
            ? C.yellow(code)
            : code >= 300
              ? C.dim(code)
              : C.green(code);
      if (!req.url.startsWith('/api/audio')) {
        console.log(
          C.dim(new Date().toISOString().slice(11, 19)),
          colorCode,
          C.dim(`${dt}ms`),
          req.method,
          req.url,
        );
      }
      return orig(...args);
    };
    handle(req, res).catch((err) => {
      console.error('[index] handle threw:', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: err.message }));
      } else res.end();
    });
  });

  server.on('clientError', (err, sock) => {
    if (sock.writable) sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return server;
}

// =========================================================================
// 启动入口（被 CLI 和 dev 脚本复用）
// =========================================================================

/**
 * @param {object} opts
 * @param {boolean} [opts.skipPreflight]  CLI 已经自己跑过 preflight 时传 true
 * @param {number}  [opts.port]
 * @param {string}  [opts.host]
 * @param {boolean} [opts.printBanner]    是否打 banner（true=打；CLI 自己打头时传 false）
 * @returns {Promise<{ server: http.Server, port: number, host: string }>}
 */
export async function startServer(opts = {}) {
  const port = opts.port ?? Number(process.env.PORT || DEFAULT_PORT);
  const host = opts.host ?? process.env.HOST ?? DEFAULT_HOST;

  // 先把 geo 解析掉（env > cache > ip-api > fallback），结果回填 process.env，
  // 让 weather.js 的 cfg() 能直接同步读到。必须在 preflight 之前，否则 weather
  // 检查项会因为 OWM_LAT/LON 缺失误报 warn。
  await resolveGeo();

  let preflightResults = null;
  if (!opts.skipPreflight) {
    preflightResults = await runAll();
    if (fatal(preflightResults)) {
      console.error('\n' + render(preflightResults) + '\n');
      throw new Error('preflight fatal: 关键组件未就位（见上方 ×），无法启动');
    }
    // preflight 结果 + 节目单
    console.log('\n' + render(preflightResults) + '\n');
    try {
      await ensureSchedule({ print: true });
    } catch (err) {
      console.warn(`  ${C.yellow('⚠')} 节目单生成失败：${err.message.slice(0, 60)}`);
    }
    console.log('');
  }

  const server = buildServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const hint =
          `\n  ${C.red('×')} 端口 ${C.bold(port)} 已被占用 ${C.dim('(EADDRINUSE)')}\n` +
          C.dim('     可能是上一次 dev server 没退出。看是谁占着：\n') +
          C.dim(`        Get-NetTCPConnection -LocalPort ${port} | Select-Object OwningProcess\n`) +
          C.dim('     拿到 PID 后：\n') +
          C.dim('        Stop-Process -Id <PID> -Force\n') +
          C.dim('     或者改个端口跑：\n') +
          C.dim(`        $env:PORT="8788"; claudio start\n`);
        const friendly = new Error(hint);
        friendly.cause = err;
        return reject(friendly);
      }
      reject(err);
    });
    server.listen(port, host, () => {
      server.removeAllListeners('error');
      resolveListen();
    });
  });

  if (opts.printBanner !== false) {
    console.log(
      C.bold('Claudio') +
      C.dim(' · 私人电台 v0 已就绪\n') +
      `  ${C.bold('▸')} http://${host}:${port}\n` +
      C.dim('  Ctrl+C 关闭\n'),
    );
  }

  installShutdownHooks(server);
  return { server, port, host };
}

// =========================================================================
// 关闭钩子（POST /api/_shutdown / SIGINT / SIGTERM 都走这里）
// =========================================================================

let _shuttingDown = false;
function installShutdownHooks(server) {
  const goDown = (reason) => {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log(`\n${C.dim('[server] shutting down')} ${C.dim(`(${reason})`)}`);
    // 先停止接受新连接，给在飞请求 1.5s 收尾，再硬退
    const t = setTimeout(() => {
      console.log(C.dim('[server] force exit (close timeout)'));
      process.exit(0);
    }, 1500);
    t.unref?.();
    server.close(() => {
      clearTimeout(t);
      console.log(C.dim('[server] closed gracefully'));
      process.exit(0);
    });
  };

  process.on('claudio:shutdown', () => goDown('claudio:shutdown'));
  process.on('SIGINT', () => goDown('SIGINT'));
  process.on('SIGTERM', () => goDown('SIGTERM'));
}

// =========================================================================
// 直接跑：node server/index.js
// =========================================================================

if (process.argv[1] === __filename) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
