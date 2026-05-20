# Claudio · 个人 AI 电台 · 初版实现说明书

> 一个跑在本地的"会读懂你"的 AI DJ：理解你的听歌习惯，结合天气/日程/时辰，
> 规划一段属于此刻的电台流，像真正的电台 DJ 一样开口讲话、放歌、过场。
>
> 形态：**PWA（前端） + 本地 Node.js 服务（后端）+ 豆包 API（大脑，火山方舟 ARK）**
>
> 本文档是给 AI coding agent 看的"施工图"。先建骨架，再灌内容。

---

## 0. 一句话产品定义

**Claudio = "你的耳机里住着一位认识你的电台 DJ"。**

它不是播放器、不是推荐算法、不是语音助手 —— 它是一个**会主动规划一整段时间**的电台节目编排者。

差异点（写给自己看，避免做着做着跑偏）：

- 不是"按下播放键才开始"——它有**节律调度**，到了点会自己生成一段节目。
- 不是"一首一首推歌"——它生成**一段 plan（say + play[] + segue）**。
- 不是"对话式 chatbot"——它**输出可执行结构**，前端负责播。
- 不是"通用助手"——只服务一件事：**让此刻有合适的声音**。

---

## 1. 核心用户故事（MVP 圈定范围）

### P0 必须有

1. **早 7:00**：Claudio 根据今天天气 + 飞书日程 + 我的 taste，生成一份"今日节目单"。
2. **早 9:00**：自动开播第一段（开场白 + 3 首歌 + 过场词），通过 PWA 出声。
3. **任意时刻**：我能打开 PWA 看到 **Now Playing**、节目单、和它"为什么放这首"。
4. **聊天介入**：我能用文字告诉它"换点安静的"、"跳过这首"、"放点周杰伦"，它当场调整 plan。
5. **持久化**：重启服务后，历史对话/已播曲目/今日 plan 还在。

### P1 加分项（先留接口，后实现）

- 小时情绪检查（每整点判断要不要切风格）。
- 用户语料编辑界面（直接在 PWA 编辑 `taste.md`）。

### P2 远期

- 多用户/多人格 DJ。
- 离线缓存（sw + prefetch 10s）做到无网也能听一段。
- 自动学习：从我"跳过/循环"的行为反写 `taste.md`。
- UPnP 推到客厅 Naim 等家庭音响（MVP 阶段直接走浏览器 `<audio>` 出声）。

> **MVP 不做**：登录系统、付费、社交、跨设备同步、原创音乐生成。

---

## 2. 四层架构总览（对应你截图）

```
┌─────────────────────────────────────────────────┐
│  L1 外部上下文：用户语料 / 大脑 / 音乐源 / 声音&IO   │
├─────────────────────────────────────────────────┤
│  L2 本地大脑：router · context · claude · scheduler │
│              · tts · state                       │
├─────────────────────────────────────────────────┤
│  L3 运行时聚合：6 片提示词 → model → 4 字段输出      │
├─────────────────────────────────────────────────┤
│  L4 交互表层：PWA + HTTP/WS 6 条契约              │
└─────────────────────────────────────────────────┘
```

每层职责严格不串：上层只调下层的稳定接口，下层不知道上层是谁。

---

## 3. 目录结构（建议 agent 直接照建）

```
claudio/
├── server/                    # L2 本地大脑（Node.js, ESM）
│   ├── index.js               # 启动入口，挂载 HTTP+WS
│   ├── router.js              # 意图分流
│   ├── context.js             # 6 片提示词组装 + chokidar 监听 user/*.md 热更新
│   ├── brain-responses.js     # 豆包 API 适配器（Responses API）
│   ├── scheduler.js           # 节律调度（cron-like）
│   ├── tts.js                 # Fish Audio 管线
│   ├── state.db.js            # SQLite 持久层
│   ├── adapters/
│   │   ├── ncm.js             # 网易云
│   │   ├── weather.js         # OpenWeather
│   │   └── feishu.js          # 飞书日历（个人版）
│   └── prompts/
│       └── dj-persona.md      # 系统提示词（DJ 人格）
├── user/                      # L1 用户语料（手写/可编辑）
│   ├── taste.md               # 我喜欢什么（先由 LLM 基于 ncm 数据起草，人工再改）
│   ├── routines.md            # 我的日常节律
│   ├── playlists.json         # 偏好歌单种子
│   ├── mood-rules.md          # 不同心情对应的音乐规则
│   └── raw/                   # tools/dump-ncm.mjs 的产出落在这里
│       ├── ncm-dump.json
│       └── ncm-summary.md
├── tools/
│   └── dump-ncm.mjs           # 从网易云抓品味原料的 demo 脚本
├── cache/
│   └── tts/                   # *.mp3 缓存，按 hash 命名
├── data/
│   └── state.sqlite           # messages·plays·plan·prefs
├── pwa/                       # L4 前端
│   ├── public/
│   ├── src/
│   │   ├── views/
│   │   │   ├── Player.jsx
│   │   │   ├── Profile.jsx
│   │   │   └── Settings.jsx
│   │   ├── ws.js              # WS 流连接
│   │   └── api.js             # REST 调用
│   └── manifest.webmanifest
├── docs/
│   └── SPEC.md                # 本文档
├── .env.example               # ARK_API_KEY / FISH_API_KEY / OWM_KEY / FEISHU_TOKEN
├── package.json
└── README.md
```

