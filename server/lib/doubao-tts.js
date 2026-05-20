import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const MAX_CONCURRENCY = 2;
let _running = 0;
const _queue = [];

function _acquire() {
  return new Promise((resolve) => {
    if (_running < MAX_CONCURRENCY) { _running++; resolve(); return; }
    _queue.push(resolve);
  });
}

function _release() {
  if (_queue.length > 0) { _queue.shift()(); return; }
  _running--;
}

const WS_URL = 'wss://openspeech.bytedance.com/api/v1/tts/ws_binary';
const HTTP_URL = 'https://openspeech.bytedance.com/api/v1/tts';

const PROTOCOL_VERSION = 0b0001;
const HEADER_SIZE = 0b0001;
const MESSAGE_TYPE_FULL_CLIENT = 0b0001;
const MESSAGE_TYPE_SPECIFIC_FLAGS = 0b0000;
const MESSAGE_SERIALIZATION_JSON = 0b0001;
const MESSAGE_COMPRESSION_GZIP = 0b0001;
const RESERVED = 0b0000;

const MESSAGE_TYPE_AUDIO_ONLY = 0b1011;
const MESSAGE_TYPE_ERROR = 0b1111;

function buildHeader(messageType, specificFlags, serialization, compression) {
  const byte0 = (PROTOCOL_VERSION << 4) | HEADER_SIZE;
  const byte1 = (messageType << 4) | specificFlags;
  const byte2 = (serialization << 4) | compression;
  const byte3 = (RESERVED << 4) | RESERVED;
  return Buffer.from([byte0, byte1, byte2, byte3]);
}

function buildRequest(payload, useGzip = false) {
  let payloadBuf = Buffer.from(JSON.stringify(payload));
  let compression = 0b0000;
  if (useGzip) {
    payloadBuf = gzipSync(payloadBuf);
    compression = MESSAGE_COMPRESSION_GZIP;
  }
  const header = buildHeader(
    MESSAGE_TYPE_FULL_CLIENT,
    MESSAGE_TYPE_SPECIFIC_FLAGS,
    MESSAGE_SERIALIZATION_JSON,
    compression,
  );
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32BE(payloadBuf.length, 0);
  return Buffer.concat([header, sizeBuf, payloadBuf]);
}

function parseResponse(buffer) {
  if (buffer.length < 4) return null;
  const byte1 = buffer[1];
  const messageType = (byte1 >> 4) & 0x0f;
  const specificFlags = byte1 & 0x0f;
  const headerSize = buffer[0] & 0x0f;
  const actualHeaderSize = headerSize * 4;

  if (messageType === MESSAGE_TYPE_ERROR) {
    const payloadSizeOffset = actualHeaderSize;
    if (buffer.length < payloadSizeOffset + 4) return { type: 'error', message: 'truncated error' };
    const payloadSize = buffer.readUInt32BE(payloadSizeOffset);
    const payloadOffset = payloadSizeOffset + 4;
    if (buffer.length < payloadOffset + payloadSize) return { type: 'error', message: 'truncated error payload' };
    try {
      const errorPayload = JSON.parse(buffer.slice(payloadOffset, payloadOffset + payloadSize).toString());
      return { type: 'error', message: errorPayload.message || JSON.stringify(errorPayload) };
    } catch {
      return { type: 'error', message: buffer.slice(payloadOffset, payloadOffset + payloadSize).toString() };
    }
  }

  if (messageType === MESSAGE_TYPE_AUDIO_ONLY) {
    let sequenceNumber = 0;
    let hasSequence = false;
    if (specificFlags === 0b0001 || specificFlags === 0b0010 || specificFlags === 0b0011) {
      hasSequence = true;
      sequenceNumber = buffer.readInt32BE(actualHeaderSize);
    }

    const payloadSizeOffset = actualHeaderSize + (hasSequence ? 4 : 0);
    if (buffer.length < payloadSizeOffset + 4) return null;
    const payloadSize = buffer.readUInt32BE(payloadSizeOffset);
    const payloadOffset = payloadSizeOffset + 4;
    if (buffer.length < payloadOffset + payloadSize) return null;

    const audioData = buffer.slice(payloadOffset, payloadOffset + payloadSize);
    const isLast = specificFlags === 0b0010 || specificFlags === 0b0011;

    return { type: 'audio', data: audioData, isLast, sequenceNumber };
  }

  return { type: 'unknown', messageType };
}

function cfg() {
  return {
    appid: process.env.DOUBAO_TTS_APPID || '',
    token: process.env.DOUBAO_TTS_TOKEN || '',
    cluster: process.env.DOUBAO_TTS_CLUSTER || 'volcano_tts',
    voice: process.env.DOUBAO_TTS_VOICE || 'zh_female_meilinvyou_emo_v2_mars_bigtts',
    emotion: process.env.DOUBAO_TTS_EMOTION || '',
    timeoutMs: Number(process.env.DOUBAO_TTS_TIMEOUT_MS) || 15000,
  };
}

export function isConfigured() {
  const c = cfg();
  return !!(c.appid && c.token);
}

