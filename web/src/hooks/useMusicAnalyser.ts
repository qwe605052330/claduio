import { useEffect, useRef } from 'react';
import { usePlayerCtx } from './PlayerContext';

const FFT = 1024;
const BINS = FFT / 2;
const BIN_SMOOTHING = 0.10;
const ENERGY_SMOOTHING = 0.06;
const CONNECT_RETRY_MS = 200;
const MAX_RETRIES = 30;

const BASS_END = Math.floor(BINS * 0.10);
const MID_END = Math.floor(BINS * 0.40);

export interface MusicAnalyserData {
  frequencyData: Uint8Array;
  smoothData: Float32Array;
  bassEnergy: number;
  midEnergy: number;
  trebleEnergy: number;
  isPlaying: boolean;
}

export function useMusicAnalyser() {
  const { audio } = usePlayerCtx();

  const dataRef = useRef<MusicAnalyserData>({
    frequencyData: new Uint8Array(BINS),
    smoothData: new Float32Array(BINS),
    bassEnergy: 0,
    midEnergy: 0,
    trebleEnergy: 0,
    isPlaying: false,
  });

  const ctxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;

    const doConnect = (el: HTMLAudioElement) => {
      if (cancelled) return;

      try {
        let ctx = ctxRef.current;
        if (!ctx || ctx.state === 'closed') {
          ctx = new AudioContext();
          ctxRef.current = ctx;
        }
        if (ctx.state === 'suspended') ctx.resume();

        const analyser = ctx.createAnalyser();
        analyser.fftSize = FFT;
        analyser.smoothingTimeConstant = 0.92;
        analyserRef.current = analyser;

        if (!sourceRef.current) {
          sourceRef.current = ctx.createMediaElementSource(el);
        }
        sourceRef.current.connect(analyser);
        sourceRef.current.connect(ctx.destination);

        startLoop();
      } catch (err) {
        console.warn('[useMusicAnalyser] connect failed:', err);
        if (++retries < MAX_RETRIES) {
          retryTimer = setTimeout(() => tryConnect(), CONNECT_RETRY_MS);
        }
      }
    };

    const tryConnect = () => {
      if (cancelled) return;

      const el = audio;
      if (!el || el.readyState < 1) {
        if (++retries < MAX_RETRIES) {
          retryTimer = setTimeout(tryConnect, CONNECT_RETRY_MS);
        }
        return;
      }

      doConnect(el);
    };

    tryConnect();

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      cancelAnimationFrame(rafRef.current);
      if (sourceRef.current && analyserRef.current) {
        try { sourceRef.current.disconnect(analyserRef.current); } catch { /* noop */ }
      }
      if (analyserRef.current) {
        try { analyserRef.current.disconnect(); } catch { /* noop */ }
        analyserRef.current = null;
      }
    };
  }, [audio]);

  function startLoop() {
    const analyser = analyserRef.current;
    if (!analyser) return;

    const rawArr = new Uint8Array(analyser.frequencyBinCount);
    const d = dataRef.current;

    const tick = () => {
      analyser.getByteFrequencyData(rawArr);

      const sd = d.smoothData;
      for (let i = 0; i < BINS; i++) {
        sd[i] += (rawArr[i] - sd[i]) * BIN_SMOOTHING;
        d.frequencyData[i] = rawArr[i];
      }

      let bassSum = 0;
      let midSum = 0;
      let trebleSum = 0;
      for (let i = 0; i < BASS_END; i++) bassSum += sd[i];
      for (let i = BASS_END; i < MID_END; i++) midSum += sd[i];
      for (let i = MID_END; i < BINS; i++) trebleSum += sd[i];

      const bassNorm = bassSum / BASS_END / 255;
      const midNorm = midSum / (MID_END - BASS_END) / 255;
      const trebleNorm = trebleSum / (BINS - MID_END) / 255;

      d.bassEnergy += (bassNorm - d.bassEnergy) * ENERGY_SMOOTHING;
      d.midEnergy += (midNorm - d.midEnergy) * ENERGY_SMOOTHING;
      d.trebleEnergy += (trebleNorm - d.trebleEnergy) * ENERGY_SMOOTHING;

      d.isPlaying = !!(audio && !audio.paused);

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  return { analyserRef: dataRef };
}
