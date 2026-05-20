import { create } from 'zustand';
import type { Track, ChatMessage, DjState, AudioState } from './lib/types';

/**
 * P2 · 双队列模型
 *
 * 历史背景：v0 用单 queue/cursor 平铺，闲聊推歌跟节目单歌混在一起，
 * 段切换时分不清"哪些是节目单"、"哪些是用户临时点的"。
 *
 * 现在拆成两条独立轨：
 *   mainQueue  + mainCursor      节目单歌（按段平铺，每段歌曲连续）
 *   scratchQueue + scratchCursor 闲聊触发的散点歌（用户主动求歌时入队）
 *   playMode   = 'main' | 'scratch'  指明当前 player 在听哪条轨
 *
 * 流转规则：
 *   - main 默认开播，跟随 schedule 段走
 *   - 用户点 TrackPicks 的"播/加" → pushScratch(tracks)，自动切到 scratch
 *   - scratch 播完最后一首 → 自动切回 main（main 段进度不丢）
 *   - main 段切换由 useSegueWatcher（P3）负责跳 mainCursor
 *
 * 段元数据：
 *   segmentBoundaries: number[]   每段在 mainQueue 中的起始下标，长度 = 段数
 *   segments: SegmentMeta[]       段标题/时间，跟 boundaries 一一对应
 *
 * 兼容 selector：
 *   queue / cursor / currentTrack() 现在 derive 自当前模式，
 *   旧组件继续读 queue/cursor 不需要改。
 */

export interface SegmentMeta {
  time: string;
  slot: string;
  title: string;
  mood: string;
  vibe: string;
  opened?: boolean;
}

export interface SpeechJob {
  type: 'track-intro' | 'slot-open';
  trackId?: string;
  say?: string;
  promise?: Promise<{ say: string }>;
  timestamp: number;
  chatPushed?: boolean;
}

interface State {
  djState: DjState;
  audioState: AudioState;

  mainQueue: Track[];
  mainCursor: number;
  segmentBoundaries: number[];
  segments: SegmentMeta[];

  scratchQueue: Track[];
  scratchCursor: number;

  /**
   * 「不听」黑名单——用 trackId 标记，自动播放推进时跳过。
   * UI 上展示为按钮 toggle：点一下打 skip / 再点一下解除。
   * 不持久化（重启就重置）。setMainQueue 灌新单时也清空，避免新单 trackId 巧合命中老 skip。
   */
  skippedIds: Set<string>;

  playMode: 'main' | 'scratch';

  /** Speech 串行队列（slot-open + track-intro 统一入队） */
  speechQueue: SpeechJob[];
  /** 当前正在执行的 speech job（非 null 表示正在说话） */
  speechCurrent: SpeechJob | null;

  queueCollapsed: boolean;
  scheduleOpen: boolean;
  namecardOpen: boolean;
  chat: ChatMessage[];
  thinking: boolean;
  unlocked: boolean;

  // ===== actions =====
  setDjState: (s: DjState) => void;
  setAudioState: (s: AudioState) => void;
  unlock: () => void;
  toggleQueue: () => void;
  openSchedule: () => void;
  closeSchedule: () => void;
  toggleSchedule: () => void;
  openNamecard: () => void;
  closeNamecard: () => void;
  toggleNamecard: () => void;

  /** 节目单 ready 后一次性灌入；不动 cursor，由调用方决定起点 */
  setMainQueue: (tracks: Track[], segments: SegmentMeta[], boundaries: number[]) => void;
  /** main 模式下移动 cursor，用于 SessionStarter 启动定位 + P3 段切换 */
  setMainCursor: (i: number) => void;
  /** 跳到指定段的第一首（用于 P3 段切换） */
  jumpToSegment: (segIdx: number) => void;
  /**
   * 跟 jumpToSegment 一样把 mainCursor 挪到段首，**但不动 playMode**。
   * 给 useSegueWatcher 在 scratch 期间静默切段用：
   *   - 节目单 UI（NowPlayingCard / UpNextList）跟随 mainCursor 反映新段
   *   - audio 播放器仍跟着 scratch 队列，用户点的歌不被打扰
   *   - 等 scratch 自然播完 / 用户手动切回 main 时，audio 接管 mainCursor 自然落到当前段
   */
  silentJumpToSegment: (segIdx: number) => void;

