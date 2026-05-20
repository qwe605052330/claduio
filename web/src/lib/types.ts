export type DjState = 'boot' | 'thinking' | 'speaking' | 'announcing' | 'live' | 'error';
export type AudioState = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

/**
 * 与 server/router.js 的 /api/chat 返回 shape 对齐。
 * server 已经把 brain.play[] 解析成 tracks[]（包含 url/id/name/artists 等）。
 */
export interface ApiTrack {
  ok: boolean;
  query: string;
  reason?: string;
  id?: number;
  name?: string;
  artists?: string[] | string;
  album?: string;
  duration?: number;
  url?: string | null;
  bitrate?: number;
  error?: string;
  note?: string;
}

export interface ChatApiResponse {
  ok: boolean;
  ms: number;
  say: string;
  segue: string;
  reason: string;
  tracks: ApiTrack[];
}

/** 前端内部使用的曲目结构（已经过滤掉无 url 的） */
export interface Track {
  id: string;
  name: string;
  artist: string;
  url: string;
  picUrl?: string;
  album?: string;
  duration?: number;
  reason?: string;
  query?: string;
  /** DJ 段内报幕标记（调度阶段预选） */
  highlight?: boolean;
  highlightAngle?: string;
  /** 是否已经报幕过（同一天不重复） */
  announced?: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'dj';
  text: string;
  timestamp: number;
  picks?: Track[];
  pending?: boolean;
  noTts?: boolean;
  /** 服务端持久化来源标记（如 slot-open / track-intro），可选 */
  meta?: { source?: string; isOpening?: boolean; fallback?: boolean; trackId?: string; slot?: string; time?: string };
}

/**
 * transcript JSON 里每条消息的 picks：可能是服务端存的 ApiTrack[]（含 ok/query），
 * 也可能是已在前端规整过的 Track[]。
 */
export type ChatTranscriptMessage = Omit<ChatMessage, 'picks'> & {
  picks?: Track[] | ApiTrack[];
};

export interface ChatTranscriptResponse {
  ok: boolean;
  day: string;
  messages: ChatTranscriptMessage[];
  lastTouchedAt?: number;
}

/** 节目骨架里每段的具体歌（详单生成器 P1 出的） */
export interface ScheduleSegmentTrack {
  id: number;
  name: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  /** 'planned' = LLM 选的；'fallback' = dailyPool 兜底 */
  source?: 'planned' | 'fallback';
  reason?: string;
  /** DJ 段内报幕标记 */
  highlight?: boolean;
  highlightAngle?: string;
  /** 是否已经报幕过（持久化到 schedule JSON） */
  announced?: boolean;
}

/** 节目骨架的一个时段 */
export interface ScheduleSegment {
  /** "HH:MM" 24h，本地时间 */
  time: string;
  /** "morning" | "evening" | "rainy-night" 之类，仅作机器标记 */
  slot: string;
  /** 段的标题，例 "下班放松" */
  title: string;
  /** 整体氛围，例 "舒缓流行 · 轻逸" */
  mood: string;
  /** brain 给的画面感描述，例 "雨中街道漫步时的节奏" */
  vibe: string;
  /** 计划放几首 */
  track_count: number;
  /** P1 后填充：详单生成的具体歌曲 */
  tracks?: ScheduleSegmentTrack[];
  /** 是否已做过段开场播报（持久化到 schedule JSON） */
  opened?: boolean;
}

export interface ScheduleResponse {
  schedule: ScheduleSegment[];
  notes?: string;
  meta?: {
    generated_at?: string;
    day?: string;
    fallback?: boolean;
    generated_full?: boolean;
    filled_at?: string;
    tracks_summary?: { total: number; ok: number; fallback: number };
    inputs?: {
      wake_time?: string;
      weather?: string;
      calendar_count?: number;
      daily_pool?: number;
      feishu_used?: boolean;
    };
  };
}

/**
 * 把 schedule 详单的 tracks 平铺成前端 Track[]，并算 segmentBoundaries。
 * 没有 url 字段的——我们自己拼 /api/audio?id=…，server 端按 id stream 即可。
 *
 * @returns { tracks, boundaries }
 *   - tracks      平铺后所有歌
 *   - boundaries  每段在 tracks 里的起始下标（长度 = 段数）
 */
export function flattenScheduleTracks(segs: ScheduleSegment[]): {
  tracks: Track[];
  boundaries: number[];
} {
  const tracks: Track[] = [];
  const boundaries: number[] = [];
  for (const seg of segs) {
    boundaries.push(tracks.length);
    for (const t of seg.tracks || []) {
      if (!t.id || !t.name) continue;
      const track: Track = {
        id: String(t.id),
        name: t.name,
        artist: (t.artists || []).join(' / '),
        url: `/api/audio?id=${t.id}`,
        album: t.album,
        duration: t.durationMs,
        reason: t.reason,
      };
      if (t.highlight) {
        track.highlight = true;
        track.highlightAngle = t.highlightAngle;
      }
      if (t.announced) {
        track.announced = true;
      }
      tracks.push(track);
    }
  }
  return { tracks, boundaries };
}

