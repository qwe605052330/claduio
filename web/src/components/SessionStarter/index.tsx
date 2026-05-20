import { useStore, nextChatId } from '../../store';
import {
  postChat,
  postSlotOpen,
  getScheduleToday,
  getScheduleProgress,
  getChatTranscript,
} from '../../lib/api';
import {
  flattenScheduleTracks,
  hydrateChatMessagesFromApi,
  type ScheduleSegment,
} from '../../lib/types';
import { todayCN } from '../../lib/dateCN';
import { warmup, speak, cancel as cancelTts } from '../../lib/tts';
import { usePlayerCtx } from '../../hooks/PlayerContext';
import { PixelText } from '../PixelText';
import { MeteorDotField } from '../MeteorDotField';
import styles from './styles.module.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import terrainVertRaw from '../BackgroundScene/terrain.vert.glsl?raw';
import noiseRaw from '../BackgroundScene/noise.glsl?raw';
import starterAuroraFragRaw from './starter-aurora.frag.glsl?raw';

const terrainVertSrc = noiseRaw + '\n' + terrainVertRaw;
const COLOR1 = new THREE.Color('#0d4a3e');
const COLOR2 = new THREE.Color('#54d6c0');

function sessionStartedStorageKey(): string {
  return `claudio-session-started-${todayCN()}`;
}

/**
 * 全屏遮罩，等待首次用户激活。
 *
 * 这一步的关键是：在用户点击的*同步阶段*，必须做完
 *   1. audio.play() 解锁 autoplay
 *   2. speechSynthesis.speak(warmup) 占住 user activation
 * 否则后面 await fetch 之后再调 TTS 会被静默吞掉（v0 复盘）。
 */