  /** 闲聊歌入队：append 到 scratchQueue 尾，自动切 playMode='scratch'；如 scratch 没在播则 cursor=0 */
  pushScratch: (tracks: Track[]) => void;
  /** 当前模式下移除单首；scratch 模式下移除最后一首会自动回 main */
  removeTrack: (id: string) => void;
  /**
   * 从 scratch 队列中删除一首（不依赖 playMode）。
   * 用于 UpNextList 「你点的」区的删除按钮——避免在 main 模式下点 scratch 区
   * 删除按钮被迫切回 scratch 模式开始播散点歌的副作用。
   * 如果当前正在 scratch 模式且删空了最后一首 → 自动 flip 回 main。
   */
  removeFromScratch: (id: string) => void;
  /** 切换「不听」标记。被标记的歌：UI 不可点击播放、自动推进/循环都跳过；再点一次取消 */
  toggleSkip: (id: string) => void;

  /** 当前模式下 next / prev */
  next: () => void;
  prev: () => void;
  /**
   * 给 audio.onEnded 用：main 模式下带「段边界守卫」的推进。
   * - 段内还有歌 → cursor + 1，返回 'advanced'
   * - 段内播完 + 墙钟未到下段时间 → 回到段首（段内循环），返回 'looped'
   * - 段内播完 + 墙钟已到下段时间 → cursor 不动，返回 'segment-boundary'
   *   （由 useSegueWatcher 接手做正式段切：duck + 报幕 + jumpToSegment）
   * scratch 模式直接走旧 next() 行为。
   */
  nextOnEnded: () => 'advanced' | 'looped' | 'segment-boundary' | 'queue-end';
  /** 当前模式下手动设 cursor（点 UpNextList 某首）*/
  setCursor: (i: number) => void;

  pushChat: (msg: ChatMessage) => void;
  patchChat: (id: string, patch: Partial<ChatMessage>) => void;
  /** 从服务端当日 transcript 整体替换（刷新恢复） */
  hydrateChat: (messages: ChatMessage[]) => void;
  setThinking: (b: boolean) => void;

  /** 标记一个 track 已报幕（设置 track.announced = true） */
  markAnnounced: (id: string) => void;
  /** 标记一个段已做过开场播报（设置 segment.opened = true） */
  markSegmentOpened: (segIdx: number) => void;
  /** 入队 speech job */
  enqueueSpeech: (job: SpeechJob) => void;
  /** 出队：移除队首并返回，队列空返回 null */
  dequeueSpeech: () => SpeechJob | null;
  /** 设置当前正在执行的 speech job */
  setSpeechCurrent: (job: SpeechJob | null) => void;
  /** 清空整个 speech 队列 */
  clearSpeechQueue: () => void;
  /** 从 chat 消息中恢复已报幕的 track（刷新后恢复） */
  recoverAnnounced: () => void;
  /** 从 chat 消息中恢复已做过开场播报的段（刷新后恢复） */
  recoverSegmentOpened: () => void;
}

let chatId = 0;
export function nextChatId(): string {
  chatId += 1;
  return `c_${Date.now()}_${chatId}`;
}

