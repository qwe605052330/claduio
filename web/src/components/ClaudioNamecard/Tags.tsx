import { useMemo } from 'react';
import { useStore } from '../../store';
import styles from './styles.module.css';

export function Tags() {
  const segments = useStore((s) => s.segments);

  const tags = useMemo(() => extractTags(segments), [segments]);

  if (tags.length === 0) return null;

  return (
    <div className={styles.tags}>
      {tags.map((t) => (
        <span key={t} className={styles.tag}>{t}</span>
      ))}
    </div>
  );
}

function extractTags(segs: { mood: string; vibe: string }[]): string[] {
  const set = new Set<string>();

  for (const seg of segs) {
    // mood 拆词：按分隔符切
    for (const t of (seg.mood || '').split(/[·,，、\s/]+/)) {
      const w = t.trim();
      if (w.length >= 2 && !/^\d+$/.test(w)) set.add(w);
    }
    // vibe 提取艺人名《》
    for (const m of (seg.vibe || '').matchAll(/《([^》]{1,20})》/g)) {
      const name = m[1].trim();
      if (name) set.add(name);
    }
    // vibe 中的英文单词（首字母大写）
    for (const w of (seg.vibe || '').split(/[，,\s]+/)) {
      const t = w.trim();
      if (/^[A-Z][a-zA-Z]{1,12}$/.test(t)) set.add(t);
    }
  }

  return [...set].slice(0, 12);
}
