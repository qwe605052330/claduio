import { useStore } from '../../store';
import type { Track } from '../../lib/types';
import styles from './styles.module.css';

/**
 * P2 · 用户点的歌走"散点"轨：
 *   - "播"   → pushScratch([t])   立刻切到 scratch 模式播这首
 *   - "加"   → pushScratch([t])   也是入 scratch 队列尾，跟 main 互不干扰
 *   - 重复加同一首 → 跳过 + 立刻切 scratch 模式继续播
 *
 * 段进度（mainCursor）不会被任何散点歌打断，scratch 播完自动回 main。
 */
export function TrackPicks({ tracks }: { tracks: Track[] }) {
  const pushScratch = useStore((s) => s.pushScratch);
  const scratchQueue = useStore((s) => s.scratchQueue);
  const setCursor = useStore((s) => s.setCursor);

  if (!tracks.length) return null;

  return (
    <ul className={styles.picks}>
      {tracks.map((t) => {
        const inScratch = scratchQueue.some((q) => q.id === t.id);
        return (
          <li key={t.id} className={`${styles.pick} ${inScratch ? styles.pickQueued : ''}`}>
            <div className={styles.pickMeta}>
              <span className={styles.pickName} title={t.name}>{t.name}</span>
              <span className={styles.pickArtist} title={t.artist}>{t.artist}</span>
            </div>
            <div className={styles.pickActions}>
              {inScratch ? (
                <button
                  className={styles.pickBtn}
                  onClick={() => {
                    const idx = scratchQueue.findIndex((q) => q.id === t.id);
                    if (idx >= 0) {
                      useStore.setState({ playMode: 'scratch' });
                      setCursor(idx);
                    }
                  }}
                  type="button"
                  title="切到这首"
                >
                  ▶
                </button>
              ) : (
                <>
                  <button
                    className={styles.pickBtn}
                    onClick={() => {
                      pushScratch([t]);
                      // 立即切到这首：找回它在新 scratchQueue 中的位置（在末尾）
                      // pushScratch 已经把 cursor 指到第一首"未播过"的位置
                      // 所以"播"的语义就是 push + （在 scratch 空时自动会播头一首）
                      const len = useStore.getState().scratchQueue.length;
                      setCursor(len - 1);
                    }}
                    type="button"
                  >
                    ▶
                  </button>
                  <button
                    className={styles.pickBtn}
                    onClick={() => pushScratch([t])}
                    type="button"
                  >
                    ＋
                  </button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