export function SessionStarter() {
  const unlocked = useStore((s) => s.unlocked);
  const unlock = useStore((s) => s.unlock);
  const setDjState = useStore((s) => s.setDjState);
  const setThinking = useStore((s) => s.setThinking);
  const pushChat = useStore((s) => s.pushChat);
  const patchChat = useStore((s) => s.patchChat);
  const hydrateChat = useStore((s) => s.hydrateChat);
  const setMainQueue = useStore((s) => s.setMainQueue);
  const setMainCursor = useStore((s) => s.setMainCursor);
  const player = usePlayerCtx();
  const videoRef = useRef<HTMLVideoElement>(null);
  const auroraRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const [exiting, setExiting] = useState(false);

  const handleCardMouseEnter = useCallback((e: React.MouseEvent) => {
    if (!glowRef.current) return;
    glowRef.current.style.setProperty('--glow-x', `${e.clientX}px`);
    glowRef.current.style.setProperty('--glow-y', `${e.clientY}px`);
    requestAnimationFrame(() => {
      if (glowRef.current) glowRef.current.style.opacity = '1';
    });
  }, []);
  const handleCardMouseMove = useCallback((e: React.MouseEvent) => {
    if (!glowRef.current) return;
    glowRef.current.style.setProperty('--glow-x', `${e.clientX}px`);
    glowRef.current.style.setProperty('--glow-y', `${e.clientY}px`);
  }, []);
  const handleCardMouseLeave = useCallback(() => {
    if (glowRef.current) glowRef.current.style.opacity = '0';
  }, []);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
    });
  }, []);

  useEffect(() => {
    const mount = auroraRef.current;
    if (!mount) return;

    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.className = styles.auroraCanvas;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;

    const freqTexData = new Uint8Array(512);
    const freqTex = new THREE.DataTexture(
      freqTexData, 512, 1,
      THREE.RedFormat, THREE.UnsignedByteType,
    );
    freqTex.needsUpdate = true;

    const terrainUniforms = {
      uTime: { value: 0 },
      uBassEnergy: { value: 0.9 },
      uMidEnergy: { value: 0.8 },
      uTrebleEnergy: { value: 0.7 },
      uFreqTexture: { value: freqTex },
      uColor1: { value: COLOR1 },
      uColor2: { value: COLOR2 },
    };

    const terrainMat = new THREE.ShaderMaterial({
      vertexShader: terrainVertSrc,
      fragmentShader: starterAuroraFragRaw,
      uniforms: terrainUniforms,
      glslVersion: THREE.GLSL1,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const terrainGeo = new THREE.PlaneGeometry(2, 2.0, 80, 80);
    const terrainPlane = new THREE.Mesh(terrainGeo, terrainMat);
    terrainPlane.position.y = 0.0;
    terrainPlane.position.z = -0.45;
    scene.add(terrainPlane);

    function resize() {
      const w = window.innerWidth;
      const h = window.innerHeight;
      renderer.setSize(w, h, false);
    }
    resize();
    window.addEventListener('resize', resize);

    renderer.setAnimationLoop((ms: number) => {
      terrainUniforms.uTime.value = ms * 0.003;
      renderer.render(scene, camera);
    });

    return () => {
      window.removeEventListener('resize', resize);
      renderer.setAnimationLoop(null);
      renderer.dispose();
      terrainGeo.dispose();
      terrainMat.dispose();
      if (mount.contains(renderer.domElement)) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, []);

  if (unlocked) return null;

  function handleClick() {
    // ----- 同步阶段必须做完的事 -----
    // 1. 解锁 audio（静音播一下再 pause，唤醒 autoplay 权限）
    if (player.audio) {
      player.audio.muted = true;
      player.audio.play().catch(() => undefined);
      player.audio.pause();
      player.audio.muted = false;
    }
    // 2. 占住 TTS user activation
    warmup('Claudio 正在为你挑这一段，稍等几秒。');

    setExiting(true);
    setTimeout(unlock, 350);
    setDjState('thinking');
    setThinking(true);
    setTimeout(() => useStore.setState({ queueCollapsed: false }), 1000);

    // ----- 异步阶段：拉 transcript + schedule + 进度；再决定是否生成开场 -----
    (async () => {
      let openingMsgId: string | null = null;
      try {
        const [sched, progress, transcriptRes] = await Promise.all([
          getScheduleToday().catch((e) => {
            console.warn('[session-start] schedule 拉取失败，先开个空 main 队列：', e);
            return { schedule: [] };
          }),
          getScheduleProgress().catch(() => ({ ok: true, empty: true } as Awaited<
            ReturnType<typeof getScheduleProgress>
          >)),
          getChatTranscript().catch(() => ({
            ok: false,
            day: '',
            messages: [],
          })),
        ]);

        const transcriptMsgs =
          transcriptRes.ok && Array.isArray(transcriptRes.messages)
            ? hydrateChatMessagesFromApi(transcriptRes.messages)
            : [];
        hydrateChat(transcriptMsgs);

        const storageKey = sessionStartedStorageKey();
        const skipOpening =
          typeof localStorage !== 'undefined' &&
          (localStorage.getItem(storageKey) === '1' || transcriptMsgs.length > 0);
        if (transcriptMsgs.length > 0 && typeof localStorage !== 'undefined') {
          localStorage.setItem(storageKey, '1');
        }

        // 1. 灌主队列并按 R 启发式定位 mainCursor
        let firstSeg: ScheduleSegment | null = null;
        let firstTrack: { id: number; name: string; artist: string } | null = null;
        try {
          const segs = sched.schedule || [];
          const { tracks: mainTracks, boundaries } = flattenScheduleTracks(segs);
          if (mainTracks.length > 0) {
            const segMeta = segs.map((s) => ({
              time: s.time,
              slot: s.slot,
              title: s.title,
              mood: s.mood,
              vibe: s.vibe,
              opened: s.opened,
            }));
            setMainQueue(mainTracks, segMeta, boundaries);
            // 从 chat transcript 中恢复已报幕的 track（刷新后不重复报幕）
            useStore.getState().recoverAnnounced();
            // 从 chat transcript 中恢复已做过开场播报的段（刷新后不重复播报）
            useStore.getState().recoverSegmentOpened();

            const startIdx = computeStartIdx(segs, boundaries, progress);
            setMainCursor(startIdx);

            // 顺手把 cursor 所在段 + 第一首歌备好，给 slot-open 用
            const curSegIdx = findSegIdxByCursor(boundaries, startIdx);
            if (curSegIdx >= 0) {
              firstSeg = segs[curSegIdx] ?? null;
              const t = mainTracks[startIdx];
              if (t) {
                firstTrack = {
                  id: Number(t.id),
                  name: t.name,
                  artist: t.artist,
                };
              }
            }
          }
        } catch (e) {
          console.warn('[session-start] schedule 灌队列异常：', e);
        }

        if (skipOpening) {
          // 当前段未做过开场播报 → 仍需补 slot-open
          const s = useStore.getState();
          const curSegIdx = s.segments.length > 0
            ? s.segmentBoundaries.reduce((acc, b, i) => (s.mainCursor >= b ? i : acc), -1)
            : -1;
          const curSegMeta = curSegIdx >= 0 ? s.segments[curSegIdx] : undefined;
          if (curSegMeta && !curSegMeta.opened && firstSeg && firstTrack) {
            let say = '';
            try {
              const out = await postSlotOpen({
                segment: {
                  time: firstSeg.time,
                  slot: firstSeg.slot,
                  title: firstSeg.title,
                  mood: firstSeg.mood,
                  vibe: firstSeg.vibe,
                },
                firstTrack,
                isOpening: true,
              });
              say = out.say || '';
              if (say && !out.fallback) {
                useStore.getState().markSegmentOpened(curSegIdx);
              }
            } catch (e) {
              console.warn('[session-start] 补 slot-open 失败:', e);
            }
            if (say?.trim()) {
              cancelTts();
              setDjState('speaking');
              player.duckTo(0.25, 600);
              pushChat({
                id: nextChatId(),
                role: 'dj',
                text: say,
                timestamp: Date.now(),
              });
              await speak(say, {
                rate: 1.0,
                onEnd: () => player.duckTo(1.0, 600),
              });
            }
          }
          setDjState('live');
          return;
        }

        openingMsgId = nextChatId();
        pushChat({
          id: openingMsgId,
          role: 'dj',
          text: '',
          timestamp: Date.now(),
          pending: true,
        });

        // 2. 拿开台词
        //    优先走 slot-open（独立轻量 ARK 调用，不污染对话链）——
        //    给的 say 是「时间 + 段意图 + 推第一首歌」格式的长稿，最贴电台开场体感。
        //    slot-open 失败或者节目单未就绪 → 退回 brain 的 session-start chat 兜底。
        let say = '';
        if (firstSeg && firstTrack) {
          try {
            const out = await postSlotOpen({
              segment: {
                time: firstSeg.time,
                slot: firstSeg.slot,
                title: firstSeg.title,
                mood: firstSeg.mood,
                vibe: firstSeg.vibe,
              },
              firstTrack,
              isOpening: true,
            });
            say = out.say || '';
          } catch (e) {
            console.warn('[session-start] slot-open 失败，回退到 brain chat:', e);
          }
        }
        if (!say) {
          const data = await postChat({ trigger: 'session-start' });
          say = data.say || '电台开张了，今天放点什么？';
        }
        if (openingMsgId) {
          patchChat(openingMsgId, { text: say, pending: false });
        }

        cancelTts();
        setDjState('speaking');
        player.duckTo(0.25, 600);
        await speak(say, {
          rate: 1.0,
          onEnd: () => player.duckTo(1.0, 600),
        });
        setDjState('live');
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(sessionStartedStorageKey(), '1');
        }
      } catch (e) {
        console.error('[session-start] failed', e);
        if (openingMsgId) {
          patchChat(openingMsgId, {
            text: '开台失败了，过会儿再点开始或者直接跟我说话。',
            pending: false,
          });
        }
        setDjState('error');
      } finally {
        setThinking(false);
      }
    })();
  }

  return (
    <div className={`${styles.overlay} ${exiting ? styles.overlayClosing : ''}`}>
      {/* <video
        ref={videoRef}
        className={styles.bgVideo}
        src="/start-bg.mp4"
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
      /> */}
      <div ref={auroraRef} className={styles.auroraMount} />
      <div className={styles.meteorBg}>
        <MeteorDotField density={2} />
      </div>
      <div className={styles.bgVeil} />
      <div ref={glowRef} className={styles.glowFollow} />
      <div
        className={styles.card}
        onMouseEnter={handleCardMouseEnter}
        onMouseMove={handleCardMouseMove}
        onMouseLeave={handleCardMouseLeave}
      >
        <div className={styles.cardContent}>
          <PixelText text="CLAUDIO" size="name" letterSpacingPx={3} glow stagger={250} />
          <div className={styles.tip}>点一下，电台开台。</div>
          <button className={styles.startBtn} onClick={handleClick} type="button"
            onAnimationEnd={(e) => {
              const el = e.currentTarget;
              el.style.animation = 'none';
              el.style.opacity = '1';
              el.style.transform = 'scale(1)';
            }}
          >
            <PixelText text="START" size="micro" letterSpacingPx={2} />
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * P4 · R 启发式：根据当前 wall-clock + 当前段 + 已播 ids 算开播下标
 *
 * 1. 找当前段下标 curSeg（满足 time <= now 的最后一段）
 * 2. 算"进入当前段的时间占比" = (now - curSeg.time) / (nextSeg.time - curSeg.time)
 *    - 没有 nextSeg（最后段）按 1 小时算
 * 3. 占比 >= 50% → mainCursor = boundaries[curSeg]（当前段重头）
 *    占比 <  50% → 跳过 curSeg 中已 playedIds 包含的歌，从第一首未播开始
 *                  （但不超过段尾；都播过的话按重头处理）
 * 4. 没有 progress / 没播过任何歌 → mainCursor = boundaries[curSeg]
 */
function timeToMin(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

/** 给定 cursor，找到所在段下标（最大的 i 满足 boundaries[i] <= cursor） */
function findSegIdxByCursor(boundaries: number[], cursor: number): number {
  for (let i = boundaries.length - 1; i >= 0; i--) {
    if (cursor >= boundaries[i]) return i;
  }
  return -1;
}

function computeStartIdx(
  segs: { time: string; tracks?: { id: number }[] }[],
  boundaries: number[],
  progress: { empty?: boolean; playedIds?: number[] } | undefined,
): number {
  if (segs.length === 0) return 0;
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();

  let curSeg = -1;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (timeToMin(segs[i].time) <= curMin) {
      curSeg = i;
      break;
    }
  }
  if (curSeg < 0) return 0;
  const segStart = boundaries[curSeg] ?? 0;
  const segEnd = boundaries[curSeg + 1] ?? boundaries[curSeg] + (segs[curSeg].tracks?.length || 0);

  const segStartMin = timeToMin(segs[curSeg].time);
  const segEndMin =
    curSeg + 1 < segs.length ? timeToMin(segs[curSeg + 1].time) : segStartMin + 60;
  const dur = Math.max(1, segEndMin - segStartMin);
  const ratio = (curMin - segStartMin) / dur;

  // 没有 progress 或全空 → 从段头开始
  if (!progress || progress.empty || !progress.playedIds?.length) {
    return segStart;
  }

  // ≥ 50% → 当前段重头，浪费一两首换连贯
  if (ratio >= 0.5) {
    return segStart;
  }

  // < 50% → 段内跳过已播
  const played = new Set(progress.playedIds);
  for (let i = segStart; i < segEnd; i++) {
    const trackId = Number(segs[curSeg].tracks?.[i - segStart]?.id);
    if (!Number.isFinite(trackId)) continue;
    if (!played.has(trackId)) return i;
  }
  // 段内全播过了 → 段头重头（不要直接跳下段，免得错过段切报幕）
  return segStart;
}
