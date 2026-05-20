/**
 * server/lib/chat-transcript.js
 *
 * 每日聊天记录：`data/chat-YYYY-MM-DD.json`（中国日与 scheduler / schedule-progress 一致）
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');

/** 与 router schedule-progress / scheduler 相同的「中国日」切分 */
export function todayCN() {
  const d = new Date();
  const tz = d.getTimezoneOffset();
  const cn = new Date(d.getTime() + (tz + 480) * 60000);
  return `${cn.getFullYear()}-${String(cn.getMonth() + 1).padStart(2, '0')}-${String(cn.getDate()).padStart(2, '0')}`;
}

export function chatTranscriptPath(day = todayCN()) {
  return resolve(ROOT, 'data', `chat-${day}.json`);
}

let idSeq = 0;

function nextId() {
  idSeq += 1;
  return `srv_${Date.now()}_${idSeq}`;
}

/**
 * @param {string} [day]
 * @returns {Promise<{ version: number, day: string, messages: object[], lastTouchedAt: number }>}
 */
export async function readChatTranscript(day = todayCN()) {
  const path = chatTranscriptPath(day);
  if (!existsSync(path)) {
    return { version: 1, day, messages: [], lastTouchedAt: 0 };
  }
  try {
    const txt = await readFile(path, 'utf-8');
    const j = JSON.parse(txt);
    return {
      version: j.version ?? 1,
      day: j.day ?? day,
      messages: Array.isArray(j.messages) ? j.messages : [],
      lastTouchedAt: typeof j.lastTouchedAt === 'number' ? j.lastTouchedAt : 0,
    };
  } catch {
    return { version: 1, day, messages: [], lastTouchedAt: 0 };
  }
}

/**
 * @param {Array<{ id?: string, role: string, text: string, timestamp?: number, picks?: object[], meta?: object }>} entries
 * @param {string} [day]
 */
export async function appendChatMessages(entries, day = todayCN()) {
  if (!entries?.length) return;
  const path = chatTranscriptPath(day);
  const cur = await readChatTranscript(day);
  const appended = entries.map((e) => {
    const row = {
      id: e.id ?? nextId(),
      role: e.role,
      text: e.text ?? '',
      timestamp: typeof e.timestamp === 'number' ? e.timestamp : Date.now(),
    };
    if (e.picks?.length) row.picks = e.picks;
    if (e.meta && typeof e.meta === 'object') row.meta = e.meta;
    return row;
  });
  const next = {
    version: 1,
    day,
    messages: [...cur.messages, ...appended],
    lastTouchedAt: Date.now(),
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(next, null, 2), 'utf-8');
}
