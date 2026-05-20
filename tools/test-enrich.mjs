// tools/test-enrich.mjs
// ------------------------------------------------------------------
// 测一首歌的"信息卡"（detail/lyric/album/artist/wiki/credits/hotComments）
// 用法：node --env-file=.env tools/test-enrich.mjs "歌名 艺人"
// ------------------------------------------------------------------

import { search, songEnrichment } from '../server/adapters/ncm.js';

const q = process.argv.slice(2).join(' ') || '特别的人 方大同';
console.log(`[search] ${q}`);

const m = await search(q);
if (!m || m._error) {
  console.error('search failed:', m);
  process.exit(1);
}
console.log(`  → matched id=${m.id}  name=${m.name}  artists=${m.artists.join('/')}`);

const data = await songEnrichment(m.id, { force: true });
console.log(`[enrich] from=${data._from} ms=${data._ms}`);
console.log('  has:', {
  detail: !!data.detail,
  album: !!data.album,
  artist: !!data.artist,
  lyric: !!data.lyric,
  wiki: !!data.wiki,
  credits: !!data.credits,
  hot: data.hotComments?.length || 0,
});

if (data.album?.description) {
  console.log('\n[album desc]', data.album.description.slice(0, 280));
}
if (data.artist?.briefDesc) {
  console.log('\n[artist]', data.artist.briefDesc);
}
if (data.wiki?.sections?.length) {
  console.log(`\n[wiki] ${data.wiki.sections.length} sections`);
  for (const s of data.wiki.sections.slice(0, 4)) {
    console.log(` · ${s.title || '(无标题)'} → ${s.paragraphs.length} 段`);
    if (s.paragraphs[0]) console.log('   ' + s.paragraphs[0].slice(0, 160));
  }
}
if (data.credits?.groups?.length) {
  console.log('\n[credits]');
  for (const g of data.credits.groups) console.log(` · ${g.role}: ${g.names.join(', ')}`);
}
if (data.hotComments?.length) {
  console.log('\n[hot comments]');
  for (const c of data.hotComments.slice(0, 3)) {
    console.log(` · @${c.user}(${c.likedCount}赞): ${c.content.slice(0, 80)}`);
  }
}
if (data.lyric?.lyric) {
  const head = data.lyric.lyric.split('\n').slice(0, 8).join(' / ');
  console.log('\n[lyric head]', head);
}

console.log('\n[done]');
