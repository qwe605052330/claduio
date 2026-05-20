import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useStore } from '../../store';
import { useClock } from '../../hooks/useClock';
import { getScheduleToday, postScheduleSegment } from '../../lib/api';
import { MeteorDotField } from '../MeteorDotField';
import type { ScheduleResponse, ScheduleSegment } from '../../lib/types';
import styles from './styles.module.css';

/**
 * 找当前段（a1 模式）：
 *   - cur < items[0].time → -1（一切都是未来）
 *   - 否则 = 满足 time<=cur 的最后一个段下标
 */
function findCurrentIdx(items: ScheduleSegment[], cur: string): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].time <= cur) return i;
  }
  return -1;
}

/**
 * "进行中" 判定模式：
 *   - 'player'  按 mainCursor 推算（实际播放进度，跟 UpNextList 同步；__claudioForceSegue 模拟也跟得上）
 *   - 'clock'   按系统墙钟时间（理论上几点该播哪段，跟实际播放可能有差，比如歌没播完就到点）
 */
type CurMode = 'clock' | 'player';
const CUR_MODE_KEY = 'claudio.scheduleCurMode';
function readCurMode(): CurMode {
  if (typeof window === 'undefined') return 'player';
  const v = window.localStorage.getItem(CUR_MODE_KEY);
  return v === 'clock' ? 'clock' : 'player';
}
// function writeCurMode(m: CurMode) {
//   if (typeof window === 'undefined') return;
//   window.localStorage.setItem(CUR_MODE_KEY, m);
// }

