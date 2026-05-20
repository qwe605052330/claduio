import { useEffect, useRef, useState } from 'react';
import { getActiveAudio } from '../lib/tts';

/**
 * 连接豆包 TTS <audio> → Web Audio API AnalyserNode，
 * 暴露实时音量 / 语速 / 频谱数据。
 *
 * - volume / cadence / isActive 通过 state 暴露（供 VoiceAura / ChatBubble）
 * - bassEnergy / midEnergy / trebleEnergy / smoothData 通过 ref 暴露（供 Three.js rAF 循环）
 *
 * 降级兼容：浏览器 SpeechSynthesis 无法接入 Web Audio API，
 * 此时输出基于时间的模拟信号。
 */
export interface TtsAnalyserData {
  isActive: boolean;
  volume: number;
  cadence: number;
}

const FFT = 1024;
const BINS = FFT / 2; // 512
const BIN_SMOOTHING = 0.10;
const ENERGY_SMOOTHING = 0.06;
const FALLBACK_CONNECT_ATTEMPTS = 15;
const FALLBACK_CONNECT_INTERVAL = 50;

const BASS_END = Math.floor(BINS * 0.10);
const MID_END = Math.floor(BINS * 0.40);

export interface TtsFreqData {
  smoothData: Float32Array;
  bassEnergy: number;
  midEnergy: number;
  trebleEnergy: number;
}

export function useTtsAnalyser(active: boolean) {
  const [data, setData] = useState<TtsAnalyserData>(() => emptyData());
  const freqRef = useRef<TtsFreqData>({
    smoothData: new Float32Array(BINS),
    bassEnergy: 0,
    midEnergy: 0,
    trebleEnergy: 0,
  });
  const ctxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const rafRef = useRef(0);
  const prevVolRef = useRef(0);
  const cadenceRef = useRef(0);

  useEffect(() => {
    if (!active) {
      cancelAnimationFrame(rafRef.current);
      disconnect();
      setData(emptyData());
      prevVolRef.current = 0;
      cadenceRef.current = 0;
      return;
    }

    let attempts = 0;
    let fallbackMode = false;
    let cancelled = false;

    const tryConnect = () => {
      if (cancelled || fallbackMode) return;
      const audio = getActiveAudio();
      if (audio && audio.readyState >= 1) {
        connect(audio);
        return;
      }
      if (++attempts >= FALLBACK_CONNECT_ATTEMPTS) {
        fallbackMode = true;
        startFallbackTick();
        return;
      }
      setTimeout(tryConnect, FALLBACK_CONNECT_INTERVAL);
    };
    tryConnect();

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
      disconnect();
    };
  }, [active]);

  function connect(audio: HTMLAudioElement) {
    if (sourceRef.current) return;

    try {
      const ctx = ctxRef.current || new AudioContext();
      ctxRef.current = ctx;
      if (ctx.state === 'suspended') ctx.resume();

      const analyser = ctx.createAnalyser();
      analyser.fftSize = FFT;
      analyser.smoothingTimeConstant = 0.88;

      const source = ctx.createMediaElementSource(audio);
      source.connect(analyser);
      source.connect(ctx.destination);
      sourceRef.current = source;

      const waveArr = new Uint8Array(analyser.fftSize);
      const freqArr = new Uint8Array(analyser.frequencyBinCount);
      const fd = freqRef.current;

      const tick = () => {
        // Time domain → volume / cadence
        analyser.getByteTimeDomainData(waveArr);

        let sumSq = 0;
        for (let i = 0; i < waveArr.length; i++) {
          const v = (waveArr[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / waveArr.length);
        const vol = Math.min(1, rms * 2.5);

        const delta = Math.abs(vol - prevVolRef.current);
        cadenceRef.current = cadenceRef.current * 0.82 + delta * 0.18;
        prevVolRef.current = vol;

        setData({
          isActive: true,
          volume: vol,
          cadence: Math.min(1, cadenceRef.current * 8),
        });

        // Frequency domain → bass / mid / treble + smooth spectrum
        analyser.getByteFrequencyData(freqArr);
        const sd = fd.smoothData;
        for (let i = 0; i < BINS; i++) {
          sd[i] += (freqArr[i] - sd[i]) * BIN_SMOOTHING;
        }

        let bassSum = 0, midSum = 0, trebleSum = 0;
        for (let i = 0; i < BASS_END; i++) bassSum += sd[i];
        for (let i = BASS_END; i < MID_END; i++) midSum += sd[i];
        for (let i = MID_END; i < BINS; i++) trebleSum += sd[i];

        fd.bassEnergy += (bassSum / BASS_END / 255 - fd.bassEnergy) * ENERGY_SMOOTHING;
        fd.midEnergy += (midSum / (MID_END - BASS_END) / 255 - fd.midEnergy) * ENERGY_SMOOTHING;
        fd.trebleEnergy += (trebleSum / (BINS - MID_END) / 255 - fd.trebleEnergy) * ENERGY_SMOOTHING;

        rafRef.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      startFallbackTick();
    }
  }

  function startFallbackTick() {
    const start = performance.now();
    let prevSim = 0;

    const tick = (now: number) => {
      const elapsed = (now - start) * 0.001;

      const base = 0.35 + 0.30 * Math.sin(elapsed * 3.2);
      const breath = 0.12 * Math.sin(elapsed * 7.1);
      const jitter = 0.08 * (Math.random() - 0.5);
      const sim = Math.max(0, Math.min(1, base + breath + jitter));

      const delta = Math.abs(sim - prevSim);
      cadenceRef.current = cadenceRef.current * 0.82 + delta * 2.0;
      prevSim = sim;

      setData({
        isActive: true,
        volume: sim,
        cadence: Math.min(1, cadenceRef.current * 8),
      });

      // Fallback freq: simulate with the volume
      const fd = freqRef.current;
      const v = sim;
      fd.bassEnergy += (v * 0.3 - fd.bassEnergy) * ENERGY_SMOOTHING;
      fd.midEnergy += (v * 0.8 - fd.midEnergy) * ENERGY_SMOOTHING;
      fd.trebleEnergy += (v * 0.5 - fd.trebleEnergy) * ENERGY_SMOOTHING;
      for (let i = 0; i < BINS; i++) {
        const bandFreq = (i / BINS);
        const bandVal = v * (0.3 + 0.7 * Math.sin(bandFreq * Math.PI * 3 + elapsed * 2.0) * 0.5 + 0.5);
        fd.smoothData[i] += (bandVal * 255 - fd.smoothData[i]) * BIN_SMOOTHING;
      }

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  function disconnect() {
    try { sourceRef.current?.disconnect(); } catch { /* noop */ }
    sourceRef.current = null;
  }

  return { ...data, freqRef };
}

function emptyData(): TtsAnalyserData {
  return { isActive: false, volume: 0, cadence: 0 };
}