> 单仓库 / 单进程 / 无微服务。整个项目目标是 **一台机器、一个 `npm start` 启起来**。

---

## 4. 数据契约（前后端的"6 条线"）

| # | 方法 | 路径 | 用途 | 返回 |
|---|------|------|------|------|
| 1 | POST | `/api/chat` | 用户文字介入 | `{ say, play?[], reason }` |
| 2 | GET  | `/api/now` | 当前播放态 | `{ track, position, segue, sayUrl }` |
| 3 | GET  | `/api/next` | 取下一首 | `{ track, sayUrl? }` |
| 4 | GET  | `/api/taste` | 用户语料快照 | `{ taste, routines, playlists }` |
| 5 | GET  | `/api/plan/today` | 今日节目单 | `{ blocks: [...] }` |
| 6 | WS   | `/stream` | 推送 now-playing / DJ 说话 | event 流 |

**模型输出协议（强约束，豆包用 `response_format: {"type":"json_object"}` 强制）**：

```json
{
  "say": "早，今天上海有雨，给你点暖一点的爵士开个场。",
  "play": [
    { "query": "Bill Evans Peace Piece", "reason": "雨天 / 慢" },
    { "query": "周杰伦 蒲公英的约定", "reason": "你昨晚循环了 3 次" }
  ],
  "segue": "听完这两首我们聊聊接下来该清醒一点的事。",
  "reason": "天气阴雨 + 9 点准备进入工作 → 慢 → 渐快"
}
```

> 这是**整个系统的总线协议**。大脑输出永远是这 4 个字段，前端永远只消费这 4 个字段。任何新功能先问："能不能塞进这 4 个字段？"

---

## 5. L3 运行时：6 片提示词怎么粘

每一次触发（聊天 / 调度 / 跳曲），`context.js` 把这 6 片拼成 instructions+input 喂给 `brain-responses.js`：

| 片 | 来源 | 体积上限 | 备注 |
|----|------|---------|------|
| ① 系统提示词 | `prompts/dj-persona.md` | ~1k token | 几乎不变 |
| ② 用户语料 | `user/*.md` | ~2k | 启动时全量加载 |
| ③ 环境注入 | weather + calendar + now | ~300 | 现拉，缓存 5 min |
| ④ 已检索记忆 | `state.db` 最近 N 条 plays/messages | ~1k | 滚动窗口 |
| ⑤ 当前输入 | 用户消息 / 工具结果 | ~500 | 本次请求 |
| ⑥ 执行轨迹 | scheduler 触发原因 / webhook | ~200 | 让模型知道"为何此刻被叫起来" |

> Token 预算总控制在 **5k 输入以内**，留足输出空间。豆包走 OpenAI 兼容协议，传 `response_format: {"type":"json_object"}` 直接拿结构化结果。

---

## 6. 关键模块的"必须做"与"暂不做"

### `router.js`
- ✅ 三路分流：`/play 周杰伦` 直连 ncm；空格分割的关键词走 ncm 搜索；其他走 claude。
- ❌ 暂不做意图分类模型，关键词规则就够。

### `brain-responses.js`（豆包适配器 · Responses API）
- ✅ `POST https://ark.cn-beijing.volces.com/api/v3/responses`，header `Authorization: Bearer $ARK_API_KEY`。
- ✅ 请求体：`{ model, instructions, input, text.format={type:"json_object"}, thinking, caching, previous_response_id }`。
  - `model` 用环境变量 `ARK_MODEL`（一个具体的 endpoint id 或模型名，例如 `doubao-seed-1-8`，由你在火山方舟控制台开通后填入）。
  - `previous_response_id` 自动接续多轮链；首轮不带，下一轮起用上一轮的 response_id。
