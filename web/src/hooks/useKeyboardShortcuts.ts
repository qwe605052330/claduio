// 全局键盘快捷键：Space 播放/暂停，左右方向键切歌（与播放器按钮禁用状态一致）
import { useEffect } from 'react';
import { usePlayerCtx } from './PlayerContext';
import { useStore } from '../store';

export function useKeyboardShortcuts() {
  const { toggle } = usePlayerCtx();
  const next = useStore((s) => s.next);
  const prev = useStore((s) => s.prev);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable) {
        return;
      }

      const s = useStore.getState();
      const queue = s.playMode === 'scratch' ? s.scratchQueue : s.mainQueue;
      const cursor = s.playMode === 'scratch' ? s.scratchCursor : s.mainCursor;
      const locked = s.djState === 'announcing';

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          toggle();
          break;
        case 'ArrowRight': {
          const canNext = cursor >= 0 && cursor < queue.length - 1 && !locked;
          if (!canNext) return;
          e.preventDefault();
          next();
          break;
        }
        case 'ArrowLeft': {
          const canPrev = cursor > 0 && !locked;
          if (!canPrev) return;
          e.preventDefault();
          prev();
          break;
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toggle, next, prev]);
}
