import { FONT5x7 } from './font5x7';
import styles from './styles.module.css';

type SizeName = 'clock' | 'name' | 'small' | 'micro';

interface SizeSpec {
  /** 单点像素 */
  px: number;
  /** 字符之间的空白像素数（按 px 倍数） */
  gap: number;
}

const SIZE: Record<SizeName, SizeSpec> = {
  clock: { px: 7, gap: 1.3 },
  name: { px: 3, gap: 1 },
  small: { px: 2, gap: 1 },
  micro: { px: 2, gap: 1 },
};

export interface PixelTextProps {
  text: string;
  size?: SizeName;
  glow?: boolean;
  color?: string;
  className?: string;
  style?: React.CSSProperties;
  letterSpacingPx?: number;
  stagger?: number;
}

const COLS = 5;
const ROWS = 7;

export function PixelText({
  text,
  size = 'name',
  glow = false,
  color = 'currentColor',
  className,
  style,
  letterSpacingPx,
  stagger,
}: PixelTextProps) {
  const spec = SIZE[size];
  const gapPx = (letterSpacingPx ?? spec.gap) * spec.px;
  const charW = COLS * spec.px;
  const charH = ROWS * spec.px;

  const upper = text.toUpperCase();
  const total = upper.length;
  const width = total * charW + Math.max(0, total - 1) * gapPx;
  const height = charH;

  const rects: React.ReactElement[] = [];
  for (let i = 0; i < upper.length; i += 1) {
    const ch = upper[i];
    const glyph = FONT5x7[ch] ?? FONT5x7[' '];
    const x0 = i * (charW + gapPx);
    for (let r = 0; r < ROWS; r += 1) {
      for (let c = 0; c < COLS; c += 1) {
        if (glyph[r][c]) {
          const rx = x0 + c * spec.px + (size === 'clock' ? 0.5 : 0);
          rects.push(
            <rect
              key={`${i}-${r}-${c}`}
              x={rx}
              y={r * spec.px + (size === 'clock' ? 0.5 : 0)}
              width={size === 'clock' ? spec.px - 1 : spec.px}
              height={size === 'clock' ? spec.px - 1 : spec.px}
              className={stagger ? styles.staggerPixel : undefined}
              style={stagger ? { animationDelay: `${(rx / width) * stagger}ms` } : undefined}
            />,
          );
        }
      }
    }
  }

  const cls = [styles.root, glow ? styles.glow : '', className].filter(Boolean).join(' ');

  return (
    <svg
      className={cls}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ color, ...style }}
      aria-label={text}
      role="img"
      shapeRendering="crispEdges"
    >
      <g fill="currentColor">{rects}</g>
    </svg>
  );
}
