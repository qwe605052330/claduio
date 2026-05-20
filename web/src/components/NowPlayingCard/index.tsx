import { useStore, currentTrack } from '../../store';
import { usePlayerCtx } from '../../hooks/PlayerContext';
import { fmtTime } from '../../hooks/usePlayer';
import { Controls } from './Controls';
import styles from './styles.module.css';
import { useRef, useState, useEffect } from 'react';

export function NowPlayingCard() {
  const playMode = useStore((s) => s.playMode);
  const mainQueue = useStore((s) => s.mainQueue);
  const mainCursor = useStore((s) => s.mainCursor);
  const scratchQueue = useStore((s) => s.scratchQueue);
  const scratchCursor = useStore((s) => s.scratchCursor);
  const toggleQueue = useStore((s) => s.toggleQueue);
  const next = useStore((s) => s.next);
  const prev = useStore((s) => s.prev);
  const djState = useStore((s) => s.djState);

  const { isPlaying, currentTime, duration, toggle, seekRatio } = usePlayerCtx();

  const titleWrapRef = useRef<HTMLDivElement>(null);
  const titleTextRef = useRef<HTMLSpanElement>(null);
  const [marqueeOffset, setMarqueeOffset] = useState(0);
  const [useMarquee, setUseMarquee] = useState(false);

  const queue = playMode === 'scratch' ? scratchQueue : mainQueue;
  const cursor = playMode === 'scratch' ? scratchCursor : mainCursor;

  const track = cursor >= 0 && cursor < queue.length ? queue[cursor] : null;
  const showTitle = track?.name ?? '等待 Claudio 开台';
  const showArtist = track?.artist ?? '';

  useEffect(() => {
    const wrap = titleWrapRef.current;
    const text = titleTextRef.current;
    if (!wrap || !text) return;

    const checkOverflow = () => {
      const isOverflowing = text.scrollWidth > wrap.clientWidth;
      if (isOverflowing) {
        setMarqueeOffset(wrap.clientWidth - text.scrollWidth - 8);
        setUseMarquee(true);
      } else {
        setUseMarquee(false);
      }
    };

    checkOverflow();
    window.addEventListener('resize', checkOverflow);
    return () => window.removeEventListener('resize', checkOverflow);
  }, [showTitle]);

  const locked = djState === 'announcing';
  const canPrev = cursor > 0 && !locked;
  const canNext = cursor >= 0 && cursor < queue.length - 1 && !locked;

  const ratio = duration > 0 ? currentTime / duration : 0;

  function handleProgressClick(e: React.MouseEvent<HTMLDivElement>) {
    if (locked) return;
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const r = (e.clientX - rect.left) / rect.width;
    seekRatio(r);
  }

  return (
    <section className={styles.card} key={track?.id ?? 'empty'}>
      <div className={styles.row}>
        <div className={styles.meta}>
          <MiniSpectrum isPlaying={isPlaying} />
          <div ref={titleWrapRef} className={`${styles.titleWrap} ${useMarquee ? styles.titleWrapMarquee : ''}`} title={showTitle}>
            <span
              ref={titleTextRef}
              className={`${styles.title} ${useMarquee ? styles.titleMarquee : ''}`}
              style={{ '--marquee-offset': `${marqueeOffset}px` } as React.CSSProperties}
            >
              {showTitle}
            </span>
          </div>
        </div>
        <Controls
          isPlaying={isPlaying}
          canPrev={canPrev}
          canNext={canNext}
          onToggle={toggle}
          onPrev={prev}
          onNext={next}
          onToggleQueue={toggleQueue}
        />
      </div>

      <div className={styles.bottomRow}>
        <div className={styles.artist} title={showArtist}>
          {showArtist || '\u00A0'}
        </div>
        <div className={styles.progressWrap}>
          <div className={styles.progressTrack} onMouseDown={handleProgressClick}>
            <div className={styles.progressFill} style={{ width: `${ratio * 100}%` }} />
            <div className={styles.progressHead} style={{ left: `${ratio * 100}%` }} />
          </div>
        </div>
        <div className={styles.time}>
          {fmtTime(currentTime)} / {fmtTime(duration)}
        </div>
      </div>
    </section>
  );
}