export const useStore = create<State>((set, get) => ({
  djState: 'boot',
  audioState: 'idle',

  mainQueue: [],
  mainCursor: -1,
  segmentBoundaries: [],
  segments: [],

  scratchQueue: [],
  scratchCursor: -1,

  skippedIds: new Set<string>(),

  playMode: 'main',

  speechQueue: [],
  speechCurrent: null,

  queueCollapsed: true,
  scheduleOpen: false,
  namecardOpen: false,
  chat: [],
  thinking: false,
  unlocked: false,

  setDjState: (s) => set({ djState: s }),
  setAudioState: (s) => set({ audioState: s }),
  unlock: () => set({ unlocked: true }),
  toggleQueue: () => set((s) => ({ queueCollapsed: !s.queueCollapsed })),
  openSchedule: () => set({ scheduleOpen: true }),
  closeSchedule: () => set({ scheduleOpen: false }),
  toggleSchedule: () => set((s) => ({ scheduleOpen: !s.scheduleOpen })),
  openNamecard: () => set({ namecardOpen: true }),
  closeNamecard: () => set({ namecardOpen: false }),
  toggleNamecard: () => set((s) => ({ namecardOpen: !s.namecardOpen })),

  setMainQueue: (tracks, segments, boundaries) =>
    set({
      mainQueue: tracks,
      segments,
      segmentBoundaries: boundaries,
      skippedIds: new Set(),
      speechQueue: [],
      speechCurrent: null,
    }),

  toggleSkip: (id) =>
    set((s) => {
      const next = new Set(s.skippedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { skippedIds: next };
    }),

  setMainCursor: (i) => {
    const s = get();
    const idx = Math.max(-1, Math.min(i, s.mainQueue.length - 1));
    set({ mainCursor: idx, playMode: 'main' });
  },

  jumpToSegment: (segIdx) => {
    const s = get();
    const start = s.segmentBoundaries[segIdx];
    if (typeof start !== 'number') return;
    const end = s.segmentBoundaries[segIdx + 1] ?? s.mainQueue.length;
    // 段首被「不听」标了就顺着往后找——避免段切落到一首马上又会被跳过的歌
    const target = findNextUnskipped(s.mainQueue, s.skippedIds, start, end);
    set({ mainCursor: target >= 0 ? target : start, playMode: 'main' });
  },

  silentJumpToSegment: (segIdx) => {
    const s = get();
    const start = s.segmentBoundaries[segIdx];
    if (typeof start !== 'number') return;
    const end = s.segmentBoundaries[segIdx + 1] ?? s.mainQueue.length;
    const target = findNextUnskipped(s.mainQueue, s.skippedIds, start, end);
    set({ mainCursor: target >= 0 ? target : start });
  },

  pushScratch: (tracks) => {
    if (!tracks.length) return;
    set((s) => {
      // 去重：scratch 里已经有的 id 跳过
      const existingIds = new Set(s.scratchQueue.map((t) => t.id));
      const fresh = tracks.filter((t) => !existingIds.has(t.id));
      if (fresh.length === 0 && s.playMode === 'main') {
        // 全都是已加过的 scratch → 切回 scratch 模式从头听
        return { playMode: 'scratch', scratchCursor: 0 };
      }
      const newQueue = [...s.scratchQueue, ...fresh];
      const wasIdle = s.scratchCursor < 0 || s.scratchCursor >= s.scratchQueue.length;
      const cursor = wasIdle ? s.scratchQueue.length : s.scratchCursor;
      return {
        scratchQueue: newQueue,
        scratchCursor: cursor,
        playMode: 'scratch',
      };
    });
  },

  removeFromScratch: (id) => {
    const s = get();
    const idx = s.scratchQueue.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const next = s.scratchQueue.filter((t) => t.id !== id);
    let cur = s.scratchCursor;
    if (idx < cur) cur -= 1;
    else if (idx === cur) cur = Math.min(cur, next.length - 1);
    const isScratchPlaying = s.playMode === 'scratch';
    const flipBack = next.length === 0 && isScratchPlaying;

    // 删除后顺手清掉 skippedIds 里的 id——避免下次重新点这首歌时，
    // 它带着上一次的「不听」标记进来。
    // 但要保留 main 节目单里同 id 的 skip 状态（用户可能在 main 里也标过）。
    let nextSkipped = s.skippedIds;
    const stillInMain = s.mainQueue.some((t) => t.id === id);
    if (!stillInMain && s.skippedIds.has(id)) {
      nextSkipped = new Set(s.skippedIds);
      nextSkipped.delete(id);
    }

    set({
      scratchQueue: next,
      scratchCursor: next.length === 0 ? -1 : cur,
      playMode: flipBack ? 'main' : s.playMode,
      skippedIds: nextSkipped,
    });
  },

  removeTrack: (id) => {
    const s = get();
    if (s.playMode === 'scratch') {
      // 复用 removeFromScratch 的实现，避免双份逻辑漂移
      get().removeFromScratch(id);
    } else {
      // main 模式下"移除"实际上是跳过该首：把 mainQueue 中该 id 删掉，调整 cursor
      // 注意 segmentBoundaries 也要同步缩
      const idx = s.mainQueue.findIndex((t) => t.id === id);
      if (idx === -1) return;
      const next = s.mainQueue.filter((t) => t.id !== id);
      let cur = s.mainCursor;
      if (idx < cur) cur -= 1;
      else if (idx === cur) cur = Math.min(cur, next.length - 1);
      const newBoundaries = s.segmentBoundaries.map((b) => (b > idx ? b - 1 : b));
      set({ mainQueue: next, mainCursor: cur, segmentBoundaries: newBoundaries });
    }
  },

  setCursor: (i) => {
    const s = get();
    if (s.playMode === 'scratch') {
      set({ scratchCursor: Math.max(0, Math.min(i, s.scratchQueue.length - 1)) });
    } else {
      set({ mainCursor: Math.max(0, Math.min(i, s.mainQueue.length - 1)) });
    }
  },

  next: () => {
    const s = get();
    if (s.playMode === 'scratch') {
      const last = s.scratchQueue.length - 1;
      if (s.scratchCursor < last) {
        set({ scratchCursor: s.scratchCursor + 1 });
      } else if (last >= 0) {
        set({ scratchCursor: 0 });
      }
    } else {
      const seg = getSegmentRange(s);
      if (seg) {
        const next = s.mainCursor + 1;
        if (next < seg.end) {
          set({ mainCursor: next });
        } else {
          set({ mainCursor: seg.start });
        }
      }
    }
  },

  nextOnEnded: () => {
    const s = get();

    // scratch 模式：沿用旧 next() 行为，但跳过 skipped
    if (s.playMode === 'scratch') {
      const last = s.scratchQueue.length - 1;
      const nextI = findNextUnskipped(s.scratchQueue, s.skippedIds, s.scratchCursor + 1, last + 1);
      if (nextI >= 0) {
        set({ scratchCursor: nextI });
        return 'advanced';
      }
      set({ playMode: 'main' });
      return 'advanced';
    }

    // main 模式：段边界守卫 + skipped 跳过
    const cur = s.mainCursor;

    // 当前段下标
    let curSegIdx = -1;
    for (let i = s.segmentBoundaries.length - 1; i >= 0; i--) {
      if (cur >= s.segmentBoundaries[i]) {
        curSegIdx = i;
        break;
      }
    }

    // ① 优先级最高：墙钟是否已跨过下段时间——是的话**无论 cursor 在段内哪里**，
    //    立即交棒给 useSegueWatcher 处理段切，避免「段内循环到一半被 segue 抢」的竞态。
    const nextSeg = s.segments[curSegIdx + 1];
    const now = new Date();
    const cur_str = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    if (nextSeg && nextSeg.time <= cur_str) {
      return 'segment-boundary';
    }

    // ② 段内推进——找 cur+1 之后第一个未 skipped 的
    const nextSegStart = s.segmentBoundaries[curSegIdx + 1];
    const segEnd =
      typeof nextSegStart === 'number' ? nextSegStart : s.mainQueue.length;
    const nextIdx = findNextUnskipped(s.mainQueue, s.skippedIds, cur + 1, segEnd);
    if (nextIdx >= 0) {
      set({ mainCursor: nextIdx });
      return 'advanced';
    }

    // ③ 段内已无可播歌但墙钟未到下段——回段首找第一个未 skipped 的循环
    //    （1A 修复 + 「不听」过滤的合体：避免 cursor 溜进下段，也避免把 skip 过的再播一遍）
    if (curSegIdx >= 0) {
      const segStart = s.segmentBoundaries[curSegIdx];
      if (typeof segStart === 'number') {
        const loopIdx = findNextUnskipped(s.mainQueue, s.skippedIds, segStart, segEnd);
        if (loopIdx < 0) {
          // 段全 skip 或段空，cursor 不动让 audio idle，等下段到点
          return 'looped';
        }
        if (loopIdx === cur || segEnd - segStart <= 1) {
          // 段里只剩当前一首未 skip / 单首歌段：不要立刻原地重放
          return 'looped';
        }
        set({ mainCursor: loopIdx });
        return 'looped';
      }
    }
    return 'queue-end';
  },

  prev: () => {
    const s = get();
    if (s.playMode === 'scratch') {
      if (s.scratchCursor > 0) {
        set({ scratchCursor: s.scratchCursor - 1 });
      } else if (s.scratchQueue.length > 0) {
        set({ scratchCursor: s.scratchQueue.length - 1 });
      }
    } else {
      const seg = getSegmentRange(s);
      if (seg) {
        if (s.mainCursor > seg.start) {
          set({ mainCursor: s.mainCursor - 1 });
        } else {
          set({ mainCursor: seg.end - 1 });
        }
      }
    }
  },

  pushChat: (msg) => set((s) => ({ chat: [...s.chat, msg] })),
  patchChat: (id, patch) =>
    set((s) => ({
      chat: s.chat.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    })),
  hydrateChat: (messages) => set({ chat: messages }),
  setThinking: (b) => set({ thinking: b }),

  markAnnounced: (id) =>
    set((s) => {
      const idx = s.mainQueue.findIndex((t) => t.id === id);
      if (idx < 0) return {};
      const next = s.mainQueue.slice();
      next[idx] = { ...next[idx], announced: true };
      return { mainQueue: next };
    }),

  markSegmentOpened: (segIdx) =>
    set((s) => {
      if (segIdx < 0 || segIdx >= s.segments.length) return {};
      const next = s.segments.slice();
      next[segIdx] = { ...next[segIdx], opened: true };
      return { segments: next };
    }),

  enqueueSpeech: (job) =>
    set((s) => ({ speechQueue: [...s.speechQueue, job] })),

  dequeueSpeech: () => {
    const s = get();
    if (s.speechQueue.length === 0) return null;
    const [head, ...rest] = s.speechQueue;
    set({ speechQueue: rest });
    return head;
  },

  setSpeechCurrent: (job) => set({ speechCurrent: job }),

  clearSpeechQueue: () =>
    set({ speechQueue: [], speechCurrent: null }),

  recoverAnnounced: () => {
    const s = get();
    const announcedIds = new Set<string>();
    for (const msg of s.chat) {
      if (msg.meta?.source === 'track-intro' && msg.meta.trackId) {
        announcedIds.add(msg.meta.trackId);
      }
    }
    if (announcedIds.size === 0) return;
    let changed = false;
    const next = s.mainQueue.map((t) => {
      if (announcedIds.has(t.id) && !t.announced) {
        changed = true;
        return { ...t, announced: true };
      }
      return t;
    });
    if (changed) set({ mainQueue: next });
  },

  recoverSegmentOpened: () => {
    const s = get();
    const openedKeys = new Set<string>();
    for (const msg of s.chat) {
      if (msg.meta?.source === 'slot-open' && msg.meta?.slot && msg.meta?.time) {
        openedKeys.add(`${msg.meta.time}|${msg.meta.slot}`);
      }
    }
    if (openedKeys.size === 0) return;
    let changed = false;
    const next = s.segments.map((seg) => {
      if (seg.opened) return seg;
      if (openedKeys.has(`${seg.time}|${seg.slot}`)) {
        changed = true;
        return { ...seg, opened: true };
      }
      return seg;
    });
    if (changed) set({ segments: next });
  },
}));

// =========================================================================
// Derived selectors
// =========================================================================
//
// 旧组件继续读 queue/cursor/currentTrack 不用改：这些 selector 自动跟随 playMode。
// 注意 zustand 不会自动 memoize，组件用 useStore((s) => currentQueue(s)) 还是会 rerender，
// 所以暴露的是函数式 helper，组件自己挑要订阅哪个底层字段。
// =========================================================================

export function currentQueue(s: ReturnType<typeof useStore.getState>): Track[] {
  return s.playMode === 'scratch' ? s.scratchQueue : s.mainQueue;
}

export function currentCursor(s: ReturnType<typeof useStore.getState>): number {
  return s.playMode === 'scratch' ? s.scratchCursor : s.mainCursor;
}

export function currentTrack(): Track | null {
  const s = useStore.getState();
  const q = currentQueue(s);
  const c = currentCursor(s);
  if (c < 0 || c >= q.length) return null;
  return q[c] ?? null;
}

/** 给段切换用：当前 cursor 落在第几段 */
export function currentSegmentIdx(s: ReturnType<typeof useStore.getState>): number {
  if (s.playMode !== 'main' || s.mainCursor < 0) return -1;
  const bs = s.segmentBoundaries;
  for (let i = bs.length - 1; i >= 0; i--) {
    if (s.mainCursor >= bs[i]) return i;
  }
  return -1;
}

/** 返回当前 mainCursor 所在段的 [start, end) 范围；cursor 无效时返回 null */
function getSegmentRange(s: ReturnType<typeof useStore.getState>): { start: number; end: number } | null {
  if (s.mainCursor < 0 || s.segmentBoundaries.length === 0) return null;
  let segIdx = -1;
  for (let i = s.segmentBoundaries.length - 1; i >= 0; i--) {
    if (s.mainCursor >= s.segmentBoundaries[i]) { segIdx = i; break; }
  }
  if (segIdx < 0) return null;
  return {
    start: s.segmentBoundaries[segIdx],
    end: s.segmentBoundaries[segIdx + 1] ?? s.mainQueue.length,
  };
}

/** 在 [from, to) 区间里找第一个未被 skip 的下标，找不到返回 -1 */
function findNextUnskipped(
  queue: Track[],
  skipped: Set<string>,
  from: number,
  to: number,
): number {
  const lo = Math.max(0, from);
  const hi = Math.min(queue.length, to);
  for (let i = lo; i < hi; i++) {
    if (!skipped.has(queue[i].id)) return i;
  }
  return -1;
}