/** 把 ApiTrack 规整化成前端 Track，没有 url 的丢弃 */
export function normalizeTracks(input: ApiTrack[] | undefined): Track[] {
  if (!input) return [];
  return input
    .filter((t) => t.ok && t.url && t.id != null && t.name)
    .map((t) => ({
      id: String(t.id),
      name: t.name!,
      artist: Array.isArray(t.artists) ? t.artists.join(' / ') : t.artists || '',
      url: t.url!,
      album: t.album,
      duration: t.duration,
      reason: t.reason,
      query: t.query,
    }));
}

function hydratePicksFromTranscript(picks: Track[] | ApiTrack[] | undefined): Track[] | undefined {
  if (!picks?.length) return undefined;
  const head = picks[0];
  if (head && typeof (head as ApiTrack).ok === 'boolean') {
    return normalizeTracks(picks as ApiTrack[]);
  }
  return picks as Track[];
}

/** 将服务端 transcript 里的 picks（ApiTrack 或已规整 Track）还原成前端 Track[] */
export function hydrateChatMessagesFromApi(messages: ChatTranscriptMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    ...m,
    pending: false,
    picks: hydratePicksFromTranscript(m.picks),
  }));
}

// =========================================================================
// /api/chat 的 env 组装
// =========================================================================
//
// 三块"连续性"信息一并打包：
//   - currentTrack  指代锚
//   - queue         整个播放队列（已播 / 在播 / 已排队）→ brain 去重池
//   - recentDialog  压缩对话历史（保连贯）
//
// 关键：`queue` 必须包含 cursor **之后**还没播但已经在排队的曲，否则
// brain 推歌时不知道队列尾巴上已经塞着《玩乐》，又会把它推一遍。
//
// 压缩策略：每条对话最多 ~80 中文字；queue 太长时围绕 cursor 取一个窗口。
// =========================================================================

const QUEUE_WINDOW_MAX = 16; // queue 最多送 16 首给 brain（前后窗口）
const RECENT_DIALOG_MAX = 6;
const DIALOG_USER_CHARS = 80;
const DIALOG_DJ_CHARS = 60;

export interface ChatEnvCurrentTrack {
  id: number;
  name: string;
  artist: string;
  album?: string;
}
export type ChatEnvQueueStatus = 'played' | 'current' | 'pending';
export interface ChatEnvQueueItem {
  id: number;
  name: string;
  artist: string;
  /** played = 已播过；current = 此刻在播；pending = 排在队列里还没轮到 */
  status: ChatEnvQueueStatus;
}
export interface ChatEnvRecentDialog {
  role: 'user' | 'dj';
  text: string;
}
export interface ChatEnv {
  currentTrack?: ChatEnvCurrentTrack;
  /** 整个播放队列（按播放顺序）；含 cursor 之后已排队还没播的曲 */
  queue?: ChatEnvQueueItem[];
  recentDialog?: ChatEnvRecentDialog[];
}

function squeeze(s: string, max: number): string {
  if (!s) return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : t.slice(0, max - 1) + '…';
}

/** 从 store 的 queue/cursor 取一个围绕 cursor 的窗口，避免队列特别长时一股脑全送 */
function pickQueueWindow(
  queue: Track[],
  cursor: number,
  max: number,
): { items: Track[]; offset: number } {
  if (queue.length <= max) return { items: queue, offset: 0 };
  // cursor 之前留 5 首做"已播过"上下文，剩余给 cursor 之后的"还要播"
  const beforeCount = Math.min(5, Math.max(0, cursor));
  const start = Math.max(0, Math.min(cursor - beforeCount, queue.length - max));
  return { items: queue.slice(start, start + max), offset: start };
}

export function buildChatEnv({
  cur,
  chat,
  queue,
  cursor,
}: {
  cur: Track | null;
  chat: ChatMessage[];
  queue: Track[];
  cursor: number;
}): ChatEnv {
  const env: ChatEnv = {};

  if (cur) {
    env.currentTrack = {
      id: Number(cur.id),
      name: cur.name,
      artist: cur.artist,
      album: cur.album,
    };
  }

  // 整个 queue（窗口截断版）
  if (queue.length > 0) {
    const { items, offset } = pickQueueWindow(queue, cursor, QUEUE_WINDOW_MAX);
    env.queue = items.map((t, i) => {
      const realIdx = offset + i;
      const status: ChatEnvQueueStatus =
        cursor < 0 || realIdx > cursor
          ? 'pending'
          : realIdx === cursor
            ? 'current'
            : 'played';
      return {
        id: Number(t.id),
        name: t.name,
        artist: t.artist,
        status,
      };
    });
  }

  // 最近对话：截最后 N 条已完成的（pending=true 的不算，那是当前轮还没填的占位）
  const finished = chat.filter((m) => !m.pending && m.text);
  if (finished.length > 0) {
    env.recentDialog = finished.slice(-RECENT_DIALOG_MAX).map((m) => ({
      role: m.role,
      text: squeeze(m.text, m.role === 'user' ? DIALOG_USER_CHARS : DIALOG_DJ_CHARS),
    }));
  }

  return env;
}
