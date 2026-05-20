import type { ChatApiResponse, ChatEnv, ChatTranscriptResponse, ScheduleResponse, ScheduleSegment } from './types';

interface ChatPayload {
  message?: string;
  trigger?: string;
  env?: ChatEnv;
}

export async function postChat(payload: ChatPayload, signal?: AbortSignal): Promise<ChatApiResponse> {
  const r = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) {
    throw new Error(`chat HTTP ${r.status}`);
  }
  return (await r.json()) as ChatApiResponse;
}

export function audioUrl(trackId: string): string {
  return `/api/audio?id=${encodeURIComponent(trackId)}`;
}

export async function getChatTranscript(signal?: AbortSignal): Promise<ChatTranscriptResponse> {
  const r = await fetch('/api/chat/transcript', { signal });
  if (!r.ok) throw new Error(`chat transcript HTTP ${r.status}`);
  return (await r.json()) as ChatTranscriptResponse;
}

export async function getScheduleToday(signal?: AbortSignal): Promise<ScheduleResponse> {
  const r = await fetch('/api/schedule/today', { signal });
  if (!r.ok) {
    throw new Error(`schedule HTTP ${r.status}`);
  }
  return (await r.json()) as ScheduleResponse;
}

/** 单独重生成第 idx 时段的曲目 */
export async function postScheduleSegment(idx: number): Promise<{
  ok: boolean;
  schedule: ScheduleSegment[];
  status: string;
  regenerated: number;
  error?: string;
}> {
  const r = await fetch(`/api/schedule/segment?idx=${idx}`, { method: 'POST' });
  if (!r.ok) {
    const e = await r.json().catch(() => ({ error: '重排失败' }));
    throw new Error(e.error || `segment rebuild HTTP ${r.status}`);
  }
  return r.json();
}

// =========================================================================
// Schedule progress · P4 重启恢复
// =========================================================================

export interface ScheduleProgress {
  ok: boolean;
  empty?: boolean;
  playedIds?: number[];
  currentSlotIdx?: number;
  lastTouchedAt?: number;
}

export async function getScheduleProgress(signal?: AbortSignal): Promise<ScheduleProgress> {
  const r = await fetch('/api/schedule/progress', { signal });
  if (!r.ok) throw new Error(`progress HTTP ${r.status}`);
  return (await r.json()) as ScheduleProgress;
}

/** fire-and-forget：onEnded 时调一发，把 trackId append 进 playedIds */
export function postScheduleProgress(payload: {
  playedIds: number[];
  currentSlotIdx?: number;
}): void {
  fetch('/api/schedule/progress', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => undefined);
}

interface SeguePayload {
  from?: { time?: string; title?: string; mood?: string; vibe?: string };
  to: { time?: string; title?: string; mood?: string; vibe?: string };
  lastTrack?: { name: string; artist: string };
  firstTrack?: { name: string; artist: string };
}

interface SegueResponse {
  ok: boolean;
  say: string;
  ms?: number;
  fallback?: boolean;
}

export async function postSegue(payload: SeguePayload): Promise<SegueResponse> {
  const r = await fetch('/api/segue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`segue HTTP ${r.status}`);
  return (await r.json()) as SegueResponse;
}

// =========================================================================
// 段开场长稿（P5 · 2.1）
// =========================================================================
//
// 跟 segue 的差异：
//   - segue：≤30 字过桥词，段切前的"换气"
//   - slot-open：80~140 字开场长稿，自报时间 + 段意图 + 推第一首歌
//
// 触发场景：
//   1. SessionStarter 首次开台（isOpening=true）
//   2. useSegueWatcher 段切（isOpening=false，搭配 segue 短过桥使用）
// =========================================================================

export interface SlotOpenPayload {
  segment: {
    time?: string;
    slot?: string;
    title?: string;
    mood?: string;
    vibe?: string;
  };
  firstTrack: { id?: number; name: string; artist: string };
  isOpening?: boolean;
  weather?: {
    city?: string;
    desc?: string;
    tempMin?: number;
    tempMax?: number;
    willRain?: boolean;
    summary?: string;
  };
  prevSegment?: { time?: string; title?: string; mood?: string; vibe?: string };
  prevTrack?: { name: string; artist: string };
}

export interface SlotOpenResponse {
  ok: boolean;
  say: string;
  ms?: number;
  fallback?: boolean;
  alreadyOpened?: boolean;
  error?: string;
}

export async function postSlotOpen(
  payload: SlotOpenPayload,
  signal?: AbortSignal,
): Promise<SlotOpenResponse> {
  const r = await fetch('/api/slot-open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) throw new Error(`slot-open HTTP ${r.status}`);
  return (await r.json()) as SlotOpenResponse;
}

// =========================================================================
// 段内歌曲报幕（dj-track-intro）
// =========================================================================

export interface TrackIntroPayload {
  track: { id?: number; name: string; artist: string };
  segment?: { time?: string; slot?: string; title?: string; mood?: string; vibe?: string };
  highlightAngle?: string;
  weather?: {
    city?: string;
    desc?: string;
    tempMin?: number;
    tempMax?: number;
    willRain?: boolean;
    summary?: string;
  };
  tasteSnippet?: string;
}

export interface TrackIntroResponse {
  ok: boolean;
  say: string;
  angle?: string;
  ms?: number;
  fallback?: boolean;
  error?: string;
}

export async function postTrackIntro(
  payload: TrackIntroPayload,
  signal?: AbortSignal,
): Promise<TrackIntroResponse> {
  const r = await fetch('/api/track-intro', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!r.ok) throw new Error(`track-intro HTTP ${r.status}`);
  return (await r.json()) as TrackIntroResponse;
}

/**
 * 预热单首歌的"信息卡"。前端切歌（cursor change）时打一发，server 内部
 * 并发拉网易云的 detail / lyric / album / artist / wiki / credits / hot-comments，
 * 缓存 24h，下一次 /api/chat 命中 cache 直接把 dossier 塞进 prompt。
 *
 * fire-and-forget：失败/超时都吞掉，不阻塞 UI；DJ 在没预热到时也会现场拉一次。
 */
export function prefetchEnrichment(id: number | string): void {
  const sid = Number(id);
  if (!Number.isFinite(sid) || sid <= 0) return;
  fetch('/api/enrich', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: sid }),
    keepalive: true,
  }).catch(() => undefined);
}
