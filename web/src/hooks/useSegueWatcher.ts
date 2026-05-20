import { useEffect, useRef } from 'react';
import { useStore, nextChatId, type SpeechJob } from '../store';
import { postSlotOpen, type SlotOpenResponse } from '../lib/api';
import { speak, cancel as cancelTts } from '../lib/tts';
import { usePlayerCtx } from './PlayerContext';

/**
 * P3 / P5 · 段切换守望者
 *
 * 两条触发路径，按 playMode 分流：
 *
 * ① main 模式（节目单正在播）—— 完整段切：
 *    切歌 + slot-open pushChat + TTS 念稿
 *
 * ② scratch 模式（用户在听点的歌）—— 不切歌但立即报幕：
 *    段列表立即更新到新段 + slot-open pushChat + TTS 念稿
 *    audio 仍跟 scratchCursor，用户的歌不被打断但音量压到 BGM 档
 *
 * 预生成（P5 · 减少 TTS 前尴尬静默）：
 *   - 每次 tick 看"下段距现在 ≤ 30s"立刻 fire-and-forget slot-open
 *   - promise 存 prefetchedRef，两条路径都优先复用
 */
export function useSegueWatcher() {
  const segments = useStore((s) => s.segments);
  const segmentBoundaries = useStore((s) => s.segmentBoundaries);
  const mainQueue = useStore((s) => s.mainQueue);
  const mainCursor = useStore((s) => s.mainCursor);
  const playMode = useStore((s) => s.playMode);
  const djState = useStore((s) => s.djState);
  const setDjState = useStore((s) => s.setDjState);
  const jumpToSegment = useStore((s) => s.jumpToSegment);
  const silentJumpToSegment = useStore((s) => s.silentJumpToSegment);
  const pushChat = useStore((s) => s.pushChat);
  const enqueueSpeech = useStore((s) => s.enqueueSpeech);
  const player = usePlayerCtx();

  const triggeredRef = useRef<Set<number>>(new Set());
  const prefetchedRef = useRef<Map<number, Promise<SlotOpenResponse>>>(new Map());
  const inFlightRef = useRef<boolean>(false);

  useEffect(() => {
    if (segments.length === 0) return;

    const id = window.setInterval(() => {
      tick();
    }, 30000);

    tick();

    const onBoundary = () => tick();
    window.addEventListener('claudio:segment-boundary-ready', onBoundary);

    (window as unknown as { __claudioForceSegue?: () => boolean }).__claudioForceSegue =
      () => {
        let curSeg = -1;
        for (let i = segmentBoundaries.length - 1; i >= 0; i--) {
          if (mainCursor >= segmentBoundaries[i]) {
            curSeg = i;
            break;
          }
        }
        if (curSeg < 0 || curSeg >= segments.length - 1) {
          console.warn('[forceSegue] 已经是最后一段了，没有下段可切');
          return false;
        }
        const toIdx = curSeg + 1;
        triggeredRef.current.delete(toIdx);
        const to = segments[toIdx];
        console.info(
          `[forceSegue] → 段 ${toIdx} (${to?.time} · ${to?.title})`,
        );
        executeSegue(toIdx);
        return true;
      };

    return () => {
      window.clearInterval(id);
      window.removeEventListener('claudio:segment-boundary-ready', onBoundary);
      delete (window as unknown as { __claudioForceSegue?: () => boolean })
        .__claudioForceSegue;
    };

    function tick() {
      if (inFlightRef.current) return;
      if (djState !== 'live') return;
      if (mainCursor < 0) return;

      let curSeg = -1;
      for (let i = segmentBoundaries.length - 1; i >= 0; i--) {
        if (mainCursor >= segmentBoundaries[i]) {
          curSeg = i;
          break;
        }
      }
      if (curSeg < 0 || curSeg >= segments.length - 1) return;

      const now = new Date();
      const cur = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

      // 找当前墙钟所属的目标段（最远的已到时间的段）
      let targetSeg = curSeg;
      for (let i = curSeg + 1; i < segments.length; i++) {
        if (segments[i].time <= cur) {
          targetSeg = i;
        } else {
          break;
        }
      }

      if (targetSeg === curSeg) {
        // 没有需要切的段，只做预生成
        const nextSeg = segments[curSeg + 1];
        if (nextSeg) {
          const in30s = addSecondsToHHMM(now, 30);
          if (nextSeg.time <= in30s && !prefetchedRef.current.has(curSeg + 1) && !nextSeg.opened) {
            prefetchSlotOpen(curSeg + 1);
          }
        }
        return;
      }

      // 跳过中间已过期的段（只标记 triggered，不做 slot-open）
      for (let i = curSeg + 1; i < targetSeg; i++) {
        triggeredRef.current.add(i);
      }

      if (triggeredRef.current.has(targetSeg)) return;

      if (playMode === 'scratch') {
        executeSegueQuiet(targetSeg);
      } else {
        executeSegue(targetSeg);
      }
    }

    function prefetchSlotOpen(toSegIdx: number) {
      const seg = segments[toSegIdx];
      const prev = segments[toSegIdx - 1];
      const firstIdx = segmentBoundaries[toSegIdx] ?? 0;
      const lastIdx = firstIdx - 1;
      const firstTrack = mainQueue[firstIdx];
      const lastTrack = lastIdx >= 0 ? mainQueue[lastIdx] : undefined;
      if (!seg || !firstTrack) return;

      const promise = postSlotOpen({
        segment: {
          time: seg.time,
          slot: seg.slot,
          title: seg.title,
          mood: seg.mood,
          vibe: seg.vibe,
        },
        firstTrack: {
          id: Number(firstTrack.id),
          name: firstTrack.name,
          artist: firstTrack.artist,
        },
        isOpening: false,
        prevSegment: prev
          ? { time: prev.time, title: prev.title, mood: prev.mood, vibe: prev.vibe }
          : undefined,
        prevTrack: lastTrack
          ? { name: lastTrack.name, artist: lastTrack.artist }
          : undefined,
      }).catch((err) => {
        console.warn('[slot-open] prefetch failed', err);
        return {
          ok: true,
          say: `${seg.time} ${seg.title}，先放着听。`,
          fallback: true,
        } as SlotOpenResponse;
      });
      prefetchedRef.current.set(toSegIdx, promise);
    }

    /**
     * scratch 期间切段：不切歌，但立即更新段列表 + slot-open + pushChat + TTS
     *
     * 流程：
     *   1. silentJumpToSegment：段列表 UI 立即更新到新段
     *   2. 拿 slot-open say（优先用预生成）
     *   3. pushChat：消息立即上屏
     *   4. duck scratch 音量到 BGM 档 → setDjState('speaking') → TTS 念稿
     *   5. 念完 → 恢复 scratch 音量 → setDjState('live')
     */
    async function executeSegueQuiet(toSegIdx: number) {
      if (triggeredRef.current.has(toSegIdx)) return;
      if (inFlightRef.current) return;
      triggeredRef.current.add(toSegIdx);
      inFlightRef.current = true;

      const toSeg = segments[toSegIdx];
      if (!toSeg) { inFlightRef.current = false; return; }

      const fromSeg = toSegIdx > 0 ? segments[toSegIdx - 1] : undefined;
      const firstIdx = segmentBoundaries[toSegIdx] ?? 0;
      const lastIdx = firstIdx - 1;
      const firstTrack = mainQueue[firstIdx];
      const lastTrack = lastIdx >= 0 ? mainQueue[lastIdx] : undefined;

      const BGM_VOL = 0.25;
      const BGM_FADE_MS = 400;

      try {
        silentJumpToSegment(toSegIdx);

        if (toSeg.opened || !firstTrack) {
          inFlightRef.current = false;
          prefetchedRef.current.delete(toSegIdx);
          return;
        }

        let sayPromise = prefetchedRef.current.get(toSegIdx);
        if (!sayPromise) {
          sayPromise = postSlotOpen({
            segment: {
              time: toSeg.time,
              slot: toSeg.slot,
              title: toSeg.title,
              mood: toSeg.mood,
              vibe: toSeg.vibe,
            },
            firstTrack: {
              id: Number(firstTrack.id),
              name: firstTrack.name,
              artist: firstTrack.artist,
            },
            isOpening: false,
            prevSegment: fromSeg
              ? { time: fromSeg.time, title: fromSeg.title, mood: fromSeg.mood, vibe: fromSeg.vibe }
              : undefined,
            prevTrack: lastTrack
              ? { name: lastTrack.name, artist: lastTrack.artist }
              : undefined,
          }).catch(
            (): SlotOpenResponse => ({
              ok: true,
              say: `${toSeg.time} ${toSeg.title}，先放着听。`,
              fallback: true,
            }),
          );
        }

        const { say, alreadyOpened: serverAlreadyOpened, fallback: slotFallback } = await sayPromise;

        if (!say?.trim() || serverAlreadyOpened) {
          useStore.getState().markSegmentOpened(toSegIdx);
          inFlightRef.current = false;
          prefetchedRef.current.delete(toSegIdx);
          return;
        }

        pushChat({
          id: nextChatId(),
          role: 'dj',
          text: say,
          timestamp: Date.now(),
        });

        player.duckTo(BGM_VOL, BGM_FADE_MS);
        setDjState('speaking');
        cancelTts();
        await speak(say, { rate: 1.0 });

        if (!slotFallback) {
          useStore.getState().markSegmentOpened(toSegIdx);
        }

        player.duckTo(1, 600);
        setDjState('live');
      } catch (err) {
        console.warn('[segue] quiet failed', err);
        player.duckTo(1, 300);
        setDjState('live');
      } finally {
        inFlightRef.current = false;
        prefetchedRef.current.delete(toSegIdx);
      }
    }

    async function executeSegue(toSegIdx: number) {
      if (playMode === 'scratch') {
        executeSegueQuiet(toSegIdx);
        return;
      }
      if (inFlightRef.current) return;
      if (triggeredRef.current.has(toSegIdx)) return;
      inFlightRef.current = true;
      triggeredRef.current.add(toSegIdx);

      const fromSeg = segments[toSegIdx - 1];
      const toSeg = segments[toSegIdx];
      const lastTrackIdx = (segmentBoundaries[toSegIdx] ?? 0) - 1;
      const firstTrackIdx = segmentBoundaries[toSegIdx] ?? 0;
      const lastTrack = mainQueue[lastTrackIdx];
      const firstTrack = mainQueue[firstTrackIdx];

      const SHORT_DUCK_MS = 200;
      const BGM_VOL = 0.25;
      const BGM_FADE_MS = 400;
      const SETTLE_MS = 150;

      try {
        const alreadyOpened = !!toSeg?.opened;
        let sayPromise: Promise<SlotOpenResponse> | undefined;
        if (!alreadyOpened && firstTrack) {
          sayPromise = prefetchedRef.current.get(toSegIdx);
          if (!sayPromise) {
            sayPromise = postSlotOpen({
              segment: {
                time: toSeg?.time,
                slot: toSeg?.slot,
                title: toSeg?.title,
                mood: toSeg?.mood,
                vibe: toSeg?.vibe,
              },
              firstTrack: {
                id: Number(firstTrack.id),
                name: firstTrack.name,
                artist: firstTrack.artist,
              },
              isOpening: false,
              prevSegment: fromSeg
                ? {
                    time: fromSeg.time,
                    title: fromSeg.title,
                    mood: fromSeg.mood,
                    vibe: fromSeg.vibe,
                  }
                : undefined,
              prevTrack: lastTrack
                ? { name: lastTrack.name, artist: lastTrack.artist }
                : undefined,
            }).catch(
              (): SlotOpenResponse => ({
                ok: true,
                say: `${toSeg?.time || ''} ${toSeg?.title || '下一段'}，换个气氛听几首。`,
                fallback: true,
              }),
            );
          }
        }

        player.duckTo(0, SHORT_DUCK_MS);
        await new Promise((r) => setTimeout(r, SHORT_DUCK_MS));

        jumpToSegment(toSegIdx);

        await new Promise((r) => setTimeout(r, SETTLE_MS));
        const audioMid = player.audio;
        if (audioMid) audioMid.volume = 0;

        if (alreadyOpened) {
          if (audioMid) audioMid.volume = 1;
          setDjState('live');
          return;
        }

        player.duckTo(BGM_VOL, BGM_FADE_MS);

        const slotResult = sayPromise
          ? (await sayPromise)
          : { ok: true as const, say: '', alreadyOpened: false, fallback: false };
        const { say, alreadyOpened: serverAlreadyOpened, fallback: slotFallback } = slotResult;

        if (!say?.trim() || serverAlreadyOpened) {
          if (player.audio) player.audio.volume = 1;
          useStore.getState().markSegmentOpened(toSegIdx);
          setDjState('live');
          return;
        }

        pushChat({
          id: nextChatId(),
          role: 'dj',
          text: say,
          timestamp: Date.now(),
        });

        const currState = useStore.getState();
        if (currState.speechCurrent || currState.speechQueue.length > 0) {
          const speechJob: SpeechJob = {
            type: 'slot-open',
            say,
            timestamp: Date.now(),
            chatPushed: true,
          };
          enqueueSpeech(speechJob);
        } else {
          cancelTts();
          setDjState('speaking');
          await speak(say, { rate: 1.0 });
        }

        if (!slotFallback) {
          useStore.getState().markSegmentOpened(toSegIdx);
        }

        const afterState = useStore.getState();
        if (afterState.speechQueue.length === 0 && !afterState.speechCurrent) {
          await new Promise((r) => setTimeout(r, 200));
          player.duckTo(1, 600);
          setDjState('live');
        }
      } catch (err) {
        console.warn('[segue] failed', err);
        jumpToSegment(toSegIdx);
        if (player.audio) player.audio.volume = 1;
        setDjState('live');
      } finally {
        inFlightRef.current = false;
        prefetchedRef.current.delete(toSegIdx);
      }
    }
  }, [
    segments,
    segmentBoundaries,
    mainQueue,
    mainCursor,
    playMode,
    djState,
    player,
    setDjState,
    jumpToSegment,
    silentJumpToSegment,
    pushChat,
  ]);
}

function addSecondsToHHMM(now: Date, seconds: number): string {
  const t = new Date(now.getTime() + seconds * 1000);
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}