- ✅ 90s 超时（`ARK_TIMEOUT_MS` 可调）；失败/超时回落固定脚本（"接着放下一首"），不弹错。
- ✅ 校验返回 JSON 必须含 `say` + `play[]` 字段，缺字段算失败走兜底。
- ❌ 不做流式（先一次性拿完整 JSON，简单可靠）。

### `lib/brain-utils.js`（共享工具层）
- ✅ JSON 抠取（`extractJson`）/ shape 校验 / `play[]` 字段漂移 normalize / `say` 文本救场 / fallback 响应。被 `brain-responses.js` 复用。

### `tts.js`
- ✅ 输入 `say` 字符串，sha256 → `cache/tts/<hash>.mp3` → 返回 `/tts/<hash>.mp3`。
- ✅ 命中缓存直接复用，没命中走 Fish Audio。
- ❌ 不做语速/音色动态切换，先用一个固定声线。

### `scheduler.js`
- ✅ 三个固定钩子：07:00 规划、09:00 开播、每小时情绪 check。
- ✅ 飞书日历上有"会议"事件时，自动让 plan 让位（推迟/降到 ambient）。
- ❌ 不做用户自定义 cron UI。

### `state.db.js`
- ✅ SQLite + better-sqlite3，4 张表：`messages`、`plays`、`plan`、`prefs`。
- ✅ 写都过这一层，方便后期审计。
- ❌ 不做 ORM，手写 SQL 即可。

### PWA
- ✅ 单页 + 三视图（Player / Profile / Settings）。
- ✅ **单一 `<audio>` 元素**全局复用，避免多实例打架。
- ✅ WS 收到 `now-playing` 事件就切源；收到 `say` 事件先播 TTS 再继续。
- ❌ 不做原生壳（Tauri/Electron），就是浏览器装 PWA。

---

## 7. 关键决策（已拍板）

| # | 议题 | 决策 |
|---|------|------|
| A | 大脑用什么 | **豆包（火山方舟 ARK API）**。模块名 `brain-responses.js`，走 Responses API（`/api/v3/responses` + `previous_response_id`）。环境变量：`ARK_API_KEY` + `ARK_MODEL`。失败 90s 超时 + 兜底文案。 |
| B | 是否本地缓存音频 | **不缓存**，每次现取网易云直链。直链失效时让大脑重新解析或跳下一首。 |
| C | TTS 与音乐的混音 | DJ 说话期间音乐**线性淡到 -20dB**（300ms），TTS 结束后**线性恢复到 0dB**（800ms）。在 PWA 端用 WebAudio `GainNode` 实现。 |
| D | 形态 | **PWA**。设计目标：工作时优雅地停在屏幕一角，不抢注意力。 |
| E | 用户语料编辑 | 直接编辑 `user/*.md`；服务端用 `chokidar` 监听变化，**热更新内存里的 context 切片**，无需重启。 |
| F | 飞书账号 | **个人版**。MVP 阶段允许手动从浏览器/开放平台拿一次 access_token 塞进 `.env`（`FEISHU_TOKEN`），过期再手动换；自动刷新留 P1。 |
| G | 声音输出 | **MVP 走浏览器 `<audio>`**，不接 UPnP。`adapters/upnp.js` 不建。 |

> 这张表是 spec 落地的"宪法"，后续任何与之冲突的实现都要回头改这张表。

---

## 8. 给 agent 的实施步骤（顺序很重要）

> **每一步结束都要能跑、能验证。** 不要一口气把六层全打地基再起墙。

**Step 1 · 骨架可见**（半天）✅ _2026-04-27_
- 起 `server/index.js`（Node 内置 http） + `server/router.js`，托管 `pwa/`。
- `/api/chat` 接收 `{message?, trigger?, env?}`，串 brain → ncm.resolve → 返回 `{say, tracks[]}`。
- `/api/audio?id=...` 流式代理 NCM 直链（带 Range 透传，能 seek）。
- `pwa/index.html` 单文件最小播放器：DJ 气泡 + 当前曲目 + 队列 + 输入框；TTS 用浏览器 `speechSynthesis` 顶替 Fish Audio；DJ 说话时 audio ducking 到 25%。
- ✅ 验收：`npm run dev` → 打开 http://127.0.0.1:8787 → 点"开始今天的节目" → 听到 DJ 开口 → 第一首自动响。

