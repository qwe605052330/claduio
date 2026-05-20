import { useEffect, useRef } from 'react';
import { useStore } from '../store';
import { postTrackIntro, type TrackIntroResponse } from '../lib/api';
import { speak, cancel as cancelTts } from '../lib/tts';
import { usePlayerCtx } from './PlayerContext';
import type { SpeechJob } from '../store';

/**
 * DJ 段内报幕守望者。
 *
 * 监听 mainCursor 变化 → 检测高亮歌曲 → 触发报幕流程：
 *   setDjState('announcing') → POST /api/track-intro → pushChat + TTS → markAnnounced
 *
 * 边界：
 *   - 仅 main 模式生效（scratch 不触发）
 *   - 已报幕的 track 跳过（幂等）
 *   - djState 不为 'live' 时跳过（已有 speech 在进行）
 *   - 5s LLM 超时 → 本地拼兜底 say
 */

export function useTrackIntro() {
  const mainCursor = useStore((s) => s.mainCursor);
  const mainQueue = useStore((s) => s.mainQueue);
  const playMode = useStore((s) => s.playMode);
  const setDjState = useStore((s) => s.setDjState);
  const pushChat = useStore((s) => s.pushChat);
  const markAnnounced = useStore((s) => s.markAnnounced);
  const enqueueSpeech = useStore((s) => s.enqueueSpeech);
  const dequeueSpeech = useStore((s) => s.dequeueSpeech);
  const setSpeechCurrent = useStore((s) => s.setSpeechCurrent);
  const speechCurrent = useStore((s) => s.speechCurrent);

  const player = usePlayerCtx();

  // 追踪上一次 mainCursor，用于检测「新歌开始」
  const prevCursorRef = useRef<number>(-1);
  // 当前正在执行的 speech job id（防重入）
  const inFlightRef = useRef<boolean>(false);
  // 组件卸载时 abort 在途 fetch（防止刷新后的旧响应干扰新页面）
  const abortRef = useRef<AbortController | null>(null);

  // 卸载清理
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // 监听 mainCursor 变化
  useEffect(() => {
    if (playMode !== 'main') return;
    if (mainCursor < 0 || mainCursor >= mainQueue.length) return;
    if (mainCursor === prevCursorRef.current) return;

    prevCursorRef.current = mainCursor;
    const track = mainQueue[mainCursor];
    if (!track) return;

    // 幂等判断：track 自身携带 announced 标记
    if (track.highlight !== true) return;
    if (track.announced) return;

    // 创建 speech job 并入队
    const job: SpeechJob = {
      type: 'track-intro',
      trackId: track.id,
      timestamp: Date.now(),
    };
    enqueueSpeech(job);

    // 如果当前没有 speech 在执行且 djState 是 live，立即消费队首
    if (!getState().speechCurrent && !inFlightRef.current && getState().djState === 'live') {
      consumeQueue();
    }
  }, [mainCursor, mainQueue, playMode]);

  // 当 speechCurrent 变为 null 且队列非空时，自动消费下一个
  useEffect(() => {
    if (!speechCurrent && getState().speechQueue.length > 0 && getState().djState === 'live') {
      consumeQueue();
    }
  }, [speechCurrent]);

  function getState() {
    return useStore.getState();
  }

  async function consumeQueue() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;

    const job = dequeueSpeech();
    if (!job) {
      inFlightRef.current = false;
      return;
    }

    setSpeechCurrent(job);

    try {
      if (job.type === 'track-intro') {
        await executeTrackIntro(job);
      } else if (job.type === 'slot-open') {
        await executeSlotOpenSpeech(job);
      }
    } finally {
      setSpeechCurrent(null);
      inFlightRef.current = false;
    }
  }

  async function executeTrackIntro(job: SpeechJob) {
    const s = getState();
    const track = s.mainQueue[s.mainCursor];
    if (!track || track.id !== job.trackId) {
      // 歌曲已经被切走了——跳过报幕，不念
      return;
    }
    if (!track.highlight || track.announced) {
      return;
    }

    // 设置 announcing 状态，锁定 UI
    setDjState('announcing');

    // 发起 LLM 生成
    const segIdx = getCurrentSegIdx(s);
    const segment = segIdx >= 0 ? s.segments[segIdx] : undefined;

    // 创建新的 AbortController，abort 旧的
    abortRef.current?.abort();
    abortRef.current = new AbortController();

    let say: string;
    try {
      const resp = await postTrackIntroWithTimeout({
        track: {
          id: Number(track.id),
          name: track.name,
          artist: track.artist,
        },
        segment: segment
          ? { time: segment.time, slot: segment.slot, title: segment.title, mood: segment.mood, vibe: segment.vibe }
          : undefined,
        highlightAngle: track.highlightAngle,
      }, abortRef.current.signal);
      say = resp.say;
    } catch {
      // 超时或网络失败 → 兜底 say
      say = `${track.artist ? track.artist + '的' : ''}《${track.name}》。`;
    }

    // TTS 念稿（叠在 BGM 上）
    setDjState('speaking');
    player.duckTo(0.25, 600);

    const msgId = nextChatId();
    pushChat({
      id: msgId,
      role: 'dj',
      text: say,
      timestamp: Date.now(),
      meta: { source: 'track-intro', trackId: track.id },
    });

    cancelTts();
    try {
      await speak(say, { rate: 1.0 });
    } catch {
      // TTS 失败也不阻塞
    }

    // TTS 成功后才标记——确保下次不会补偿报幕
    markAnnounced(track.id);

    // 念完 → 判断队列是否为空
    const after = getState();
    if (after.speechQueue.length === 0) {
      player.duckTo(1.0, 600);
    }

    setDjState('live');
  }

  async function executeSlotOpenSpeech(job: SpeechJob) {
    const say = job.say || '';
    if (!say) {
      setDjState('live');
      return;
    }

    setDjState('speaking');
    player.duckTo(0.25, 600);

    if (!job.chatPushed) {
      pushChat({
        id: nextChatId(),
        role: 'dj',
        text: say,
        timestamp: Date.now(),
      });
    }

    cancelTts();
    await speak(say, { rate: 1.0 });

    const after = getState();
    if (after.speechQueue.length === 0) {
      player.duckTo(1.0, 600);
    }
    setDjState('live');
  }

  return { consumeQueue };
}

function getCurrentSegIdx(s: ReturnType<typeof useStore.getState>): number {
  if (s.playMode !== 'main' || s.mainCursor < 0) return -1;
  const bs = s.segmentBoundaries;
  for (let i = bs.length - 1; i >= 0; i--) {
    if (s.mainCursor >= bs[i]) return i;
  }
  return -1;
}

async function postTrackIntroWithTimeout(
  params: {
    track: { id: number; name: string; artist: string };
    segment?: { time: string; slot: string; title: string; mood: string; vibe: string };
    highlightAngle?: string;
  },
  signal?: AbortSignal,
): Promise<TrackIntroResponse> {
  const TIMEOUT_MS = 60000;
  const result = await Promise.race([
    postTrackIntro(params, signal),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('track-intro timeout')), TIMEOUT_MS),
    ),
  ]);
  return result;
}

let chatId = 0;
function nextChatId(): string {
  chatId += 1;
  return `ti_${Date.now()}_${chatId}`;
}
