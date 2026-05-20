/**
 * server/lib/tts-cache.js
 *
 * TTS 音频按日缓存
 * - 相同 text + speedRatio + emotion 在同一天内只合成一次
 * - schedule rebuild 时清空当日缓存
 * - 损坏自愈：文件/索引损坏自动重合成，不报错
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');

/** 复用 chat-transcript 的中国日逻辑，保持一致 */
export function todayCN() {
  const d = new Date();
  const tz = d.getTimezoneOffset();
  const cn = new Date(d.getTime() + (tz + 480) * 60000);
  return `${cn.getFullYear()}-${String(cn.getMonth() + 1).padStart(2, '0')}-${String(cn.getDate()).padStart(2, '0')}`;
}

function cacheKey(text, speedRatio, emotion) {
  const normText = String(text || '').trim();
  const normSpeed = Number(speedRatio) || 1.0;
  const normEmotion = String(emotion || '').trim();
  return createHash('md5')
    .update(`${normText}:${normSpeed}:${normEmotion}`)
    .digest('hex')
    .slice(0, 8);
}

function paths(day = todayCN()) {
  const indexPath = resolve(ROOT, 'cache', 'tts', `${day}.json`);
  const audioDir = resolve(ROOT, 'cache', 'tts', day);
  return { indexPath, audioDir };
}

async function readIndex(indexPath) {
  if (!existsSync(indexPath)) {
    return { version: 1, day: '', entries: {} };
  }
  try {
    const txt = await readFile(indexPath, 'utf-8');
    return JSON.parse(txt);
  } catch {
    console.warn('[tts-cache] index corrupted, rebuilding');
    return { version: 1, day: '', entries: {} };
  }
}

async function writeIndex(indexPath, index) {
  await mkdir(dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.tmp`;
  await writeFile(tmp, JSON.stringify(index, null, 2), 'utf-8');
  await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf-8');
}

/**
 * 尝试从缓存获取音频
 * @param {string} text
 * @param {number} speedRatio
 * @param {string} emotion
 * @returns {Promise<Buffer|null>} 命中返回 buffer，未命中返回 null
 */
export async function tryGet(text, speedRatio, emotion) {
  const day = todayCN();
  const key = cacheKey(text, speedRatio, emotion);
  const { indexPath, audioDir } = paths(day);
  const audioPath = resolve(audioDir, `${key}.mp3`);

  const index = await readIndex(indexPath);
  if (!index.entries[key]) {
    return null;
  }

  try {
    const buf = await readFile(audioPath);
    if (buf.length === 0) {
      console.warn('[tts-cache] empty file, resynthesizing', `key=${key}`);
      delete index.entries[key];
      await writeIndex(indexPath, index);
      return null;
    }
    index.entries[key].hitCount = (index.entries[key].hitCount || 0) + 1;
    await writeIndex(indexPath, index);
    console.log('[tts-cache] hit', `len=${String(text).length}`, `key=${key}`, `hits=${index.entries[key].hitCount}`);
    return buf;
  } catch {
    console.warn('[tts-cache] read failed, resynthesizing', `key=${key}`);
    delete index.entries[key];
    await writeIndex(indexPath, index);
    return null;
  }
}

/**
 * 保存音频到缓存
 * @param {string} text
 * @param {number} speedRatio
 * @param {string} emotion
 * @param {Buffer} audioBuffer
 */
export async function save(text, speedRatio, emotion, audioBuffer) {
  const day = todayCN();
  const key = cacheKey(text, speedRatio, emotion);
  const { indexPath, audioDir } = paths(day);
  const audioPath = resolve(audioDir, `${key}.mp3`);

  try {
    await mkdir(audioDir, { recursive: true });
    await writeFile(audioPath, audioBuffer);

    const index = await readIndex(indexPath);
    index.day = day;
    index.entries[key] = {
      text: String(text || '').trim(),
      speedRatio: Number(speedRatio) || 1.0,
      emotion: String(emotion || '').trim(),
      fileSize: audioBuffer.length,
      createdAt: Date.now(),
      hitCount: 0,
    };
    await writeIndex(indexPath, index);

    console.log('[tts-cache] saved', `len=${String(text).length}`, `key=${key}`, `bytes=${audioBuffer.length}`);
  } catch (err) {
    console.warn('[tts-cache] save failed', err.message);
  }
}

/**
 * 清空当日缓存（schedule rebuild 时调用）
 */
export async function clearToday() {
  const day = todayCN();
  const { indexPath, audioDir } = paths(day);

  try {
    if (existsSync(indexPath)) {
      await rm(indexPath, { force: true });
    }
    if (existsSync(audioDir)) {
      await rm(audioDir, { recursive: true, force: true });
    }
    console.log('[tts-cache] cleared today', `day=${day}`);
  } catch (err) {
    console.warn('[tts-cache] clearToday failed', err.message);
  }
}

/**
 * 清理指定日期之前的缓存目录
 * server 启动时调用，防止旧文件堆积
 * @param {string} day YYYY-MM-DD
 */
export async function pruneBefore(day) {
  // 暂时不实现，需要的话后续加
}