**Step 2 · 接通 ncm**（半天）✅ _2026-04-27_
- `server/lib/weapi.js`：网易云 weapi 加密 + http 通用层（dump-ncm 与 server 共享）。
- `server/adapters/ncm.js`：`search() / songUrl() / resolve()`，cookie 自动从 `data/ncm-cookie.json` 或环境变量 `NCM_COOKIE` 加载。
- `tools/test-resolve.mjs`：端到端冒烟（脑→搜→直链）。
- ✅ 验收：豆包给出的 query 命中率 100%，全部能拿到 320kbps mp3 直链。
- ⚠ 已知问题：`/cloudsearch/get/web` 在未登录态被反爬挡，已改用 `/cloudsearch/pc`；搜索 ranking 偶尔被专辑名干扰（如"爱，教会我 方大同"被《爱，教会我们的事》专辑里别人的歌截胡）。**TODO**：当 `matched.artists` 与 query 里的 artist hint 不匹配时，自动轮 `alternatives`。

**Step 3 · 接通豆包**（一天）✅ _2026-04-27_
- `server/brain-responses.js` 调豆包 Responses API，`text.format: {type:"json_object"}`，吃 prompt 吐 4 字段 JSON；超时 90s + 兜底。
- `server/context.js` 用 ①②③⑤⑥ 五片提示词（① persona / ② taste / ③ env / ⑤ user input / ⑥ trigger）；④ retrieved memory 留到 Step 6。
- `tools/test-responses.mjs` + `tools/test-resolve.mjs` 提供两层测试。
- ✅ 验收："放点上班前的安静的" → 6.1s 出稿 → 2 首华语男声抒情，全部可播。

**Step 4 · 接通 TTS**（半天）
- Fish Audio 集成 + 缓存。
- DJ 的 `say` 字段会出声。
- ✅ 验收：开口说话 → 放歌 → 过场词，三段无缝。

**Step 5 · 接通天气 + 飞书**（一天）
- 加上③环境注入。
- DJ 的开场白会提天气和日程。
- ✅ 验收：早上听到"今天有雨 + 你 10 点有会"。

**Step 6 · 接通 scheduler + state.db**（一天）
- 7:00 规划 / 9:00 开播自动跑起来。
- plays/messages 持久化，重启后历史还在。
- ✅ 验收：放着不管，第二天早上自动开播。

**Step 7 · WS + 三视图打磨**（一到两天）
- WS 流式更新 now-playing。
- Player/Profile/Settings 完整可用。
- ✅ 验收：手机锁屏控件能看到当前曲目。

> **Step 1-3 出来就是个能玩的玩具，建议先在那停一停**，让它陪你听几天，再决定 4-7 的细节。Vibe coding 最忌一口气铺开。

---

## 9. 美学/调性约束（写给后端工程师也写给 agent）

- DJ 人格：**克制、有阅读量、不过度热情**。不说"宝子""家人们"。
- 输出节奏：每段开口 ≤ 30 秒，过场词 ≤ 15 秒。
- 不解释技术：DJ 永远不说"我调用了 API"——它就是个 DJ。
- 不强行解释为什么放这首：有就说，没就直接放，留白也是品味。
- PWA UI：黑底、单色高亮、字大、信息密度低、当前曲目占据视觉中心。

---

## 10. PM 私货（决策口径）

1. **先做"它能在 9 点准时开口"，再做其他一切。** 这一刻的体验如果成立，整个产品就成立了。
2. **`taste.md` 是这个产品的灵魂文件。** 把它当成你给 DJ 写的一封长信去打磨，比写代码重要。
3. **不要做发现页/推荐页/排行榜。** 那是网易云的事，不是 Claudio 的事。它只解决"此刻"。
4. **失败要安静**。豆包挂了、网断了、TTS 超时了——播下一首就行，别弹错误。

---

## 11. 前置数据准备 · 网易云品味导出（写 `taste.md` 之前先做这步）

`taste.md` 不要凭空写。流程是：**用真实数据当草稿原料 → 让 LLM 帮你提炼 → 你再人工精修**。

### 11.1 总体流程

```
[网易云 App 扫码登录]
        │
        ▼
tools/dump-ncm.mjs   ──►  user/raw/ncm-dump.json     (机器读)
                     ──►  user/raw/ncm-summary.md    (人 / LLM 读)
        │
        ▼
[把 ncm-summary.md 喂给文字模型]
"基于以下数据，帮我写一份 user/taste.md，
 描述我的音乐品味、常听场景、明确不喜欢什么"
        │
        ▼
user/taste.md  (草稿)  ──►  你人工精修  ──►  最终版
```

