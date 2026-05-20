#!/usr/bin/env node
/**
 * tools/test-responses-chain.mjs · Responses API 多轮会话链冒烟测试
 *
 * 连发 3 轮模拟真实对话，验证：
 *   1. 第 1 轮：无 previous_response_id，发完整 instructions/input
 *      → log 看到 mode=responses(1st)
 *   2. 第 2、3 轮：自动接前一轮的 response_id
 *      → log 看到 mode=responses(turn+) + chained=true
 *      → cached_tokens 应该比第 1 轮高（服务端隐式缓存稳定前缀）
 *      → prompt_tokens 应该比第 1 轮小很多（不再每轮重发 persona/taste）
 *
 * 跑法：
 *   npm run test:responses:chain
 *
 * 预期输出对比：
 *   轮次1: 1st  prompt=8200(0 cached)
 *   轮次2: chained  prompt=400(7800 cached)   ← caching 命中
 *   轮次3: chained  prompt=420(7800 cached)
 */

import { buildPrompt } from '../server/context.js';
import { think } from '../server/brain-responses.js';
import { snapshot, reset } from '../server/lib/responses-session.js';
import { refineTrigger } from '../server/lib/trigger.js';

const c = (s, code) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s) => c(s, 90);
const bold = (s) => c(s, 1);
const green = (s) => c(s, 32);
const red = (s) => c(s, 31);
const cyan = (s) => c(s, 36);
const yellow = (s) => c(s, 33);

// 三轮连续对话——模拟用户真实使用 pattern：开播 → 闲聊 → 求歌
const TURNS = [
  {
    label: 'T1 · 开播',
    trigger: 'session-start',
    userInput: '',
    env: {
      now: '2026-04-28 09:00 周二',
      weather: '上海，多云，14°C',
      calendar: '10:00 设计评审 (45min)',
    },
  },
  {
    label: 'T2 · 闲聊',
    trigger: 'user-chat',
    userInput: '上一首歌挺好听的，是谁的？',
    env: {
      now: '2026-04-28 09:05 周二',
      weather: '上海，多云，14°C',
    },
  },
  {
    label: 'T3 · 求歌',
    trigger: 'user-chat',
    userInput: '换点更专注的，开始干活了',
    env: {
      now: '2026-04-28 09:10 周二',
      weather: '上海，多云，14°C',
    },
  },
];

console.log(bold(`\n[Responses 多轮会话链冒烟测试] 连发 3 轮`));
console.log(dim(`[模型] ${process.env.ARK_MODEL || '(未设置)'}`));
console.log(dim(`[caching] ${process.env.ARK_RESPONSES_CACHING === '1' ? 'enabled' : 'disabled'}`));
console.log();

// 干净起点
reset('test-start');

const results = [];

for (const [i, turn] of TURNS.entries()) {
  console.log(bold(`\n━━━ ${turn.label} ━━━`));
  // 模拟 router 行为：走一次 refineTrigger，闲聊降级到 chat-only
  const refinedTrigger = refineTrigger(turn.trigger, turn.userInput);
  const triggerTag =
    refinedTrigger !== turn.trigger
      ? `${turn.trigger} → ${cyan(refinedTrigger)}`
      : turn.trigger;
  console.log(dim(`trigger=${triggerTag}  input=${JSON.stringify(turn.userInput || '(none)')}`));

  const before = snapshot();
  console.log(
    dim(
      `[会话链 before] lastResponseId=${before.lastResponseId || '(none)'}` +
        ` age=${before.age_ms ?? '-'}ms`,
    ),
  );

  const prompt = await buildPrompt({
    trigger: refinedTrigger,
    userInput: turn.userInput,
    env: turn.env,
  });
  console.log(
    dim(
      `[prompt] cacheable=${prompt.cacheable.length}字符 dynamic=${prompt.dynamic.length}字符`,
    ),
  );

  const t0 = Date.now();
  process.stdout.write(dim('调用中'));
  const heartbeat = setInterval(() => process.stdout.write(dim('.')), 1500);

  const r = await think({
    ...prompt,
    meta: { trigger: refinedTrigger, currentTrack: turn.env.currentTrack },
    useSession: true,
  });

  clearInterval(heartbeat);
  process.stdout.write('\n');
  const dt = Date.now() - t0;

  const after = snapshot();
  if (r.ok) {
    const tag = r.raw?.chained ? cyan('chained') : yellow('1st');
    console.log(
      green(`✓ ${dt}ms`) +
        `  ${tag}` +
        (r.raw?.id ? `  resp_id=${dim(r.raw.id.slice(0, 18))}…` : ''),
    );
  } else {
    console.log(red(`× ${dt}ms  ${r.error}`));
  }

  if (r.raw?.usage) {
    const u = r.raw.usage;
    const cached = u.prompt_tokens_details?.cached_tokens || 0;
    const ratio = u.prompt_tokens ? Math.round((cached / u.prompt_tokens) * 100) : 0;
    const reasoning = u.reasoning_tokens || 0;
    console.log(
      dim(
        `[用量] prompt=${u.prompt_tokens}（${cached} cached, ${ratio}%）` +
          ` completion=${u.completion_tokens}（${reasoning} reasoning）` +
          ` total=${u.total_tokens}`,
      ),
    );
    results.push({ turn: turn.label, dt, ...u, cached, ratio });
  }

  if (r.raw?.caching != null) {
    console.log(dim(`[caching] ${r.raw.caching ? '✓ 服务端真正用了缓存' : '× 未启用/未命中'}`));
  }
  console.log(dim(`[会话链 after]  lastResponseId=${after.lastResponseId?.slice(0, 18) || '-'}…`));

  if (r.result.say) {
    console.log(cyan(`DJ: ${r.result.say.slice(0, 120)}${r.result.say.length > 120 ? '…' : ''}`));
  }
  if (r.result.play?.length) {
    console.log(dim(`歌: ${r.result.play.map((p) => p.query).join(' / ')}`));
  }
}

// =====================================================
// 总结：横向看 3 轮 prompt_tokens 是否在第 2 轮起明显下降
// =====================================================
console.log(bold('\n\n━━━ 三轮汇总 ━━━'));
console.log(dim('轮次              延迟    prompt        cached       completion'));
for (const r of results) {
  const line =
    `${r.turn.padEnd(16)}  ${String(r.dt).padStart(5)}ms  ` +
    `${String(r.prompt_tokens).padStart(6)}  ` +
    `${String(r.cached).padStart(6)}(${r.ratio}%)  ` +
    `${String(r.completion_tokens).padStart(6)}`;
  console.log(line);
}

if (results.length >= 2) {
  const first = results[0];
  const last = results[results.length - 1];
  const promptCut = first.prompt_tokens - last.prompt_tokens;
  const promptCutPct = first.prompt_tokens
    ? Math.round((promptCut / first.prompt_tokens) * 100)
    : 0;
  console.log();
  if (promptCut > 0) {
    console.log(
      green(`✓ 末轮 prompt 比首轮少 ${promptCut} token (-${promptCutPct}%)`) +
        dim(' —— 多轮链生效'),
    );
  } else {
    console.log(
      yellow(`⚠ 末轮 prompt 没比首轮少（差 ${-promptCut}）`) +
        dim(' —— previous_response_id 可能没接上 / 模型不认账'),
    );
  }
  if (last.cached > first.cached) {
    console.log(
      green(`✓ cached_tokens 从 ${first.cached} 涨到 ${last.cached}`) +
        dim(' —— caching 命中'),
    );
  }
}
console.log();
