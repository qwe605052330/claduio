import { useEffect, useRef } from 'react';
import { useStore } from '../../store';
import { useClock } from '../../hooks/useClock';
import { PixelText } from '../PixelText';
import { VoxelDj } from '../ClaudioNamecard/VoxelDj';
import { StatusLamp } from './StatusLamp';
import styles from './styles.module.css';

const dotSpacing = 22;
const dotSize = 2;
const dotOffset = dotSpacing / 2;
const baseDotColor = 'rgba(94, 234, 212, 0.12)';
const meteorMinDelayMs = 1600;
const meteorMaxDelayMs = 3600;
const meteorMinCount = 1;
const meteorMaxCount = 3;
const meteorMaxStaggerMs = 850;
const meteorMinStepMs = 80;
const meteorMaxStepMs = 190;
const meteorMinTailLength = 3;
const meteorMaxTailLength = 8;
const meteorMinBrightness = 0.45;
const meteorMaxBrightness = 1;

type Dot = { x: number; y: number };
type Meteor = {
  path: Dot[];
  startAt: number;
  stepMs: number;
  tail: number[];
  brightness: number;
};

export function DjStatusBar() {
  const djState = useStore((s) => s.djState);
  const toggleSchedule = useStore((s) => s.toggleSchedule);
  const scheduleOpen = useStore((s) => s.scheduleOpen);
  const toggleNamecard = useStore((s) => s.toggleNamecard);
  const { hh, mm, colonOn, dateLabel } = useClock();

  const hoverRef = useRef({ x: -1, y: -1 });

  return (
    <header
      className={styles.bar}
      onMouseMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        hoverRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      }}
      onMouseLeave={() => {
        hoverRef.current = { x: -1, y: -1 };
      }}
    >
      <DotFieldCanvas hoverRef={hoverRef} />
      <div className={styles.topRow}>
        <div className={styles.left}>
          <div className={styles.avatar} aria-hidden>
            <VoxelDj />
          </div>
          <button
            type="button"
            className={styles.djNameBtn}
            onClick={toggleNamecard}
            aria-label="Claudio 名片"
            title="查看 Claudio 名片"
          >
            <PixelText
              text="CLAUDIO"
              size="name"
              letterSpacingPx={2}
              className={styles.djName}
            />
          </button>
        </div>
        <div className={styles.right}>
          <StatusLamp state={djState} />
          <button
            type="button"
            className={`${styles.scheduleBtn} ${scheduleOpen ? styles.scheduleBtnOn : ''}`}
            onClick={toggleSchedule}
            aria-label="今日节目单"
            aria-expanded={scheduleOpen}
            title="今日节目单"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
              <rect x="2.5" y="3.5" width="13" height="11.5" rx="1.5"
                    fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="M6 2 V5 M12 2 V5 M2.5 7.5 H15.5"
                    stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              <circle cx="6" cy="11" r="1" fill="currentColor" />
              <circle cx="9" cy="11" r="1" fill="currentColor" />
              <circle cx="12" cy="11" r="1" fill="currentColor" />
            </svg>
          </button>
        </div>
      </div>

      <div className={styles.clockWrap}>
        <PixelText text={hh} size="clock" />
        <span
          className={styles.colon}
          style={{ opacity: colonOn ? 1 : 0.15 }}
          aria-hidden
        >
          <PixelText text=":" size="clock" />
        </span>
        <PixelText text={mm} size="clock" />
      </div>

      <div className={styles.dateLine}>{dateLabel}</div>
    </header>
  );
}

