/**
 * 测试 track-intro think() 函数
 * 用法：node --env-file=.env tools/test-track-intro.mjs
 */
import { think } from '../server/track-intro.js';

const testCases = [
  {
    label: 'Handlebars (song)',
    track: { id: 3356286180, name: 'Handlebars', artist: 'JENNIE, Dua Lipa' },
    segment: { time: '11:30', slot: 'morning-open', title: '慢热周末', mood: '暖底华语 · 慢半拍', vibe: '' },
    highlightAngle: 'song',
  },
  {
    label: 'Sacred Play Secret Place (time)',
    track: { id: 26093064, name: 'Sacred Play Secret Place', artist: 'Matryoshka' },
    segment: { time: '11:30', slot: 'morning-open', title: '慢热周末', mood: '暖底华语 · 慢半拍', vibe: '' },
    highlightAngle: 'time',
  },
];

for (const tc of testCases) {
  console.log(`\n=== ${tc.label} ===`);
  console.log(`  歌：${tc.track.name} — ${tc.track.artist}`);

  const t0 = Date.now();
  const result = await think({
    track: tc.track,
    segment: tc.segment,
    highlightAngle: tc.highlightAngle,
  });
  console.log(`  耗时：${Date.now() - t0}ms`);
  console.log(`  say：${result.say}`);
  console.log(`  angle：${result.angle}`);
}