export function ScheduleDrawer() {
  const open = useStore((s) => s.scheduleOpen);
  const close = useStore((s) => s.closeSchedule);
  const mainCursor = useStore((s) => s.mainCursor);
  const segmentBoundaries = useStore((s) => s.segmentBoundaries);
  const { hh, mm } = useClock();
  const cur = `${hh}:${mm}`;

  const [closing, setClosing] = useState(false);
  const hoverRef = useRef({ x: -1, y: -1 });

  const handleClose = useCallback(() => {
    setClosing(true);
    setTimeout(() => {
      setClosing(false);
      close();
    }, 250);
  }, [close]);

  const [data, setData] = useState<ScheduleResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastFetchedAt = useRef(0);
  const [regeneratingIdx, setRegeneratingIdx] = useState<number | null>(null);
  const [regenError, setRegenError] = useState<string | null>(null);

  // 首次打开 + 长时间没拉过时再拉一次（避免每次开关抽屉都打 API）
  useEffect(() => {
    if (!open) return;
    const stale = Date.now() - lastFetchedAt.current > 5 * 60 * 1000;
    if (!stale && data) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    getScheduleToday(ctrl.signal)
      .then((j) => {
        setData(j);
        lastFetchedAt.current = Date.now();
      })
      .catch((e: unknown) => {
        if ((e as { name?: string })?.name === 'AbortError') return;
        setError((e as Error)?.message || 'fetch failed');
      })
      .finally(() => setLoading(false));
    return () => ctrl.abort();
  }, [open, data]);

  // ESC 关
  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, handleClose]);

  const items = data?.schedule ?? [];

  // "进行中" 判定模式（持久化到 localStorage）
  const [curMode /* , setCurMode */] = useState<CurMode>(() => readCurMode());
  // 切换函数随下方按钮一起暂时停用，保留以备恢复
  // function changeCurMode(m: CurMode) {
  //   setCurMode(m);
  //   writeCurMode(m);
  // }

  // 按 mainCursor 推算的播放器段下标（player 模式用 / clock 模式不用）
  const playerSegIdx = useMemo(() => {
    if (mainCursor < 0 || segmentBoundaries.length === 0) return -1;
    for (let i = segmentBoundaries.length - 1; i >= 0; i--) {
      if (mainCursor >= segmentBoundaries[i]) return i;
    }
    return -1;
  }, [mainCursor, segmentBoundaries]);

  // "当前段" 判定：
  //   - player 模式：mainCursor 落在哪段就高亮哪段（实际播放进度）
  //                 启动早期 mainQueue 还没灌时回退到墙钟，避免空高亮
  //   - clock  模式：纯按系统时间，"理论上现在该播哪段"
  // clamp 到 items.length-1 防 store 跟 ScheduleDrawer 自己拉的 sched 有暂时性下标不一致。
  const curIdx = useMemo(() => {
    if (curMode === 'player') {
      if (playerSegIdx >= 0 && playerSegIdx < items.length) return playerSegIdx;
      return findCurrentIdx(items, cur); // 兜底
    }
    return findCurrentIdx(items, cur);
  }, [curMode, playerSegIdx, items, cur]);

  // 展开/收起：默认只展开当前段；data 变更（重排 / 重新拉）时整体重置
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  useEffect(() => {
    if (!data) {
      setExpanded(new Set());
      return;
    }
    const initIdx = curIdx >= 0 ? curIdx : 0;
    setExpanded(new Set(items.length > 0 ? [initIdx] : []));
    // 跨日 / 重排时重置：故意不依赖 curIdx，只在 data 引用变化时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  function toggle(i: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  async function handleRegenerate(i: number) {
    setRegeneratingIdx(i);
    setRegenError(null);
    try {
      const result = await postScheduleSegment(i);
      if (result.ok && data) {
        setData({ ...data, schedule: result.schedule });
      }
    } catch (err) {
      setRegenError((err as Error).message || '重排失败');
    } finally {
      setRegeneratingIdx(null);
    }
  }

  if (!open && !closing) return null;

  return createPortal(
    <div
      className={`${styles.scrim} ${closing ? styles.scrimClosing : ''}`}
      onClick={handleClose}
    >
      <aside
        className={`${styles.drawer} ${closing ? styles.drawerClosing : ''}`}
        role="dialog"
        aria-label="今日节目单"
        aria-hidden={!open}
        onClick={(e) => e.stopPropagation()}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          hoverRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top + 24 };
        }}
        onMouseLeave={() => {
          hoverRef.current = { x: -1, y: -1 };
        }}
      >
        <div className={styles.meteorBg}>
          <MeteorDotField hoverRef={hoverRef} />
        </div>

          <header className={styles.head}>
            <div className={styles.headTitle}>
              <span className={styles.eyebrow}>TODAY · {data?.meta?.day || ''}</span>
              <h2 className={styles.title}>节目单</h2>
            </div>
            {/* <button
              className={styles.closeBtn}
              onClick={handleClose}
              aria-label="关闭节目单"
              type="button"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
                <path
                  d="M3 3 L13 13 M13 3 L3 13"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button> */}
          </header>

        <div className={styles.body}>
          {loading && !data && <div className={styles.placeholder}>读取中…</div>}
          {error && <div className={styles.errorBox}>× {error}</div>}

          {data && items.length === 0 && (
            <div className={styles.placeholder}>今天还没排</div>
          )}

          {items.map((s, i) => {
            const isCurrent = i === curIdx;
            const isPast = curIdx >= 0 && i < curIdx;
            const isOpen = expanded.has(i);
            const tracks = s.tracks ?? [];
            const cnt = tracks.length || s.track_count || 0;
            const cls = [
              styles.row,
              isCurrent ? styles.rowCurrent : '',
              isPast ? styles.rowPast : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <div key={`${s.time}-${i}`} className={cls} style={{ '--i': i } as React.CSSProperties}>
                <button
                  type="button"
                  className={styles.rowHead}
                  onClick={() => toggle(i)}
                  aria-expanded={isOpen}
                  aria-controls={`seg-body-${i}`}
                >
                  <span
                    className={styles.chev}
                    data-open={isOpen ? '1' : '0'}
                    aria-hidden
                  >
                    ▸
                  </span>
                  <span
                    className={styles.marker}
                    aria-label={
                      isCurrent ? '进行中' : isPast ? '已过' : '未开始'
                    }
                  >
                    {isCurrent ? '▶' : isPast ? '·' : ' '}
                  </span>
                  <span className={styles.time}>{s.time}</span>
                  <span className={styles.tTitle}>{s.title}</span>
                  <span className={styles.tCount}>{cnt}首</span>
                </button>
                <div className={styles.rowMood}>{s.mood}</div>
                <div
                  id={`seg-body-${i}`}
                  className={`${styles.rowBody} ${isOpen ? styles.rowBodyOpen : ''}`}
                  aria-hidden={!isOpen}
                >
                  <div className={styles.rowBodyInner}>
                    {s.vibe && (
                      <div className={styles.rowVibe}>“{s.vibe}”</div>
                    )}
                    {tracks.length > 0 ? (
                      <ol className={styles.tracks}>
                        {tracks.map((t, j) => (
                          <li
                            key={`${t.id}-${j}`}
                            className={styles.trackRow}
                            style={{ '--j': j } as React.CSSProperties}
                          >
                            <span className={styles.trackIdx}>
                              {String(j + 1).padStart(2, '0')}
                            </span>
                            <span className={styles.trackArtist}>
                              {(t.artists || []).slice(0, 2).join(' / ') ||
                                '?'}
                            </span>
                            <span className={styles.trackDot}>·</span>
                            <span className={styles.trackName}>
                              《{t.name}》
                            </span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <div className={styles.tracksEmpty}>
                        <span className={styles.tracksEmptyText}>
                          {regenError && regeneratingIdx === i ? regenError : '详情未生成'}
                        </span>
                        <button
                          type="button"
                          className={styles.regenerateBtn}
                          onClick={() => handleRegenerate(i)}
                          disabled={regeneratingIdx !== null}
                          title={
                            regeneratingIdx === i
                              ? '正在生成中...'
                              : regeneratingIdx !== null
                              ? '其他时段正在生成中，请稍候'
                              : '重新生成此时段曲目'
                          }
                        >
                          {regeneratingIdx === i ? (
                            <svg
                              className={styles.spinnerIcon}
                              width="16"
                              height="16"
                              viewBox="0 0 16 16"
                            >
                              <circle
                                cx="8"
                                cy="8"
                                r="6"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeDasharray="20 10"
                                strokeLinecap="round"
                              />
                            </svg>
                          ) : (
                            <svg
                              width="16"
                              height="16"
                              viewBox="0 0 16 16"
                              className={styles.refreshIcon}
                            >
                              <path
                                d="M13.2 9.2c-.2.5-.5.9-.8 1.3l.8.8c-.6.8-1.4 1.5-2.4 2l-1-1c1-.4 1.8-1.1 2.4-2l-.8-.8c.4-.3.8-.6 1.3-.8v1.5zM2.8 6.8c.2-.5.5-.9.8-1.3l-.8-.8c.6-.8 1.4-1.5 2.4-2l1 1c-1 .4-1.8 1.1-2.4 2l.8.8c-.4.3-.8.6-1.3.8v-1.5z"
                                fill="currentColor"
                              />
                            </svg>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                  </div>
                </div>
            );
          })}

          {/* {data?.notes && (
            <div className={styles.notes}>
              <span className={styles.notesLabel}>今日提示</span>
              <span className={styles.notesText}>{data.notes}</span>
            </div>
          )} */}
        </div>

        <footer className={styles.foot}>
          <span className={styles.metaLine}>
            {data?.meta?.inputs ? metaSummary(data.meta.inputs) : '\u00A0'}
          </span>
          <div
            className={styles.modeToggle}
            role="radiogroup"
            aria-label="进行中判定模式"
          >
            <span className={styles.modeLabel}>进行中</span>
          </div>
        </footer>
        </aside>
    </div>,
    document.body,
  );
}

function metaSummary(inp: NonNullable<NonNullable<ScheduleResponse['meta']>['inputs']>): string {
  const bits: string[] = [];
  if (inp.weather) bits.push(inp.weather);
  if (inp.calendar_count != null) bits.push(`日程 ${inp.calendar_count}`);
  // if (inp.daily_pool != null) bits.push(`歌池 ${inp.daily_pool}`);
  return bits.join(' · ');
}