### 11.2 前置依赖

只需要一个：**Node.js ≥ 18**（用了内置 `fetch` / `crypto` / BigInt）。

> 早期方案是依赖社区项目 NeteaseCloudMusicApi（Binaryify），但该仓库 2023 年因版权问题删库不再维护。
> 现版本 `tools/dump-ncm.mjs` **直接调用网易云官方 weapi 接口**（PC 客户端 / 网页版用的是同一套），加密协议（AES-CBC + RSA）内联在脚本内，无需任何第三方服务。

### 11.3 跑法

```bash
cd d:\study\dj
node tools/dump-ncm.mjs
# 跟着终端提示扫码（用网易云手机 App 扫一扫）
# 产出：
#   user/raw/ncm-dump.json
#   user/raw/ncm-summary.md
```

如果你已经从浏览器拿到了网易云的 cookie，也可以跳过扫码：

```powershell
$env:NCM_COOKIE = "MUSIC_U=xxx; __csrf=yyy"
node tools/dump-ncm.mjs
```

### 11.4 抓什么字段（**完整版**，不再做"前 N"截断）

| 字段 | weapi 路径 | 抓多少 | 用途 |
|------|-----------|--------|------|
| 用户基础信息 | `/w/nuser/account/get` | – | 拿 uid |
| 我的歌单 | `/user/playlist` | **全部**（limit=100 分页直到 `more=false`），**再过滤 `creator.userId === uid` 只保留自建** | 看你建了什么主题 |
| 每个自建歌单的曲目 | `/v6/playlist/detail` | **每个歌单的全部曲目**（n=100000） | 看每个主题里的具体歌 |
| 听歌排行 · 最近一周 | `/v1/play/record` (type=1) | 接口返回多少给多少（一般 ~100） | **品味的最强信号**：高频听 = 真喜欢 |
| 听歌排行 · 全部时间 | `/v1/play/record` (type=0) | 接口返回多少给多少 | 长期偏好 |
| "我喜欢的音乐" id 列表 | `/song/like/get` | 全部 | 主动收藏过的歌 |
| ↑ 展开成歌曲明细 | `/v3/song/detail` | 全部（500 条/批） | 给 LLM 喂可读的"红心"列表 |
| 关注的歌手 | `/artist/sublist` | **全部**（limit=100 分页） | 风格倾向 |

> 旧版本对每一项都做了 30 / 10 / 50 之类的硬截断，结果 `taste.md` 起草时会丢真实的"长尾品味"。现在脚本一次跑完整套。
>
> **为什么过滤掉收藏的别人的歌单**：收藏只是"我借了别人的歌单来听"，不等于"这套主题代表我的品味"。在 `taste.md` 阶段把它们当"我的"信号去推会污染画像，所以在 dump 阶段就过滤掉，json/markdown 里只留自建歌单。

> **隐私提醒**：`ncm-dump.json` 里有 cookie 和你的歌单数据，**不要提交到任何 git 仓库**。`.gitignore` 里要把 `user/raw/` 排除掉。

### 11.5 把数据喂给 LLM 时的提示词模板

下面这段你可以原样发给豆包/Claude/ChatGPT，配上 `ncm-summary.md` 的内容：

```
我是一个想做"个人 AI DJ 电台"的用户。下面这份 markdown 是我从网易云
导出的真实听歌数据快照。请你基于这些数据，帮我起草一份 user/taste.md，
要求：

1. 用第一人称写，像是我在告诉一位未来要给我做电台的 DJ。
2. 描述我的音乐品味（流派、年代、语种、情绪）。
3. 列出 3-5 个我反复听的"代表艺人"或"代表作品"。
4. 列出 2-3 个典型场景（什么时候听什么风格）。
5. 明确说出"我不喜欢什么 / 不希望 DJ 给我推什么"。
6. 篇幅控制在 600-900 字，不要堆数据，要有审美判断。

不要罗列歌曲清单，要给出我"作为听众的人格"。

[此处粘贴 ncm-summary.md 的全文]
```

LLM 给的草稿不会一次到位——**预期你要至少手改两轮**。第一轮删掉它瞎编的部分，第二轮加进它没看到的你（比如线下场景、看现场的偏好、对人声/编曲的偏好等）。

