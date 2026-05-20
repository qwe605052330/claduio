# Claudio

> 你的耳机里住着一位认识你的电台 DJ。

Claudio 是一个**私人 AI 电台 DJ**——不是一个播放器、不是推荐算法、不是语音助手，而是一个会主动规划一整天声音流的电台节目编排者。它根据你的音乐品味、天气、日程、时段情绪，自动编排节目单，用自然语音串场报幕，让你像听广播一样听音乐。

## 截图

<!-- TODO: 添加截图 -->


## 特性

- 🎙️ **AI 电台 DJ** — 豆包大模型驱动的电台主持人，会说话、会选歌、会过场
- 📋 **智能节目单** — 根据品味/天气/日程/时段自动编排，每天不重样
- 🎵 **网易云曲库** — 接入网易云音乐，支持搜索/推荐/相似歌曲/歌词/热评
- 🔊 **语音合成** — 豆包 TTS 语音串场，WS 优先/HTTP 降级/浏览器兜底三层保障
- 🌅 **沉浸式开场** — 极光 + 流星雨 + 像素字开场动画
- 📱 **PWA 安装** — 可安装到桌面/主屏幕，独立窗口运行
- 🎨 **音乐驱动视觉** — Three.js 极光 + 流星点阵，频谱实时驱动
- 🗓️ **飞书日历** — 接入今日日程，DJ 会据此调整节目
- 🌤️ **天气感知** — 自动获取天气，融入开场白和选曲
- 💬 **随时介入** — 聊天求歌/聊天闲聊，DJ 实时响应调整
- ⌨️ **键盘快捷键** — Space 播放/暂停，方向键切歌

## 架构概览

```
┌─────────────────────────────────────────────────────┐
│  PWA (React + Vite + TypeScript + Zustand + Three.js) │
│  ┌─────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐ │
│  │Session  │ │NowPlaying│ │ChatRoom  │ │UpNextList│ │
│  │Starter  │ │  Card    │ │          │ │          │ │
│  └─────────┘ └──────────┘ └──────────┘ └──────────┘ │
└─────────────────────┬───────────────────────────────┘
                      │ HTTP API
┌─────────────────────▼───────────────────────────────┐
│  Node.js Server (纯 http 模块，零框架)                │
│  ┌────────┐ ┌─────────┐ ┌──────────┐ ┌───────────┐ │
│  │ Router │ │  Brain  │ │Scheduler │ │  Doubao   │ │
│  │ 14 API │ │Responses│ │ 节目单    │ │   TTS     │ │
│  └────────┘ └─────────┘ └──────────┘ └───────────┘ │
│  ┌────────┐ ┌─────────┐ ┌──────────┐ ┌───────────┐ │
│  │Context │ │ NCM     │ │ Weather  │ │  Feishu   │ │
│  │ Prompt │ │ Adapter │ │ Adapter  │ │  Calendar │ │
│  └────────┘ └─────────┘ └──────────┘ └───────────┘ │
└─────────────────────┬───────────────────────────────┘
                      │
┌─────────────────────▼───────────────────────────────┐
│  External APIs                                       │
│  火山方舟 ARK · 网易云音乐 · 豆包 TTS · OpenWeatherMap │
└─────────────────────────────────────────────────────┘
```

**总线协议**：Brain 永远输出 `{ say, play[], segue, reason }`，前端永远只消费这 4 个字段。

## 技术栈

| 层  | 技术                                              |
| -- | ----------------------------------------------- |
| 前端 | React 18, TypeScript, Zustand, Three.js, Vite 5 |
| 后端 | Node.js (ESM, ≥20.6), 纯 `http` 模块               |
| AI | 火山方舟 ARK（豆包系列模型）, Responses API + Context Cache |
| 音乐 | 网易云音乐（weapi 加密协议）                               |
| 语音 | 豆包大模型 TTS（WS + HTTP + 浏览器降级）                    |
| 数据 | 飞书日历 + OpenWeatherMap + IP 定位                   |
| 部署 | PWA（vite-plugin-pwa + Workbox）                  |

## 快速开始

### 前置条件

