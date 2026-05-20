import { useRef } from 'react';
import { fmtTime } from '../../hooks/usePlayer';
import { PixelText } from '../PixelText';
import styles from './styles.module.css';

interface Props {
  current: number;
  duration: number;
  onSeek: (ratio: number) => void;
}

export function ProgressBar({ current, duration, onSeek }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const ratio = duration > 0 ? Math.min(1, current / duration) : 0;

  function handleClick(e: React.MouseEvent<HTMLDivElement>) {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const r = (e.clientX - rect.left) / rect.width;
    onSeek(r);
  }

  return (
    <div className={styles.progressWrap}>
      <div
        ref={rootRef}
        className={styles.progressTrack}
        onClick={handleClick}
        role="slider"
        aria-label="进度条"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
      >
        <div
          className={styles.progressFill}
          style={{ width: `${ratio * 100}%` }}
        />
        <div
          className={styles.progressHead}
          style={{ left: `${ratio * 100}%` }}
        />
      </div>
      <div className={styles.progressTimes}>
        <PixelText text={fmtTime(current)} size="small" />
        <PixelText text={fmtTime(duration)} size="small" />
      </div>
    </div>
  );
}