/**
 * 「液态发光柱」迷你频谱动效
 * 4 根渐变柱，波浪相位差滚动，带呼吸感
 */
function MiniSpectrum({ isPlaying }: { isPlaying: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animRef = useRef(0);
  const timeRef = useRef(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 28;
    const H = 18;
    const BAR_W = 3.5; // 柱子宽度
    const GAP = 2.5;   // 间距
    const TOTAL_W = 4 * BAR_W + 3 * GAP;
    const startX = (W - TOTAL_W) / 2;

    // 4 根柱子的相位偏移（营造波浪滚动感）
    const phases = [0, 1.2, 2.4, 1.8];
    // 当前高度平滑存储
    const currH = [6, 10, 12, 8];
    const targetH = [6, 10, 12, 8];

    const animate = () => {
      ctx.clearRect(0, 0, W, H);
      timeRef.current += isPlaying ? 0.08 : 0.015; // 播放/暂停速度差 5 倍
      const t = timeRef.current;

      for (let i = 0; i < 4; i++) {
        // 双波叠加：基波 + 慢谐波 = 有机律动
        const wave1 = Math.sin(t * 1.6 + phases[i]);
        const wave2 = Math.sin(t * 0.7 + phases[i] * 0.5) * 0.4;
        const energy = isPlaying ? (wave1 + wave2) : Math.sin(t * 0.3) * 0.2;

        // 基准高度 + 波动范围（中间高，两边稍低）
        const base = [5, 8, 9, 7][i];
        const amp = [7, 9, 8, 7.5][i];
        targetH[i] = base + energy * amp;

        // 超平滑 lerp（每帧只动 8%），完全没有跳变感
        currH[i] += (targetH[i] - currH[i]) * 0.08;

        const x = startX + i * (BAR_W + GAP);
        const h = Math.max(2, Math.min(H, currH[i]));
        const y = H - h;

        // 垂直渐变：底部实 → 顶部透明
        const grad = ctx.createLinearGradient(x, y, x, H);
        const alpha = isPlaying ? 0.9 : 0.55;
        grad.addColorStop(0, `rgba(94, 234, 212, ${alpha * 0.35})`);  // 顶部虚
        grad.addColorStop(0.5, `rgba(94, 234, 212, ${alpha * 0.7})`); // 中间
        grad.addColorStop(1, `rgba(94, 234, 212, ${alpha})`);          // 底部实

        ctx.fillStyle = grad;

        // 液态圆角柱
        const r = BAR_W * 0.45;
        ctx.beginPath();
        ctx.moveTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.lineTo(x + BAR_W - r, y);
        ctx.quadraticCurveTo(x + BAR_W, y, x + BAR_W, y + r);
        ctx.lineTo(x + BAR_W, H);
        ctx.lineTo(x, H);
        ctx.closePath();
        ctx.fill();

        // 顶部微小发光晕
        if (h > 4 && isPlaying) {
          ctx.shadowColor = 'rgba(94, 234, 212, 0.4)';
          ctx.shadowBlur = 2.5;
          ctx.beginPath();
          ctx.arc(x + BAR_W / 2, y + 1, BAR_W / 2.5, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(94, 234, 212, 0.15)';
          ctx.fill();
          ctx.shadowBlur = 0;
        }
      }

      animRef.current = requestAnimationFrame(animate);
    };

    animate();
    return () => cancelAnimationFrame(animRef.current);
  }, [isPlaying]);

  return (
    <canvas
      ref={canvasRef}
      width={28}
      height={18}
      className={styles.spectrumCanvas}
    />
  );
}

export { currentTrack };
