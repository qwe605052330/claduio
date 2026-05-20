/**
 * server/lib/weapi.js · 网易云 weapi 加密 + HTTP 通信
 *
 * 把网页版/PC 客户端的 weapi 协议（AES-CBC × 2 + 反转字符串 RSA）封装成一个
 * 可复用的小客户端。dump-ncm.mjs 与 server/adapters/ncm.js 都共享这一层。
 *
 * 不做业务接口，只做底层管道。
 */

import crypto from 'node:crypto';

// =========================================================================
// 加密协议常量（与 music.163.com 网页版一致）
// =========================================================================

const PRESET_KEY = '0CoJUm6Qyw8W8jud';
const AES_IV = '0102030405060708';

const RSA_MODULUS =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725' +
  '152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312' +
  'ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424' +
  'd813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const RSA_EXPONENT = '010001';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// =========================================================================
// 加密原语
// =========================================================================

function aesEncryptB64(text, key) {
  const cipher = crypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(key, 'utf-8'),
    Buffer.from(AES_IV, 'utf-8'),
  );
  return cipher.update(text, 'utf-8', 'base64') + cipher.final('base64');
}

function modPow(base, exp, mod) {
  let r = 1n;
  base = base % mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return r;
}

function rsaEncryptHex(text) {
  const reversed = Buffer.from(text, 'utf-8').reverse();
  const padded = Buffer.alloc(128);
  reversed.copy(padded, 128 - reversed.length);
  const m = BigInt('0x' + padded.toString('hex'));
  const e = BigInt('0x' + RSA_EXPONENT);
  const n = BigInt('0x' + RSA_MODULUS);
  return modPow(m, e, n).toString(16).padStart(256, '0');
}

function randomSecretKey() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 16; i++) s += chars[crypto.randomInt(0, chars.length)];
  return s;
}

export function weapiEncrypt(payload) {
  const text = JSON.stringify(payload);
  const secret = randomSecretKey();
  const round1 = aesEncryptB64(text, PRESET_KEY);
  const params = aesEncryptB64(round1, secret);
  const encSecKey = rsaEncryptHex(secret);
  return { params, encSecKey };
}

// =========================================================================
// Cookie jar
// =========================================================================

export function createCookieJar(initial = {}) {
  const jar = {
    os: 'pc',
    appver: '2.9.7',
    osver: 'Windows%2010',
    ...initial,
  };

  return {
    /** 当前 cookie 字符串（拼成 Cookie header 形式） */
    header() {
      return Object.entries(jar)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    },

    /** 拿原始字典（用于持久化） */
    snapshot() {
      return { ...jar };
    },

    /** 单个写入 */
    set(key, value) {
      jar[key] = value;
    },

    /** 从 "k=v; k2=v2" 字符串吃进来 */
    ingestString(s) {
      if (!s) return;
      for (const part of s.split(/;\s*/)) {
        const idx = part.indexOf('=');
        if (idx > 0) jar[part.slice(0, idx).trim()] = part.slice(idx + 1);
      }
    },

    /** 从 Set-Cookie 数组吃进来（fetch 的 res.headers.getSetCookie() 输出） */
    ingestSetCookies(setCookies) {
      if (!setCookies) return;
      const list = Array.isArray(setCookies) ? setCookies : [setCookies];
      for (const sc of list) {
        const [pair] = sc.split(';');
        const idx = pair.indexOf('=');
        if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1);
      }
    },

    /** 是否已登录（粗判：有 MUSIC_U 即视为登录） */
    isLoggedIn() {
      return Boolean(jar['MUSIC_U']);
    },
  };
}

// =========================================================================
// 主 API：发一次 weapi 请求
// =========================================================================

/**
 * @param {string} apiPath  /weapi 之后的路径，例如 '/login/qrcode/unikey'
 * @param {object} payload  业务参数（不含 csrf_token，会自动注入）
 * @param {ReturnType<createCookieJar>} cookieJar
 * @returns {Promise<any>}  解析后的 JSON
 */
export async function weapiRequest(apiPath, payload, cookieJar) {
  const csrf = cookieJar.snapshot()['__csrf'] || '';
  const body = weapiEncrypt({ ...payload, csrf_token: csrf });
  const url = `https://music.163.com/weapi${apiPath}?csrf_token=${encodeURIComponent(csrf)}`;
  const formBody = new URLSearchParams(body).toString();

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
      Referer: 'https://music.163.com/',
      Origin: 'https://music.163.com',
      Cookie: cookieJar.header(),
    },
    body: formBody,
    redirect: 'manual',
    // 防御网络挂起：NCM 偶尔会一直不返回 / 不 RST，给一个硬上限
    signal: AbortSignal.timeout(Number(process.env.NCM_TIMEOUT_MS) || 10000),
  });

  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  cookieJar.ingestSetCookies(sc);

  if (res.status !== 200 && res.status !== 301 && res.status !== 302) {
    const txt = await res.text().catch(() => '');
    throw new Error(`${apiPath} -> HTTP ${res.status} ${txt.slice(0, 200)}`);
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${apiPath} -> 非 JSON 响应：${text.slice(0, 200)}`);
  }
}

export const _internal = { UA }; // server/audio proxy 转发时要用同样 UA + Referer