export function status() {
  const c = cfg();
  if (!c.appid || !c.token) {
    return { ok: false, brief: '未配置', detail: '缺少 DOUBAO_TTS_APPID 或 DOUBAO_TTS_TOKEN' };
  }
  return { ok: true, brief: `${c.voice}`, emotion: c.emotion, detail: `appid=${c.appid.slice(0, 4)}***  voice=${c.voice}  emotion=${c.emotion || '(auto)'}` };
}

async function synthesizeWs(text, { voice, speedRatio = 0.8, emotion, encoding = 'mp3' } = {}) {
  const c = cfg();
  if (!c.appid || !c.token) throw new Error('doubao-tts not configured');

  const wsImpl = await getWsClass();
  if (!wsImpl) throw new Error('doubao-tts ws: no WebSocket implementation');
  const { WsClass, supportsHeaders } = wsImpl;

  const effectiveEmotion = emotion || c.emotion;
  const audio = {
    voice_type: voice || c.voice,
    encoding,
    speed_ratio: speedRatio,
    volume_ratio: 1.0,
    pitch_ratio: 1.0,
  };
  if (effectiveEmotion) {
    audio.emotion = effectiveEmotion;
  }

  const payload = {
    app: { appid: c.appid, token: c.token, cluster: c.cluster },
    user: { uid: 'claudio-dj' },
    audio,
    request: {
      reqid: randomUUID(),
      text,
      text_type: 'plain',
      operation: 'submit',
    },
  };

  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('doubao-tts ws timeout'));
    }, c.timeoutMs);

    const ws = supportsHeaders
      ? new WsClass(WS_URL, { headers: { Authorization: `Bearer; ${c.token}` } })
      : new WsClass(WS_URL);

    ws.addEventListener('open', () => {
      ws.send(buildRequest(payload, true));
    });

    ws.addEventListener('message', async (ev) => {
      let raw = ev.data;
      if (raw instanceof Blob) raw = Buffer.from(await raw.arrayBuffer());
      const buf = typeof raw === 'string'
        ? Buffer.from(raw, 'binary')
        : Buffer.from(raw);
      const frame = parseResponse(buf);
      if (!frame) return;
      if (frame.type === 'audio') {
        chunks.push(frame.data);
        if (frame.isLast) {
          clearTimeout(timer);
          if (!settled) { settled = true; resolve(Buffer.concat(chunks)); }
          try { ws.close(); } catch {}
        }
      } else if (frame.type === 'error') {
        clearTimeout(timer);
        if (!settled) { settled = true; reject(new Error(`doubao-tts ws error: ${frame.message}`)); }
        try { ws.close(); } catch {}
      }
    });

    ws.addEventListener('error', (ev) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(new Error(`doubao-tts ws: ${ev.message || 'connection error'}`)); }
    });

    ws.addEventListener('close', () => {
      clearTimeout(timer);
      if (!settled && chunks.length > 0) { settled = true; resolve(Buffer.concat(chunks)); }
    });
  });
}

async function getWsClass() {
  try {
    const { WebSocket } = await import('ws');
    return { WsClass: WebSocket, supportsHeaders: true };
  } catch {}
  try {
    if (typeof globalThis.WebSocket === 'function') {
      return { WsClass: globalThis.WebSocket, supportsHeaders: false };
    }
  } catch {}
  return null;
}

export async function synthesizeHttp(text, { voice, speedRatio = 1.0, emotion, encoding = 'mp3' } = {}) {
  const c = cfg();
  if (!c.appid || !c.token) throw new Error('doubao-tts not configured');

  const effectiveEmotion = emotion || c.emotion;
  const audio = {
    voice_type: voice || c.voice,
    encoding,
    speed_ratio: speedRatio,
    volume_ratio: 1.0,
    pitch_ratio: 1.0,
  };
  if (effectiveEmotion) {
    audio.emotion = effectiveEmotion;
  }

  const payload = {
    app: { appid: c.appid, token: c.token, cluster: c.cluster },
    user: { uid: 'claudio-dj' },
    audio,
    request: {
      reqid: randomUUID(),
      text,
      text_type: 'plain',
      operation: 'query',
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), c.timeoutMs);

  try {
    const r = await fetch(HTTP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer; ${c.token}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`doubao-tts http ${r.status}: ${body.slice(0, 200)}`);
    }

    const result = await r.json();
    if (result.code !== 3000) {
      throw new Error(`doubao-tts http code=${result.code} message=${result.message || ''}`);
    }

    if (!result.data) {
      throw new Error('doubao-tts http: no audio data');
    }

    return Buffer.from(result.data, 'base64');
  } finally {
    clearTimeout(timer);
  }
}

export async function synthesize(text, options = {}) {
  if (!isConfigured()) throw new Error('doubao-tts not configured');
  await _acquire();
  try {
    return await synthesizeWs(text, options);
  } catch (wsErr) {
    console.warn('[doubao-tts] ws failed, fallback to http:', wsErr.message);
    return await synthesizeHttp(text, options);
  } finally {
    _release();
  }
}