function DotFieldCanvas({ hoverRef }: { hoverRef?: { current: { x: number; y: number } } }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;

    const canvasCtx = canvasEl.getContext('2d');
    const parentEl = canvasEl.parentElement;
    if (!canvasCtx || !parentEl) return;

    const canvas: HTMLCanvasElement = canvasEl;
    const ctx: CanvasRenderingContext2D = canvasCtx;
    const parent: HTMLElement = parentEl;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let animationFrame = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let activeMeteors: Meteor[] = [];
    let nextMeteorAt = 0;

    const smoothHover = { x: -1, y: -1, targetX: -1, targetY: -1, intensity: 0 };
    const hoverRadius = 90;
    const hoverBrightMax = 0.88;
    const hoverLerpIn = 0.12;
    const hoverLerpOut = 0.06;

    function syncCanvasSize() {
      const rect = parent.getBoundingClientRect();
      const nextDpr = window.devicePixelRatio || 1;
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));

      if (nextWidth === width && nextHeight === height && nextDpr === dpr) return;

      width = nextWidth;
      height = nextHeight;
      dpr = nextDpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function dotPositions() {
      const dots: Dot[] = [];

      for (let y = dotOffset; y <= height; y += dotSpacing) {
        for (let x = dotOffset; x <= width; x += dotSpacing) {
          dots.push({ x, y });
        }
      }

      return dots;
    }

    function randomMeteorPath(dots: Dot[]) {
      const diagonals = new Map<number, Dot[]>();

      for (const dot of dots) {
        const diagonalKey = Math.round((dot.x + dot.y) / dotSpacing);
        const diagonal = diagonals.get(diagonalKey);

        if (diagonal) {
          diagonal.push(dot);
        } else {
          diagonals.set(diagonalKey, [dot]);
        }
      }

      const paths = Array.from(diagonals.values())
        .filter((path) => path.length >= 2)
        .map((path) => path.sort((a, b) => a.y - b.y));

      return paths[Math.floor(Math.random() * paths.length)] ?? [];
    }

    function randomDelay() {
      return meteorMinDelayMs + Math.random() * (meteorMaxDelayMs - meteorMinDelayMs);
    }

    function randomRange(min: number, max: number) {
      return min + Math.random() * (max - min);
    }

    function randomMeteorCount() {
      return meteorMinCount + Math.floor(Math.random() * (meteorMaxCount - meteorMinCount + 1));
    }

    function randomTail() {
      const length = meteorMinTailLength
        + Math.floor(Math.random() * (meteorMaxTailLength - meteorMinTailLength + 1));

      return Array.from({ length }, (_, index) => {
        const progress = index / Math.max(1, length - 1);

        return 0.95 * (1 - progress) ** 1.35 + 0.08;
      });
    }

    function createMeteor(time: number, dots: Dot[]): Meteor {
      return {
        path: randomMeteorPath(dots),
        startAt: time + Math.random() * meteorMaxStaggerMs,
        stepMs: randomRange(meteorMinStepMs, meteorMaxStepMs),
        tail: randomTail(),
        brightness: randomRange(meteorMinBrightness, meteorMaxBrightness),
      };
    }

    function updateMeteors(time: number, dots: Dot[]) {
      activeMeteors = activeMeteors.filter((meteor) => {
        const totalSteps = meteor.path.length + meteor.tail.length;
        const elapsedSteps = Math.floor((time - meteor.startAt) / meteor.stepMs);

        return elapsedSteps < totalSteps;
      });

      if (time < nextMeteorAt) return activeMeteors;

      activeMeteors = [
        ...activeMeteors,
        ...Array.from({ length: randomMeteorCount() }, () => createMeteor(time, dots)),
      ];
      nextMeteorAt = time + meteorMaxStaggerMs + randomDelay();

      return activeMeteors;
    }

    function drawDot(x: number, y: number, size: number, color: string) {
      ctx.fillStyle = color;
      ctx.fillRect(x - size / 2, y - size / 2, size, size);
    }

    function draw(time = 0) {
      syncCanvasSize();
      ctx.clearRect(0, 0, width, height);

      if (hoverRef) {
        const h = hoverRef.current;
        if (h.x >= 0 && h.y >= 0) {
          smoothHover.targetX = h.x;
          smoothHover.targetY = h.y;
          smoothHover.intensity += (1 - smoothHover.intensity) * hoverLerpIn;
        } else {
          smoothHover.intensity += (0 - smoothHover.intensity) * hoverLerpOut;
        }
        smoothHover.x += (smoothHover.targetX - smoothHover.x) * hoverLerpIn;
        smoothHover.y += (smoothHover.targetY - smoothHover.y) * hoverLerpIn;
      } else {
        smoothHover.intensity = 0;
      }

      const hoverActive = smoothHover.intensity > 0.01;

      const dots = dotPositions();
      for (const dot of dots) {
        let color = baseDotColor;

        if (hoverActive) {
          const dx = dot.x - smoothHover.x;
          const dy = dot.y - smoothHover.y;
          const distSq = dx * dx + dy * dy;
          const radiusSq = hoverRadius * hoverRadius;
          if (distSq < radiusSq) {
            const dist = Math.sqrt(distSq);
            const factor = 1 - dist / hoverRadius;
            const eased = factor * factor * smoothHover.intensity;
            const alpha = 0.12 + eased * hoverBrightMax;
            color = `rgba(94, 234, 212, ${Math.min(1, alpha)})`;
          }
        }

        drawDot(dot.x, dot.y, dotSize, color);
      }

      const meteors = reducedMotion ? [] : updateMeteors(time, dots);
      for (const meteor of meteors) {
        if (!meteor.path.length) continue;

        const elapsed = time - meteor.startAt;
        if (elapsed < 0) continue;

        const head = Math.floor(elapsed / meteor.stepMs);

        meteor.tail.forEach((alpha, tailIndex) => {
          const point = meteor.path[head - tailIndex];
          if (!point) return;

          const glowAlpha = 0.45 * meteor.brightness;
          ctx.shadowBlur = tailIndex === 0 ? 14 * meteor.brightness : 8 * meteor.brightness;
          ctx.shadowColor = `rgba(94, 234, 212, ${glowAlpha})`;
          drawDot(
            point.x,
            point.y,
            dotSize,
            `rgba(153, 246, 228, ${Math.min(1, alpha * meteor.brightness)})`,
          );
        });
        ctx.shadowBlur = 0;
      }

      animationFrame = window.requestAnimationFrame(draw);
    }

    const resizeObserver = new ResizeObserver(() => syncCanvasSize());
    resizeObserver.observe(parent);
    draw();

    return () => {
      window.cancelAnimationFrame(animationFrame);
      resizeObserver.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className={styles.dotCanvas} aria-hidden />;
}
