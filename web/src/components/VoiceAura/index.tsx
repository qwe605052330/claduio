import { useEffect, useRef } from 'react';

/**
 * 声之晕染 — 沿聊天室边界均匀扩散的 rim light 光晕。
 *
 *   Canvas 比 room 大一圈，在 room 边界位置画带 shadowBlur 的圆角矩形描边。
 *   辉光从边界向内外均匀弥散，像霓虹管 rim light。
 *   - 音量 → 辉光半径 + 亮度
 *   - 语速 → 辉光微脉动
 *   - 说完 → ~1.2s 消散
 */

interface Props {
  volume: number;
  cadence: number;
  active: boolean;
}

const RGB = '84, 214, 192';
const ROOM_RADIUS = 16;
const CANVAS_PAD = 48;

export function VoiceAura({ volume, cadence, active }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ volume, cadence, active });
  propsRef.current = { volume, cadence, active };
  const smoothVolRef = useRef(0);
  const smoothActiveRef = useRef(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;

    let raf = 0;
    let w = 0, h = 0, dpr = 1;
    let t = 0;

    function readSize() {
      const r = canvas!.getBoundingClientRect();
      const nd = window.devicePixelRatio || 1;
      const nw = Math.round(r.width);
      const nh = Math.round(r.height);
      if (nw === w && nh === h && nd === dpr) return;
      w = nw; h = nh; dpr = nd;
      canvas!.width = Math.round(nw * dpr);
      canvas!.height = Math.round(nh * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    const ro = new ResizeObserver(() => readSize());
    ro.observe(canvas);
    readSize();

    function draw(ms: number) {
      readSize();
      t = ms * 0.001;

      const { volume: vol, cadence: cad, active: act } = propsRef.current;

      smoothVolRef.current += (vol - smoothVolRef.current) * 0.10;
      const sv = smoothVolRef.current;

      const targetActive = act ? 1 : 0;
      smoothActiveRef.current += (targetActive - smoothActiveRef.current) * (act ? 0.12 : 0.035);
      const sa = smoothActiveRef.current;

      ctx.clearRect(0, 0, w, h);
      if (sa < 0.001) { raf = requestAnimationFrame(draw); return; }

      const rx = CANVAS_PAD;
      const ry = CANVAS_PAD;
      const rw = w - CANVAS_PAD * 2;
      const rh = h - CANVAS_PAD * 2;

      // ---- 第 1 层：紧贴边界的锐利辉光 ----
      const blurBase = 24;
      const blurMax = 52;
      const blurR = blurBase + sv * blurMax;
      const cadPulse = 1 + cad * 0.3 * Math.sin(t * 4.5);
      const blur = blurR * cadPulse;

      const alpha = sa * (0.50 + sv * 0.50);

      ctx.beginPath();
      ctx.roundRect(rx, ry, rw, rh, ROOM_RADIUS);

      ctx.shadowColor = `rgba(${RGB}, ${alpha})`;
      ctx.shadowBlur = blur;
      ctx.strokeStyle = `rgba(${RGB}, ${alpha * 0.22})`;
      ctx.lineWidth = 1.5;
      for (let i = 0; i < 3; i++) ctx.stroke();

      // ---- 第 2 层：中等扩散辉光 ----
      ctx.shadowBlur = blur * 2;
      ctx.shadowColor = `rgba(${RGB}, ${alpha * 0.55})`;
      ctx.strokeStyle = `rgba(${RGB}, ${alpha * 0.05})`;
      ctx.lineWidth = 2.5;
      for (let i = 0; i < 2; i++) ctx.stroke();

      // ---- 第 3 层：大范围弥散氛围光 ----
      ctx.shadowBlur = blur * 3.5;
      ctx.shadowColor = `rgba(${RGB}, ${alpha * 0.35})`;
      ctx.strokeStyle = `rgba(${RGB}, 0)`;
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';

      raf = requestAnimationFrame(draw);
    }

    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'absolute',
        left: -CANVAS_PAD,
        top: -CANVAS_PAD,
        width: `calc(100% + ${CANVAS_PAD * 2}px)`,
        height: `calc(100% + ${CANVAS_PAD * 2}px)`,
        maxWidth: 'none',
        zIndex: 1,
        pointerEvents: 'none',
      }}
      aria-hidden
    />
  );
}
