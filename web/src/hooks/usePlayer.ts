import { useEffect, useRef, useState } from 'react';
import { useStore, currentTrack, currentSegmentIdx } from '../store';
import { prefetchEnrichment, postScheduleProgress } from '../lib/api';

/**
 * 提供一个全局 <audio> 元素 ref + 当前进度状态。
 *
 * 关心的事：
 *   1. 切换 cursor 时把 audio.src 换到当前 track.url
 *   2. 暴露 play/pause/seek 给 UI
 *   3. 暴露 currentTime / duration / state
 *   4. ducking：DJ 说话时音量降到 0.25，说完恢复 1.0（线性 600ms）
 *   5. 播完自动 advance（store.next）
 */

export interface PlayerControls {
  audio: HTMLAudioElement | null;
  audioRef: React.RefObject<HTMLAudioElement>;
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  play: () => Promise<void>;
  pause: () => void;
  toggle: () => void;
  seekRatio: (r: number) => void;
  duckTo: (vol: number, durationMs?: number) => void;
}

export function usePlayer(): PlayerControls {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);

  // 跟随 playMode 切换轨。订阅三个底层字段，其它 derive；保证 main↔scratch 切换 / 段切换都能 trigger 重设 src
  const playMode = useStore((s) => s.playMode);
  const mainCursor = useStore((s) => s.mainCursor);
  const scratchCursor = useStore((s) => s.scratchCursor);
  const mainQueue = useStore((s) => s.mainQueue);
  const scratchQueue = useStore((s) => s.scratchQueue);
  const setAudioState = useStore((s) => s.setAudioState);
  const nextOnEnded = useStore((s) => s.nextOnEnded);

  const cursor = playMode === 'scratch' ? scratchCursor : mainCursor;
  const queue = playMode === 'scratch' ? scratchQueue : mainQueue;

  // 创建 audio 元素（只创建一次）
  useEffect(() => {
    if (audioRef.current) return;
    const el = new Audio();
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    audioRef.current = el;
    // 不挂到 DOM 上也能播，但加上有助于调试
    el.style.display = 'none';
    document.body.appendChild(el);
    return () => {
      el.pause();
      el.src = '';
      el.remove();
    };
  }, []);

  // 跟随 cursor 切换 src
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const t = currentTrack();
    if (!t) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      setIsPlaying(false);
      setAudioState('idle');
      setDuration(0);
      setCurrentTime(0);
      return;
    }
    if (el.src !== location.origin + t.url && !el.src.endsWith(t.url)) {
      el.src = t.url;
      setAudioState('loading');
      el.play().catch((e) => {
        console.warn('[player] play() rejected', e);
        setAudioState('error');
      });
      // 切歌即预热"信息卡"——等用户开口聊"这首歌怎么样"时 server 已 cache hit
      prefetchEnrichment(t.id);
    }
  }, [cursor, queue, setAudioState]);

  // 各种 audio 事件 → state
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onPlay = () => {
      setIsPlaying(true);
      setAudioState('playing');
    };
    const onPause = () => {
      setIsPlaying(false);
      // 不强行写 paused，可能正在 loading 中被打断
      if (el.readyState >= 2 && !el.ended) setAudioState('paused');
    };
    const onTime = () => setCurrentTime(el.currentTime);
    const onDur = () => setDuration(Number.isFinite(el.duration) ? el.duration : 0);
    const onEnded = () => {
      setIsPlaying(false);
      setAudioState('idle');
      // 仅 main 模式下落 progress：scratch 不算节目单进度
      const s = useStore.getState();
      if (s.playMode === 'main' && s.mainCursor >= 0 && s.mainCursor < s.mainQueue.length) {
        const justEnded = s.mainQueue[s.mainCursor];
        const id = Number(justEnded?.id);
        if (Number.isFinite(id) && id > 0) {
          postScheduleProgress({
            playedIds: [id],
            currentSlotIdx: currentSegmentIdx(s),
          });
        }
      }

      // 段边界守卫版的推进：
      //   advanced  → 段内 / 队列内正常推进
      //   looped    → 段内已无歌但墙钟未到下段，回到段首循环（短段歌不够时不会溜进下段）
      //   segment-boundary → 墙钟到点，cursor 不动，由 useSegueWatcher 接手做 duck + 报幕 + 跳段
      //   queue-end → 全队列尾
      const result = nextOnEnded();
      if (result === 'segment-boundary') {
        // 通知 useSegueWatcher 立即接手——别等它 30s 轮询 tick
        window.dispatchEvent(new CustomEvent('claudio:segment-boundary-ready'));
      } else if (result === 'looped') {
        console.info('[player] segment looped (墙钟未到下段，段内歌不够长)');
      } else if (result === 'queue-end') {
        console.info('[player] queue end');
      }
    };
    const onError = () => setAudioState('error');
    const onWaiting = () => setAudioState('loading');
    const onPlaying = () => setAudioState('playing');

    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('durationchange', onDur);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    el.addEventListener('waiting', onWaiting);
    el.addEventListener('playing', onPlaying);
    return () => {
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('durationchange', onDur);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
      el.removeEventListener('waiting', onWaiting);
      el.removeEventListener('playing', onPlaying);
    };
  }, [nextOnEnded, setAudioState]);

  return {
    audio: audioRef.current,
    audioRef: audioRef as React.RefObject<HTMLAudioElement>,
    currentTime,
    duration,
    isPlaying,
    play: async () => {
      const el = audioRef.current;
      if (!el) return;
      await el.play().catch(() => undefined);
    },
    pause: () => {
      audioRef.current?.pause();
    },
    toggle: () => {
      const el = audioRef.current;
      if (!el) return;
      if (el.paused) el.play().catch(() => undefined);
      else el.pause();
    },
    seekRatio: (r) => {
      const el = audioRef.current;
      if (!el || !Number.isFinite(el.duration)) return;
      el.currentTime = Math.max(0, Math.min(1, r)) * el.duration;
    },
    duckTo: (vol, durationMs = 600) => {
      const el = audioRef.current;
      if (!el) return;
      const start = el.volume;
      const t0 = performance.now();
      const tick = () => {
        const now = performance.now();
        const k = Math.min(1, (now - t0) / durationMs);
        el.volume = start + (vol - start) * k;
        if (k < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
  };
}

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