- Node.js ≥ 20.6
- 火山方舟 ARK API Key（[获取地址](https://console.volcengine.com/ark)）
- （可选）网易云音乐 Cookie、豆包 TTS 凭证、OpenWeatherMap Key、飞书应用

### 安装

```bash
git clone <repo-url> && cd dj
npm install
```

### 配置

```bash
cp .env.example .env
```

编辑 `.env`，**必填项**：

```env
ARK_API_KEY=your-ark-api-key
ARK_MODEL=doubao-seed-1-8-251228
```

其他配置项见 [.env.example](.env.example) 中的注释。

### 启动开发

```bash
npm run dev
```

浏览器打开 `http://localhost:5173`。

### 生产构建

```bash
npm run build
npm start
```

构建产物输出到 `pwa/dist/`，由服务端静态托管。

### CLI

```bash
# Claudio 主命令
claudio start    # 体检 → 生成节目单 → 起 server
claudio start --regen  # 强制重新生成今日节目单（清空聊天/进度/TTS 缓存）
claudio stop     # 优雅关 → 强杀
claudio restart  # stop + start
claudio status   # 只跑体检（不起 server）
claudio --help / -h        # 帮助
claudio --version / -v     # 版本号

# 开发模式（server + web 热更新）
npm run dev              # concurrently 起 server:watch + vite

# 生产
npm run build            # tsc + vite build
```

## 项目结构

```
├── server/                    # 后端
│   ├── index.js               # HTTP 入口 + startServer()
│   ├── router.js              # 14 个 API 端点
│   ├── preflight.js           # 启动体检（10 项）
│   ├── context.js             # 6 片 Prompt 组装 + mtime 热更新
│   ├── brain-responses.js     # 主对话脑（Responses API + 多轮链）
│   ├── scheduler.js           # 节目单骨架生成
│   ├── scheduler-tracks.js    # 详细节目单（LLM 选曲 + NCM 搜索）
│   ├── segue.js               # 段过场口播（≤30 字）
│   ├── slot-open.js           # 段开场长稿（80~140 字）
│   ├── track-intro.js         # 歌曲报幕（50~100 字）
│   ├── adapters/              # 外部服务适配器
│   │   ├── ncm.js             # 网易云音乐（13 个接口）
│   │   ├── weather.js         # OpenWeatherMap
│   │   ├── feishu.js          # 飞书日历 OAuth
│   │   └── geo.js             # IP 定位（4 级 fallback）
│   ├── lib/                   # 共享工具
│   │   ├── brain-utils.js     # JSON 兜底 / shape 校验
│   │   ├── ark-context.js     # Context Cache 管理
│   │   ├── responses-session.js # 多轮会话链
│   │   ├── trigger.js         # 触发器精炼（闲聊路由优化）
│   │   ├── chat-transcript.js # 每日聊天记录持久化
│   │   ├── doubao-tts.js      # 豆包 TTS（WS + HTTP）
│   │   ├── tts-cache.js       # TTS 音频按日缓存
│   │   └── weapi.js           # 网易云 weapi 加密
│   └── prompts/
│       └── dj-persona.md      # DJ 人格 system prompt
├── web/src/                   # 前端
│   ├── App.tsx                # 主应用组件
│   ├── store.ts               # Zustand store（双队列模型）
│   ├── components/
│   │   ├── BackgroundScene/   # Three.js 3D 背景（frosted + terrain shader）
│   │   ├── ChatRoom/          # 聊天室（气泡 + 作曲家 + 点歌）
│   │   ├── ClaudioNamecard/   # DJ 名片（3D voxel + tags）
│   │   ├── DjStatusBar/       # DJ 状态指示灯
│   │   ├── MeteorDotField/    # 流星点阵装饰
│   │   ├── NowPlayingCard/    # 正在播放卡片
│   │   ├── PixelText/         # 像素字体（5×7 点阵 SVG）
│   │   ├── RoomAurora/        # 房间极光背景
│   │   ├── ScheduleDrawer/    # 节目单侧边抽屉
│   │   ├── SessionStarter/    # 开播启动页（极光 + 流星 + 开场动画）
│   │   ├── UpNextList/        # 即将播放列表
│   │   └── VoiceAura/         # 语音波纹效果
│   ├── hooks/
│   │   ├── PlayerContext.tsx   # 音频播放器 Context
│   │   ├── usePlayer.ts       # 核心播放器 hook
│   │   ├── useSegueWatcher.ts # 跨段过场监听
│   │   ├── useTrackIntro.ts   # 歌曲报幕监听
│   │   ├── useMusicAnalyser.ts # 音乐频谱分析
│   │   ├── useTtsAnalyser.ts  # TTS 语音频谱分析
│   │   ├── useClock.ts        # 实时时钟
│   │   └── useKeyboardShortcuts.ts # 全局快捷键
│   ├── lib/
│   │   ├── api.ts             # API 调用层（12 个函数）
│   │   ├── types.ts           # 类型定义 + 工具函数
│   │   ├── tts.ts             # TTS（豆包优先 + 浏览器降级）
│   │   └── dateCN.ts          # 中国日工具
│   └── styles/
│       ├── tokens.css         # CSS 变量
│       ├── reset.css          # CSS reset
│       ├── fonts.css          # 字体
│       └── globals.css        # 全局样式
├── user/                      # 用户配置
│   ├── taste.md               # 音乐品味
│   ├── taste.md.example       # 品味配置模板
│   ├── preferences.md         # 节律偏好
│   ├── preferences.md.example # 偏好配置模板
│   └── raw/ncm-dump.json     # NCM 数据导出
├── pwa/                       # 生产构建产物（gitignored）
│   └── dist/                  # vite build 输出，由 server 静态托管
│       ├── index.html         # SPA 入口
│       ├── manifest.webmanifest # PWA manifest
│       ├── sw.js              # Service Worker（Workbox）
│       ├── assets/            # JS/CSS 产物（含 sourcemap）
│       ├── favicon.svg        # 站点图标
│       └── icon-*.png         # PWA 图标（192/512）
├── cache/                     # 运行时缓存（gitignored）
│   └── tts/                   # TTS 音频按日缓存
│       ├── YYYY-MM-DD.json    # 当日 hash→文件 索引
│       └── YYYY-MM-DD/*.mp3   # 当日生成的 TTS 音频片段
├── data/                      # 运行时数据（gitignored）
│   ├── schedule-*.json        # 每日节目单
│   ├── chat-*.json            # 每日聊天记录
│   ├── feishu-token.json      # 飞书 OAuth token
│   └── geo.json               # IP 定位缓存
├── tools/                     # 开发工具
│   ├── dump-ncm.mjs          # NCM 品味导出
│   ├── feishu-auth.mjs       # 飞书 OAuth 授权
│   ├── test-resolve.mjs      # 歌曲解析测试
│   ├── test-enrich.mjs       # 歌曲信息卡测试
│   ├── test-responses.mjs    # 主对话测试
│   ├── test-responses-chain.mjs # 多轮链测试
│   └── test-track-intro.mjs  # 歌曲报幕测试
├── docs/
│   ├── SPEC.md                # 初版实现说明书
│   └── UI-DESIGN.md           # UI 设计规范
├── .env.example               # 环境变量模板
├── vite.config.ts             # Vite + PWA 配置
└── package.json
```

## API 端点

| 方法         | 路径                            | 说明                                       |
| ---------- | ----------------------------- | ---------------------------------------- |
| `POST`     | `/api/chat`                   | 主对话入口 → `{say, tracks[], segue, reason}` |
| `GET`      | `/api/audio?id=xxx`           | 音频代理（NCM 直链 + Range seek）                |
| `GET`      | `/api/chat/transcript`        | 当日聊天记录                                   |
| `GET`      | `/api/schedule/today`         | 今日节目单                                    |
| `POST`     | `/api/schedule/segment?idx=N` | 单段重生成                                    |
| `GET/POST` | `/api/schedule/progress`      | 播放进度（重启恢复）                               |
| `POST`     | `/api/segue`                  | 段过场口播                                    |
| `POST`     | `/api/slot-open`              | 段开场长稿                                    |
| `POST`     | `/api/track-intro`            | 歌曲报幕                                     |
| `POST`     | `/api/enrich`                 | 歌曲信息卡预热                                  |
| `POST`     | `/api/tts`                    | 豆包 TTS（MP3）                              |
| `GET`      | `/api/feishu/callback`        | 飞书 OAuth 回调                              |
| `GET`      | `/api/health`                 | 健康检查                                     |
| `POST`     | `/api/_shutdown`              | 优雅退出（CLI 内部调用）                           |
| `POST`     | `/api/_reset_session`         | 主动断 Responses 多轮会话链                      |

## 前端状态模型

双队列架构：

```
mainQueue   + mainCursor    → 节目单歌（按段平铺）
scratchQueue + scratchCursor → 用户点播（闲聊求歌时入队）
playMode = 'main' | 'scratch' → 当前播放队列
```

流转规则：

- 默认跟随节目单（main）
- 用户点歌 → `pushScratch()` → 自动切 scratch
- scratch 播完 → 自动切回 main
- 上一首/下一首按钮：段内循环，不跨段

## 环境变量

| 分组      | 变量                      | 必填 | 说明                                               |
| ------- | ----------------------- | -- | ------------------------------------------------ |
| **ARK** | `ARK_API_KEY`           | ✅  | 火山方舟 API Key                                     |
| <br />  | `ARK_MODEL`             | ✅  | 模型名（默认 `doubao-seed-1-8-251228`）                 |
| <br />  | `ARK_BASE`              | ❌  | API Base URL                                     |
| <br />  | `ARK_TIMEOUT_MS`        | ❌  | 超时（默认 90000ms）                                   |
| <br />  | `ARK_MAX_OUTPUT_TOKENS` | ❌  | 输出上限（默认 2000）                                    |
| <br />  | `ARK_RESPONSES_CACHING` | ❌  | 前缀缓存开关（默认 1）                                     |
| <br />  | `ARK_THINKING_MODE`     | ❌  | 思考模式（auto/enabled/disabled）                      |
| **NCM** | `NCM_COOKIE`            | ❌  | 网易云 MUSIC\_U Cookie                              |
| **TTS** | `DOUBAO_TTS_APPID`      | ❌  | 豆包 TTS AppID（不配则浏览器降级）                           |
| <br />  | `DOUBAO_TTS_TOKEN`      | ❌  | 豆包 TTS Token                                     |
| <br />  | `DOUBAO_TTS_VOICE`      | ❌  | 声线（默认 `zh_female_meilinvyou_emo_v2_mars_bigtts`） |
| <br />  | `DOUBAO_TTS_EMOTION`    | ❌  | 情感（默认 `gentle`）                                  |
| **天气**  | `OWM_KEY`               | ❌  | OpenWeatherMap API Key                           |
| <br />  | `OWM_LAT/LON/CITY`      | ❌  | 固定坐标（默认上海）                                       |
| **飞书**  | `FEISHU_APP_ID`         | ❌  | 飞书应用 ID                                          |
| <br />  | `FEISHU_APP_SECRET`     | ❌  | 飞书应用 Secret                                      |

完整列表见 [.env.example](.env.example)。

## 开发工具

```bash

# 电台运行前授权------------------
# 从网易云导出品味数据（首次需扫码登录）
npm run dump-ncm
# 飞书 OAuth 授权（独立脚本，不依赖主 server）
npm run feishu-auth

# 测试tools------------------
# 测试歌曲解析
npm run test:resolve
npm run test:resolve:chat   # 闲聊场景
npm run test:resolve:night  # 深夜场景

# 测试歌曲信息卡
npm run test:enrich

# 测试主对话
npm run test:responses
npm run test:responses:open   # 晨间开场
npm run test:responses:plan   # 黎明规划
npm run test:responses:idle   # 纯闲聊
npm run test:responses:chain  # 多轮链
```

## 用户配置

### 音乐品味 — `user/taste.md`

定义你的音乐画像：我是谁、数据画像、三层底色、禁忌清单。DJ 会据此选曲。

### 节律偏好 — `user/preferences.md`

定义作息和习惯：起床时间、睡前窗口、锻炼时段、喊话偏好。

### NCM 数据 — `user/raw/ncm-dump.json`

通过 `npm run dump-ncm` 从网易云导出红心/歌单/关注歌手数据。

## 核心流程

```
1. claudio start
   → 启动体检（10 项检查）
   → 收集今日便条（天气/日程/品味/日推）
   → 生成节目单（骨架 + LLM 选曲 + NCM 搜索）
   → 起 HTTP server

2. 浏览器打开 PWA
   → 开场动画（极光 + 流星 + 像素字扫描）
   → 点击 START → 音频解锁 + TTS 预热
   → 加载节目单 → 按段播放

3. 播放过程
   → 跨段自动过场（/api/segue → TTS 串场词）
   → 段开场口播（/api/slot-open → 长稿播报）
   → 歌曲报幕（/api/track-intro → 歌曲解读）

4. 用户介入
   → 聊天/求歌 → trigger 精炼 → brain 输出 {say, play[]}
   → 点歌入 scratch 队列 → 自动切 scratch 播放
   → scratch 播完 → 自动回 main 继续
```

## License

Private