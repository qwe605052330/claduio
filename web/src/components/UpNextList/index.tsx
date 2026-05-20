import { useState } from 'react';
import { useStore } from '../../store';
import { PixelText } from '../PixelText';
import styles from './styles.module.css';
import type { Track } from '../../lib/types';

/**
 * P2 · 队列展示（v2：只看当前段）
 *
 * 主队列：只渲染"当前段"——上面的过往段、下面的未来段都不进这个面板了，
 *        想看完整节目单走右侧 ScheduleDrawer。
 * 散点队列：单独一区，标 SCRATCH，置顶展示。
 *
 * 当前 player 在哪条轨用 playMode 体现，标题区给个 NOW 标记。
 */

export function UpNextList() {
  const mainQueue = useStore((s) => s.mainQueue);
  const mainCursor = useStore((s) => s.mainCursor);
  const segmentBoundaries = useStore((s) => s.segmentBoundaries);
  const segments = useStore((s) => s.segments);
  const scratchQueue = useStore((s) => s.scratchQueue);
  const scratchCursor = useStore((s) => s.scratchCursor);
  const playMode = useStore((s) => s.playMode);
  const collapsed = useStore((s) => s.queueCollapsed);
  const skippedIds = useStore((s) => s.skippedIds);
  const toggleSkip = useStore((s) => s.toggleSkip);
  const removeFromScratch = useStore((s) => s.removeFromScratch);
  const djState = useStore((s) => s.djState);
  const announcing = djState === 'announcing';

  // 两个 section 的折叠态——纯 UI 局部 state，刷新即重置（默认全展开）
  const [scratchCollapsed, setScratchCollapsed] = useState(false);
  const [mainCollapsed, setMainCollapsed] = useState(false);

  // 当前段下标：以 mainCursor 为准（不依赖 playMode；scratch 时也要让用户知道
  // 主队列回来后会从哪段继续）
  let currentSegIdx = -1;
  if (segmentBoundaries.length > 0) {
    const cursorRef = mainCursor >= 0 ? mainCursor : 0;
    for (let i = segmentBoundaries.length - 1; i >= 0; i--) {
      if (cursorRef >= segmentBoundaries[i]) {
        currentSegIdx = i;
        break;
      }
    }
    // mainCursor 还没到第 0 段（极少数情况）→ 回退到 0
    if (currentSegIdx < 0 && segments.length > 0) currentSegIdx = 0;
  }

  // 当前段的歌（带绝对下标，因为 setCursor / removeTrack 用的是 mainQueue 的绝对下标）
  let currentSeg: {
    time: string;
    title: string;
    mood: string;
    tracks: Array<{ t: Track; absIdx: number }>;
  } | null = null;
  if (currentSegIdx >= 0 && segments[currentSegIdx]) {
    const start = segmentBoundaries[currentSegIdx] ?? 0;
    const end = segmentBoundaries[currentSegIdx + 1] ?? mainQueue.length;
    const tracks: Array<{ t: Track; absIdx: number }> = [];
    for (let j = start; j < end; j++) {
      if (mainQueue[j]) tracks.push({ t: mainQueue[j], absIdx: j });
    }
    currentSeg = {
      time: segments[currentSegIdx].time,
      title: segments[currentSegIdx].title,
      mood: segments[currentSegIdx].mood,
      tracks,
    };
  }

  // 当前段剩余 + scratch 剩余
  const segRemaining = (() => {
    if (!currentSeg || playMode !== 'main' || mainCursor < 0) {
      return currentSeg?.tracks.length ?? 0;
    }
    const start = segmentBoundaries[currentSegIdx] ?? 0;
    const end = segmentBoundaries[currentSegIdx + 1] ?? mainQueue.length;
    if (mainCursor >= end) return 0;
    return end - Math.max(start, mainCursor);
  })();
  const scratchRemaining =
    scratchCursor >= 0 ? Math.max(0, scratchQueue.length - scratchCursor) : scratchQueue.length;
  const headerCount = segRemaining + scratchRemaining;
  const isAllEmpty = !currentSeg && scratchQueue.length === 0;

  return (
    <section className={`${styles.list} ${collapsed ? styles.collapsed : ''}`}>
      <header className={styles.header}>
        <PixelText text="UP NEXT" size="micro" letterSpacingPx={2} />
        <div className={styles.hairline} />
        <PixelText text={String(headerCount).padStart(2, '0')} size="micro" />
      </header>

      {isAllEmpty && (
        <div className={styles.empty}>队列空着，等节目单加载或者跟 Claudio 说点啥。</div>
      )}

      {/* === Scratch 区（仅当有散点歌时显示，置顶展示）=== */}
      {scratchQueue.length > 0 && (
        <div className={styles.section}>
          <button
            className={`${styles.sectionHead} ${styles.sectionHeadBtn} ${
              playMode === 'scratch' ? styles.sectionHeadActive : ''
            }`}
            onClick={() => setScratchCollapsed((v) => !v)}
            aria-expanded={!scratchCollapsed}
            type="button"
          >
            <ChevronIcon collapsed={scratchCollapsed} />
            <span className={styles.sectionTitle}>你点的</span>
            <div className={styles.sectionMeta}>
              <span className={styles.sectionTag}>SCRATCH</span>
              <span className={styles.sectionMood}>{`${scratchQueue.length} 首`}</span>
            </div>
          </button>
          <ol className={`${styles.items} ${scratchCollapsed ? styles.itemsCollapsed : ''}`}>
            {scratchQueue.map((t, i) => {
              const isCurrent = playMode === 'scratch' && i === scratchCursor;
              const isPast = playMode === 'scratch' && i < scratchCursor;
              const isSkipped = skippedIds.has(t.id);
              return (
                <li
                  key={t.id}
                  className={`${styles.item} ${isCurrent ? styles.currentItem : ''} ${
                    isPast ? styles.pastItem : ''
                  } ${isSkipped ? styles.skippedItem : ''}`}
                >
                  <button
                    className={styles.itemBtn}
                    onClick={() => {
                      if (isSkipped || announcing) return;
                      useStore.setState({ playMode: 'scratch' });
                      useStore.getState().setCursor(i);
                    }}
                    disabled={isSkipped || announcing}
                    title={isSkipped ? '已标记为不听，点右侧"听"恢复' : announcing ? 'DJ 在报幕中' : `${t.name} — ${t.artist}`}
                    type="button"
                  >
                    <span className={styles.idx}>{String(i + 1).padStart(2, '0')}</span>
                    <span className={styles.name}>{t.name}</span>
                    <span className={styles.artist}>{t.artist}</span>
                  </button>
                  <button
                    className={`${styles.skipBtn} ${isSkipped ? styles.skipBtnActive : ''}`}
                    onClick={() => toggleSkip(t.id)}
                    aria-label={isSkipped ? '恢复播放' : '不听这首'}
                    title={isSkipped ? '恢复这首歌' : '不听这首'}
                    type="button"
                    disabled={announcing}
                  >
                    <SkipIcon active={isSkipped} />
                  </button>
                  <button
                    className={styles.deleteBtn}
                    onClick={() => removeFromScratch(t.id)}
                    aria-label="删除这首"
                    title="从「你点的」里删除"
                    type="button"
                    disabled={announcing}
                  >
                    <TrashIcon />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {/* === Main 区：只渲染当前段 === */}
      {currentSeg && (
        <div className={styles.section}>
          <button
            className={`${styles.sectionHead} ${styles.sectionHeadBtn} ${
              playMode === 'main' ? styles.sectionHeadActive : ''
            }`}
            onClick={() => setMainCollapsed((v) => !v)}
            aria-expanded={!mainCollapsed}
            type="button"
          >
            <ChevronIcon collapsed={mainCollapsed} />
            <span className={styles.sectionTitle}>{currentSeg.title}</span>
            <div className={styles.sectionMeta}>
              <span className={styles.sectionTag}>{currentSeg.time}</span>
              <span className={styles.sectionMood}>{currentSeg.mood}</span>
            </div>
          </button>
          <ol className={`${styles.items} ${mainCollapsed ? styles.itemsCollapsed : ''}`}>
            {currentSeg.tracks.map(({ t, absIdx }) => {
              const isCurrent = playMode === 'main' && absIdx === mainCursor;
              const isPast = playMode === 'main' && absIdx < mainCursor;
              const isSkipped = skippedIds.has(t.id);
              return (
                <li
                  key={t.id}
                  className={`${styles.item} ${isCurrent ? styles.currentItem : ''} ${
                    isPast ? styles.pastItem : ''
                  } ${isSkipped ? styles.skippedItem : ''}`}
                >
                  <button
                    className={styles.itemBtn}
                    onClick={() => {
                      if (isSkipped || announcing) return;
                      useStore.setState({ playMode: 'main' });
                      useStore.getState().setCursor(absIdx);
                    }}
                    disabled={isSkipped || announcing}
                    title={isSkipped ? '已标记为不听，点右侧"听"恢复' : announcing ? 'DJ 在报幕中' : `${t.name} — ${t.artist}`}
                    type="button"
                  >
                    <span className={styles.idx}>{String(absIdx + 1).padStart(2, '0')}</span>
                    <span className={styles.name}>{t.name}</span>
                    <span className={styles.artist}>{t.artist}</span>
                  </button>
                  <button
                    className={`${styles.skipBtn} ${isSkipped ? styles.skipBtnActive : ''}`}
                    onClick={() => toggleSkip(t.id)}
                    disabled={announcing}
                    aria-label={isSkipped ? '恢复播放' : '不听这首'}
                    title={isSkipped ? '恢复这首歌' : '不听这首'}
                    type="button"
                  >
                    <SkipIcon active={isSkipped} />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}

/**
 * 「不听」按钮的图标。
 *   active=false  圆 + 斜线（ban）outline，hover 出现，灰色 → 暖色
 *   active=true   同图形 filled 暖色，常驻显示（让用户一眼看出哪些被标）
 */
function SkipIcon({ active }: { active: boolean }) {
  if (active) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
        <circle cx="8" cy="8" r="6.25" fill="currentColor" />
        <line
          x1="4"
          y1="12"
          x2="12"
          y2="4"
          stroke="var(--bg-1, #0a0e0d)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <circle
        cx="8"
        cy="8"
        r="6.25"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
      />
      <line
        x1="4"
        y1="12"
        x2="12"
        y2="4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * 段头折叠 chevron——展开时朝下、收起时朝右，跟主流 disclosure 控件约定一致。
 * 用 transform 旋转，过渡跟整段折叠动画同步。
 */
function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden
      style={{
        transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
        transition: 'transform var(--dur-fast) var(--ease-1)',
        flexShrink: 0,
      }}
    >
      <path
        d="M2 3.5l3 3 3-3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

/**
 * 删除按钮的图标——经典 trash outline，hover 才出现，hover 自身才变 warn 色。
 * 仅 scratch 区使用：节目单 main 区不允许删（破坏段长），只能 skip。
 */
function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path
        d="M3.5 4.5h9M6.5 2.5h3a1 1 0 0 1 1 1v1h-5v-1a1 1 0 0 1 1-1zM4.5 4.5l.6 8a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8M7 7v4M9 7v4"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}
