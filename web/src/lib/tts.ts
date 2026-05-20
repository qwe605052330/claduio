/**
 * 语音合成 —— 豆包 TTS 优先 + 浏览器 SpeechSynthesis 容错。
 *
 * 策略：
 *   1. 优先调用服务端 POST /api/tts（豆包大模型语音合成），拿到 mp3 后
 *      通过隐藏 <audio> 元素播放。音质好、声线固定、超自然。
 *   2. 豆包 TTS 失败（未配置 / 服务端报错 / 超时）→ 自动降级到浏览器
 *      原生 SpeechSynthesis（原有方案的完整保留）。
 *
 * 智能缓存：
 *   - 首次成功 → 标记可用，后续直接走豆包
 *   - 连续失败 3 次 → 标记不可用，30s 冷却后重试
 *   - 未配置（服务端秒回）→ 几乎零延迟降级
 *
 * 对外 API 不变：warmup / speak / cancel / ttsAvailable。
 * 调用方（ChatRoom / ChatBubble / SessionStarter / useSegueWatcher）无需任何改动。
 */

let activeWatchdog: number | null = null;
let activeAudio: HTMLAudioElement | null = null;

let doubaoState: 'unknown' | 'available' | 'cooldown' = 'unknown';
let doubaoFailCount = 0;
let doubaoCooldownTimer: number | null = null;

const DOUBAO_MAX_FAILS = 3;
const DOUBAO_COOLDOWN_MS = 30_000;

// ---------------------------------------------------------------------------
// 浏览器 SpeechSynthesis 容错（原方案完整保留）
// ---------------------------------------------------------------------------

function browserTtsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

function pickVoice(): SpeechSynthesisVoice | null {
  if (!browserTtsAvailable()) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const cn =
    voices.find((v) => /zh-CN/i.test(v.lang) && /female|xiao|yun|wenwen|tingting/i.test(v.name)) ||
    voices.find((v) => /zh-CN/i.test(v.lang)) ||
    voices.find((v) => /zh/i.test(v.lang));
  return cn || voices[0] || null;
}

function browserSpeak(text: string, opts: SpeakOptions = {}): Promise<void> {
  return new Promise((resolve) => {
    if (!browserTtsAvailable() || !text) {
      opts.onEnd?.();
      resolve();
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.rate = opts.rate ?? 1.0;
    u.pitch = opts.pitch ?? 1;
    u.volume = opts.volume ?? 1;
    const v = pickVoice();
    if (v) u.voice = v;

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (activeWatchdog != null) {
        window.clearTimeout(activeWatchdog);
        activeWatchdog = null;
      }
      opts.onEnd?.();
      resolve();
    };

    u.onstart = () => opts.onStart?.();
    u.onend = finish;
    u.onerror = finish;

    const estimate = Math.max(2000, (text.length / 5) * 1000 + 4000);
    activeWatchdog = window.setTimeout(finish, estimate);

    window.speechSynthesis.speak(u);
  });
}

function browserCancel(): void {
  if (!browserTtsAvailable()) return;
  window.speechSynthesis.cancel();
}

// ---------------------------------------------------------------------------
// 豆包 TTS（服务端合成 → mp3 → <audio> 播放）
// ---------------------------------------------------------------------------

async function doubaoSpeak(text: string, opts: SpeakOptions = {}): Promise<void> {
  if (!text) {
    opts.onEnd?.();
    return;
  }

  const speedRatio = opts.rate ?? 1.0;
  const emotion = opts.emotion || '';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const r = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, speedRatio, emotion }),
      signal: controller.signal,
    });

    if (!r.ok) {
      const errBody = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      throw new Error(errBody.error || `HTTP ${r.status}`);
    }

    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('audio')) {
      const errBody = await r.json().catch(() => ({ error: 'non-audio response' }));
      throw new Error(errBody.error || 'non-audio response');
    }

    const blob = await r.blob();
    const url = URL.createObjectURL(blob);

    const audio = new Audio();
    activeAudio = audio;

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (activeWatchdog != null) {
          window.clearTimeout(activeWatchdog);
          activeWatchdog = null;
        }
        URL.revokeObjectURL(url);
        if (activeAudio === audio) activeAudio = null;
        opts.onEnd?.();
        resolve();
      };

      audio.oncanplaythrough = () => {
        opts.onStart?.();
        audio.play().catch(() => finish());
      };
      audio.onended = finish;
      audio.onerror = () => finish();

      const estimate = Math.max(3000, (text.length / 4) * 1000 + 6000);
      activeWatchdog = window.setTimeout(finish, estimate);

      audio.src = url;
      audio.load();
    });
  } finally {
    clearTimeout(timeout);
  }
}

function doubaoCancel(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.removeAttribute('src');
    activeAudio.load();
    activeAudio = null;
  }
}

/** 供 useTtsAnalyser 获取当前播放的 TTS <audio>，接 Web Audio API */
export function getActiveAudio(): HTMLAudioElement | null {
  return activeAudio;
}

function markDoubaoSuccess(): void {
  doubaoFailCount = 0;
  doubaoState = 'available';
}

function markDoubaoFail(): void {
  doubaoFailCount++;
  if (doubaoFailCount >= DOUBAO_MAX_FAILS) {
    doubaoState = 'cooldown';
    if (doubaoCooldownTimer != null) window.clearTimeout(doubaoCooldownTimer);
    doubaoCooldownTimer = window.setTimeout(() => {
      doubaoState = 'unknown';
      doubaoFailCount = 0;
      doubaoCooldownTimer = null;
    }, DOUBAO_COOLDOWN_MS);
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

export function ttsAvailable(): boolean {
  return browserTtsAvailable();
}

/** 同步阶段调用，占住 user activation（浏览器 SpeechSynthesis 容错仍需要）。 */
export function warmup(text = ' '): void {
  if (!browserTtsAvailable()) return;
  const u = new SpeechSynthesisUtterance(text);
  u.volume = 0.0001;
  u.rate = 1.4;
  const v = pickVoice();
  if (v) u.voice = v;
  window.speechSynthesis.speak(u);
}

export function cancel(): void {
  if (activeWatchdog != null) {
    window.clearTimeout(activeWatchdog);
    activeWatchdog = null;
  }
  doubaoCancel();
  browserCancel();
}

interface SpeakOptions {
  rate?: number;
  pitch?: number;
  volume?: number;
  emotion?: string;
  onStart?: () => void;
  onEnd?: () => void;
}

/**
 * 念稿。策略：
 *   1. 尝试豆包 TTS（服务端合成 mp3）
 *   2. 失败则降级到浏览器 SpeechSynthesis
 * Promise 在念完或 watchdog 触发时 resolve，不 reject。
 */
export function speak(text: string, opts: SpeakOptions = {}): Promise<void> {
  if (!text) {
    opts.onEnd?.();
    return Promise.resolve();
  }

  if (doubaoState === 'cooldown') {
    return browserSpeak(text, opts);
  }

  return (async () => {
    try {
      await doubaoSpeak(text, opts);
      markDoubaoSuccess();
      return;
    } catch (err) {
      markDoubaoFail();
      console.warn('[tts] doubao failed, fallback to browser:', err);
    }
    await browserSpeak(text, opts);
  })();
}
