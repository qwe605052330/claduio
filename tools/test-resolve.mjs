#!/usr/bin/env node
/**
 * tools/test-resolve.mjs · 端到端冒烟（脑→搜→直链）
 *
 * 干两件事：
 *   1) 让豆包出一份 {say, play[]}（走 brain-responses，Responses API）
 *   2) 把 play[] 里每个 query 喂进 server/adapters/ncm.js，
 *      看搜得到搜不到、能不能拿到可播放 mp3 直链
 *
 * 这是 SPEC 的 Step 2 验收：你聊天框输入歌名 → 能放出来。
 *
 * 跑法：
 *   npm run test:resolve                # 默认 morning-open 场景
 *   npm run test:resolve user-chat
 *   # 或者手动喂 query，跳过豆包：
 *   node --env-file=.env tools/test-resolve.mjs --queries "兜圈 林宥嘉" "起风了 买辣椒也用券"
 */

import { buildPrompt } from '../server/context.js';
import { think } from '../server/brain-responses.js';
import { resolve as resolveTrack, status as ncmStatus } from '../server/adapters/ncm.js';

const SCENARIOS = {
  'morning-open': {
    desc: '早 9:00 开播',
    userInput: '',
    env: {
      now: '2026-04-28 09:00 周二',
      weather: '上海，多云，14°C',
      calendar: '10:00 设计评审',
    },
  },
  'user-chat': {
    desc: '工作时切风格',
    userInput: '换点安静的，等下要写东西',
    env: {
      now: '2026-04-28 14:30 周二',
      weather: '上海，多云转阴，15°C',
      lastTrack: 'Midsummer Madness — 88rising',
    },
  },
  'late-night': {
    desc: '深夜降温',
    userInput: '太吵了',
    env: {
      now: '2026-04-28 23:40 周二',
      weather: '上海，小雨，12°C',
    },
  },
};

const c = (s, code) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s) => c(s, 90);
const bold = (s) => c(s, 1);
const green = (s) => c(s, 32);
const red = (s) => c(s, 31);
const yellow = (s) => c(s, 33);
const cyan = (s) => c(s, 36);

// =========================================================================
// CLI 参数解析
// =========================================================================

const argv = process.argv.slice(2);
let manualQueries = null;
let scenarioName = 'morning-open';

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--queries') {
    manualQueries = argv.slice(i + 1).filter((s) => !s.startsWith('--'));
    break;
  }
  if (!argv[i].startsWith('--')) scenarioName = argv[i];
}

// =========================================================================
// 主流程
// =========================================================================

const st = await ncmStatus();
console.log(
  dim(
    `[ncm] cookie ${st.loggedIn ? green('已登录') : red('未登录（VIP 歌曲只能拿试听片段）')}` +
      `   keys=${st.cookieKeys.join(',')}`,
  ),
);

let queries = [];
let djSay = '';

if (manualQueries) {
  console.log(bold(`\n[手动模式] ${manualQueries.length} 条 query`));
  queries = manualQueries.map((q) => ({ query: q, reason: '手动' }));
} else {
  const sc = SCENARIOS[scenarioName];
  if (!sc) {
    console.error(`未知场景：${scenarioName}`);
    console.error('可选：' + Object.keys(SCENARIOS).join(', '));
    process.exit(1);
  }
  console.log(bold(`\n[场景] ${scenarioName} ${dim('· ' + sc.desc)}`));
  if (sc.userInput) console.log(dim(`[输入] ${sc.userInput}`));

  const prompt = await buildPrompt({
    trigger: scenarioName,
    userInput: sc.userInput,
    env: sc.env,
  });

  process.stdout.write(dim('[豆包] 思考'));
  const t0 = Date.now();
  const heartbeat = setInterval(() => process.stdout.write(dim('.')), 2000);
  const r = await think(prompt);
  clearInterval(heartbeat);
  process.stdout.write('\n');

  if (!r.ok) {
    console.log(red(`[豆包] × ${Date.now() - t0}ms  ${r.error}`));
    process.exit(1);
  }
  console.log(green(`[豆包] ✓ ${Date.now() - t0}ms`));

  djSay = r.result.say || '';
  queries = r.result.play || [];
  if (djSay) {
    console.log('\n' + bold('— DJ 开口 —'));
    console.log(cyan(djSay));
  }
}

if (queries.length === 0) {
  console.log(yellow('\n[警告] 大脑没出歌（play[] 为空），无法解析'));
  process.exit(0);
}

console.log('\n' + bold(`— 解析 ${queries.length} 首 —`));

let ok = 0;
let partial = 0;
let fail = 0;

for (const [i, p] of queries.entries()) {
  const num = `${i + 1}/${queries.length}`;
  process.stdout.write(dim(`[${num}] ${p.query}  ... `));

  const r = await resolveTrack(p.query);

  if (r.ok && r.url) {
    ok++;
    const mm = Math.floor((r.matched.duration || 0) / 60000);
    const ss = Math.floor(((r.matched.duration || 0) % 60000) / 1000);
    console.log(
      green('OK') +
        `  ${r.matched.name} — ${r.matched.artists.join(' / ')}  ` +
        dim(`[${mm}:${String(ss).padStart(2, '0')}, ${Math.round(r.bitrate / 1000)}kbps]`),
    );
    console.log(dim('       ' + r.url.slice(0, 80) + '...'));
  } else if (r.matched) {
    partial++;
    console.log(
      yellow('部分命中') +
        `  搜到了 ${r.matched.name} — ${r.matched.artists.join(' / ')}  ` +
        red('但拿不到直链'),
    );
    if (r.note) console.log(dim('       ' + r.note));
    if (r.error) console.log(dim('       ' + r.error));
  } else {
    fail++;
    console.log(red('失败') + '  ' + (r.error || 'unknown'));
  }
  if (p.reason) console.log(dim('       reason: ' + p.reason));
}

console.log();
const total = queries.length;
const pct = (n) => `${((n / total) * 100).toFixed(0)}%`;
console.log(
  bold('— 汇总 —  ') +
    green(`完整可播 ${ok}/${total} (${pct(ok)})`) +
    '  ' +
    yellow(`部分命中 ${partial}`) +
    '  ' +
    red(`完全失败 ${fail}`),
);

if (ok === total) {
  console.log(green('\n✓ Step 2 链路打通：豆包给的 query 全部能搜到并拿到直链。'));
} else if (ok + partial === total) {
  console.log(
    yellow(
      '\n⚠ 全都搜得到，但部分歌没有直链（多半是 VIP / 已下架）。' +
        '\n   - 若要 VIP，需要 cookie 是会员账号；' +
        '\n   - 否则可以让 brain 在 play[] 里多给候选，路由侧轮换挑能播的。',
    ),
  );
} else {
  console.log(
    red(
      '\n✗ 有完全搜不到的 query。建议：' +
        '\n   - 看下豆包写的 query 是否过于"自由"（比如带括号、英文别名等），' +
        '\n   - 或在 dj-persona.md 里强化"play.query 必须 [歌名 + 主艺人]"的约束。',
    ),
  );
}
