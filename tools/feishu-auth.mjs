#!/usr/bin/env node
/**
 * tools/feishu-auth.mjs · 飞书 OAuth 授权（独立脚本）
 *
 * 不依赖主 server——自带临时 HTTP server 接收回调。
 * 跟 dump-ncm 一样，先跑这个拿到 token，再 claudio start 就能读日历了。
 *
 * 用法：
 *   node tools/feishu-auth.mjs
 *   npm run feishu-auth
 *
 * 前置：
 *   .env 里填好 FEISHU_APP_ID + FEISHU_APP_SECRET
 *   飞书后台「安全设置 - 重定向 URL」加上 http://127.0.0.1:9876/callback
 */

import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const TOKEN_PATH = resolve(PROJECT_ROOT, 'data', 'feishu-token.json');

const CALLBACK_PORT = 9876;
const CALLBACK_PATH = '/callback';
const FEISHU_BASE = 'https://open.feishu.cn/open-apis';
const SCOPES = ['calendar:calendar:readonly', 'calendar:calendar.event:readonly'];

loadDotenv(resolve(PROJECT_ROOT, '.env'));

function loadDotenv(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

async function main() {
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  if (!appId || !appSecret) {
    console.error('× .env 缺 FEISHU_APP_ID 或 FEISHU_APP_SECRET');
    console.error('  配置步骤：');
    console.error('    1. 打开 https://open.feishu.cn/app → 创建企业自建应用');
    console.error('    2. 拿到 App ID / App Secret，填到 .env');
    console.error('    3. 「应用权限」勾选：calendar:calendar:readonly + calendar:calendar.event:readonly');
    console.error('    4. 「安全设置 - 重定向 URL」加上：http://127.0.0.1:9876/callback');
    process.exit(1);
  }

  const redirectUri = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
  const state = Math.random().toString(36).slice(2, 10);

  const qs = new URLSearchParams({
    app_id: appId,
    redirect_uri: redirectUri,
    scope: SCOPES.join(' '),
    state,
  });
  const authUrl = `${FEISHU_BASE}/authen/v1/index?${qs.toString()}`;

  console.log('\n  飞书 OAuth 授权\n');
  console.log('  1. 把下面链接粘到浏览器（已登录飞书的浏览器）：\n');
  console.log(`     ${authUrl}\n`);
  console.log('  2. 在飞书页面点 "同意授权"');
  console.log(`  3. 浏览器会被重定向回本地 ${redirectUri}，看到 "✓ 授权完成" 即可关闭`);
  console.log('\n  等待中... (Ctrl+C 取消)\n');

  try { openUrl(authUrl); } catch {}

  const code = await waitForCallback(CALLBACK_PORT, CALLBACK_PATH, state);

  console.log('  ✓ 收到授权码，正在换取 token...');
  const appToken = await getAppAccessToken(appId, appSecret);
  const token = await exchangeCode(appToken, code, redirectUri);

  mkdirSync(dirname(TOKEN_PATH), { recursive: true });
  writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2), 'utf-8');

  const remainDays = Math.round((token.refresh_expires_at - Date.now()) / 86400000);
  console.log(`  ✓ 授权成功！user=${token.name || '?'}  refresh_token 还剩 ${remainDays}d`);
  console.log(`  ✓ token 已写入 ${TOKEN_PATH}`);
  console.log('\n  现在可以 claudio start 了，节目单会自动读取今日日程。\n');
}

function waitForCallback(port, path, expectedState) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error('5 分钟超时，未收到回调'));
    }, 5 * 60 * 1000);

    const server = createServer(async (req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname !== path) {
        res.writeHead(404);
        res.end('not found');
        return;
      }

      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');

      if (!code) {
        const err = url.searchParams.get('msg') || 'unknown';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`✗ 授权失败：${err}`);
        clearTimeout(timeout);
        server.close();
        reject(new Error('授权失败：' + err));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('✓ 授权完成，可以关闭这个页面了。');
      clearTimeout(timeout);
      server.close();
      resolve(code);
    });

    server.listen(port, '127.0.0.1', () => {
      console.log(`  (临时回调 server 已在 127.0.0.1:${port} 监听)\n`);
    });

    server.on('error', (err) => {
      clearTimeout(timeout);
      reject(new Error(`启动回调 server 失败：${err.message}`));
    });
  });
}

async function getAppAccessToken(appId, appSecret) {
  const res = await fetch(`${FEISHU_BASE}/auth/v3/app_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  if (j.code !== 0) throw new Error(`app_access_token 失败：code=${j.code} msg=${j.msg}`);
  return j.app_access_token;
}

async function exchangeCode(appToken, code, redirectUri) {
  const res = await fetch(`${FEISHU_BASE}/authen/v1/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ grant_type: 'authorization_code', code }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  if (j.code !== 0) throw new Error(`access_token 失败：code=${j.code} msg=${j.msg}`);
  const d = j.data;
  const now = Date.now();
  return {
    user_access_token: d.access_token,
    refresh_token: d.refresh_token,
    expires_at: now + (d.expires_in || 7200) * 1000,
    refresh_expires_at: now + (d.refresh_expires_in || 30 * 24 * 3600) * 1000,
    open_id: d.open_id,
    union_id: d.union_id,
    name: d.name,
    avatar_url: d.avatar_url,
    granted_at: new Date().toISOString(),
  };
}

function openUrl(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

main().catch((err) => {
  console.error('\n× 失败：', err.message);
  process.exit(1);
});
