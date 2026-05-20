import { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useStore, currentSegmentIdx } from '../../store';
import { PixelText } from '../PixelText';
import { MeteorDotField } from '../MeteorDotField';
import { VoxelDj } from './VoxelDj';
import { Tags } from './Tags';
import styles from './styles.module.css';

const STATUS_LABEL: Record<string, string> = {
  boot: 'OFF AIR',
  thinking: 'THINKING',
  speaking: 'SPEAKING',
  announcing: 'INTRO',
  live: 'ON AIR',
  error: 'OFFLINE',
};

const STATUS_DOT_CLASS: Record<string, string> = {
  boot: styles.statusDotBoot,
  thinking: styles.statusDotThinking,
  speaking: styles.statusDotThinking,
  announcing: styles.statusDotThinking,
  live: styles.statusDotLive,
  error: styles.statusDotError,
};

export function ClaudioNamecard() {
  const open = useStore((s) => s.namecardOpen);
  const close = useStore((s) => s.closeNamecard);
  const djState = useStore((s) => s.djState);
  const segments = useStore((s) => s.segments);
  const segmentBoundaries = useStore((s) => s.segmentBoundaries);
  const mainCursor = useStore((s) => s.mainCursor);
  const playMode = useStore((s) => s.playMode);
  const scratchQueue = useStore((s) => s.scratchQueue);
  const scratchCursor = useStore((s) => s.scratchCursor);

  const [closing, setClosing] = useState(false);

  const hoverRef = useRef({ x: -1, y: -1 });

  const handleClose = useCallback(() => {
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      close();
    }, 250);
  }, [close]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, handleClose]);

  if (!open && !closing) return null;

  // Current segment info
  let segTitle: string;
  let relPos: number;
  let segTrackCount: number;

  if (playMode === 'scratch') {
    segTitle = '你点的歌';
    segTrackCount = scratchQueue.length;
    relPos = scratchCursor >= 0 ? scratchCursor + 1 : 0;
  } else {
    const segIdx = currentSegmentIdx(useStore.getState());
    const curSeg = segIdx >= 0 && segIdx < segments.length ? segments[segIdx] : null;
    const segStart = segIdx >= 0 ? (segmentBoundaries[segIdx] ?? 0) : 0;
    const segEnd = segIdx >= 0 ? (segmentBoundaries[segIdx + 1] ?? useStore.getState().mainQueue.length) : 0;
    segTitle = curSeg?.title || '—';
    segTrackCount = segEnd - segStart;
    relPos = mainCursor >= segStart ? mainCursor - segStart + 1 : 1;
  }

  return createPortal(
    <div
      className={`${styles.scrim} ${closing ? styles.scrimClosing : ''}`}
      onClick={handleClose}
    >
      <div
        className={`${styles.card} ${closing ? styles.cardClosing : ''}`}
        onClick={(e) => e.stopPropagation()}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          hoverRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top + 24 };
        }}
        onMouseLeave={() => {
          hoverRef.current = { x: -1, y: -1 };
        }}
      >
        {/* Meteor background */}
        <div className={styles.meteorBg}>
          <MeteorDotField hoverRef={hoverRef} />
        </div>

        {/* Top: avatar + info */}
        <div className={styles.top}>
          <div className={styles.avatarWrap}>
            {open && <VoxelDj />}
          </div>
          <div className={styles.info}>
            <div className={styles.nameRow}>
              <PixelText text="CLAUDIO" size="small" />
              <span className={styles.subtitle}>24小时冒烟打碟</span>
            </div>
          </div>
        </div>

        {/* Mid: description */}
        <div className={styles.desc}>yets专属私人dj 🎧</div>

        {/* Status bar */}
        <div className={styles.statusBar}>
          <div className={styles.statusItem}>
            <span className={`${styles.statusDot} ${STATUS_DOT_CLASS[djState] || styles.statusDotBoot}`} />
            <span>{STATUS_LABEL[djState] || djState}</span>
          </div>
          <div className={styles.statusItem}>
            <span>{segTitle}</span>
          </div>
          <div className={styles.statusItem}>
            <span>{relPos}/{segTrackCount}</span>
          </div>
        </div>

        {/* Tags */}
        <Tags />
      </div>
    </div>,
    document.body,
  );
}
