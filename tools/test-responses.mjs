#!/usr/bin/env node
/**
 * tools/test-responses.mjs · Responses API 冒烟测试
 *
 * 跑一次完整的"组 prompt → 调 brain-responses → 打输出"，验证：
 *   1. Responses API 端到端连得通（response_id 拿到）
 *   2. instructions / input / metadata / reasoning.effort 都被服务端接收
 *   3. JSON 兜底逻辑还在
 *
 * 跑法（先准备好 .env，ARK_API_KEY/ARK_MODEL 必填）：
 *   npm run test:responses                # 默认 user-chat
 *   npm run test:responses dawn-plan      # 切场景
 */

import { buildPrompt } from '../server/context.js';
import { think } from '../server/brain-responses.js';

const SCENARIOS = {
  'user-chat': {
    desc: '工作时主动找 DJ 切风格',
    userInput: '换点安静的，等下要写东西',
    env: {
      now: '2026-04-28 14:30 周二',
      weather: '上海，多云转阴，15°C',
      currentTrack: { id: 26196300, name: '玩乐', artist: '方大同', album: '15' },
      queue: [
        { id: 26196300, name: '玩乐', artist: '方大同', status: 'current' },
      ],
    },
  },
  'morning-open': {
    desc: '早 9:00 开播 · 工作日多云',
    userInput: '',
    env: {
      now: '2026-04-28 09:00 周二',
      weather: '上海，多云，14°C，风 3 级',
      calendar: '10:00 设计评审 (45min) · 14:30 1:1 with leader',
    },
  },
  'dawn-plan': {
    desc: '早 7:00 规划今天的节目骨架',
    userInput: '',
    env: {
      now: '2026-04-28 07:00 周二',
      weather: '上海，多云，今日 14~19°C',
      calendar: '10:00 设计评审 (45min) · 14:30 1:1 (30min) · 19:30 健身',
    },
  },
  'chat-only': {
    desc: '纯闲聊（minimal effort）',
    userInput: '今天天气真不错',
    env: {
      now: '2026-04-28 11:30 周二',
      weather: '上海，晴，18°C',
      currentTrack: { id: 27483203, name: '富士山下', artist: '陈奕迅' },
    },
  },
};

const which = process.argv[2] || 'user-chat';
const sc = SCENARIOS[which];
if (!sc) {
  console.error(`未知场景：${which}`);
  console.error(`可选：${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(1);
}

const c = (s, code) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s) => c(s, 90);
const bold = (s) => c(s, 1);
const green = (s) => c(s, 32);
const red = (s) => c(s, 31);
const cyan = (s) => c(s, 36);
const yellow = (s) => c(s, 33);
const turquoise = (s) => c(s, 38) + '\x1b[5;43m';

console.log(bold(`\n[Responses API] 场景=${which}  ${dim('· ' + sc.desc)}`));
if (sc.userInput) console.log(dim(`[输入] ${sc.userInput}`));
console.log(dim(`[模型] ${process.env.ARK_MODEL || '(未设置 ARK_MODEL)'}`));

const prompt = await buildPrompt({
  trigger: which,
  userInput: sc.userInput,
  env: sc.env,
});

console.log(
  dim(
    `[prompt] instructions(=cacheable)=${prompt.cacheable.length}字符  ` +
      `input(=dynamic)=${prompt.dynamic.length}字符`,
  ),
);

const t0 = Date.now();
process.stdout.write(dim('[豆包·responses] 思考中'));
const heartbeat = setInterval(() => process.stdout.write(dim('.')), 2000);

const r = await think({
  ...prompt,
  meta: { trigger: which, currentTrack: sc.env.currentTrack },
});

clearInterval(heartbeat);
process.stdout.write('\n');
const dt = Date.now() - t0;

if (r.ok) {
  console.log(green(`[豆包·responses] ✓ ${dt}ms  mode=${r.raw?.mode || '?'}`));
  if (r.raw?.id) console.log(cyan(`[response_id] ${r.raw.id}  `) + dim('（v2 接 previous_response_id 用这个）'));
} else {
  console.log(red(`[豆包·responses] × ${dt}ms  ${r.error}`));
}

if (r.raw?.usage) {
  const u = r.raw.usage;
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  const ratio = u.prompt_tokens ? Math.round((cached / u.prompt_tokens) * 100) : 0;
  const reasoning = u.reasoning_tokens || 0;
  const reasonRatio = u.completion_tokens ? Math.round((reasoning / u.completion_tokens) * 100) : 0;
  console.log(
    dim(
      `[用量] prompt=${u.prompt_tokens}（${cached} cached, ${ratio}%）` +
        ` completion=${u.completion_tokens}（${reasoning} reasoning, ${reasonRatio}%）` +
        ` total=${u.total_tokens}`,
    ),
  );
}
if (r.raw?.caching != null) {
  console.log(dim(`[caching] ${r.raw.caching ? '✓ 服务端缓存命中' : '× 未启用/未命中'}`));
}
if (r.raw?.web_search_calls?.length) {
  console.log(dim(`[web_search] 调用 ${r.raw.web_search_calls.length} 次：`));
  for (const q of r.raw.web_search_calls) console.log(dim(`    ▸ ${q}`));
}

console.log();
if (r.result.say) {
  console.log(bold('— DJ 开口 —'));
  console.log(cyan(r.result.say));
  console.log();
}
if (r.result.play?.length) {
  console.log(bold('— 播放队列 —'));
  for (const p of r.result.play) {
    console.log(`  ${green('▸')} ${p.query}` + (p.reason ? dim(`   (${p.reason})`) : ''));
  }
  console.log();
}
if (r.result.segue) {
  console.log(bold('— 过场词 —'));
  console.log(yellow(r.result.segue));
  console.log();
}
if (r.result.reason) {
  console.log(dim('— 内部 reason —'));
  console.log(dim(r.result.reason));
  console.log();
}

if (!r.ok) process.exit(1);
