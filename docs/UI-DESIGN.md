# Claudio · UI 设计规范 v0

> 单页 Player，桌面浏览器与 PWA 独立窗口。
> 设计语言：**深夜电波 · 赛博绿松石**。
> 本文给 vibe-coding 写 React 组件的 agent 当施工依据 —— 它不是审美随笔，是**边界条件**。
> 任何与本文冲突的"设计灵感"一律以本文为准。

***

## 0. 一句话气质

> **像凌晨两点开机的老 hi-fi 面板，但跑在 2026 年的 OLED 上。**

具体感受：

- 黑得不刺眼，黑得有微微青调（像房间没关电源指示灯的那种黑）
- 一束**绿松石**信号光是整套界面里**唯一**的强调色
- 时间、DJ 名、状态灯都用**真实点阵字符**（不是像素感字体，是字符里**能数出每个点**）
- 切歌时背景的封面毛玻璃像窗帘那样**淡淡地换一次气**

绝对不是：

- 不是 DJ 软件的舞台灯效（不闪、不彩虹）
- 不是 Cyberpunk 2077（不堆扫描线、不堆故障美学）
- 不是 80s 复古 vaporwave（不要粉紫渐变）

***

## 1. 设计原则（按优先级排）

1. **先克制，再酷炫**
   - 永远先问"这个元素能不能去掉"。能去掉就去掉。
   - "酷炫"靠**少量恰当的动效 + 一个真正出彩的视觉细节**（点阵字、毛玻璃换气）撑起来，不靠堆装饰。
2. **像素的尺度感不能塌**
   - 真实点阵的字符必须**像素是像素**——浏览器缩放后**不要发糊**。
   - 渲染策略见 §8（PixelText 组件契约）。
3. **唯一强调色**
   - 整个界面只允许出现**一个**饱和色：绿松石。
   - 进度条、ON AIR 灯、聊天我方气泡、按钮 hover、所有强调全部用它。
   - 错误/警告也不要换红色——降低到一个暗琥珀（见 §2）。
4. **节奏感**
   - 顶部时钟必须**每秒**走一下（不是分钟）。
   - 频谱条、进度条、DJ speaking 灯必须有**自己的呼吸节律**，但**节律之间不要打架**。
   - 动效时长统一到 §7 的几个固定档位，不要每个组件自己一套数字。
5. **空隙比内容重要**
   - 模块之间的间距 ≥ 32px。卡片内边距 ≥ 20px。
   - 永远不要让"信息密度"压过"呼吸感"。

***

## 2. Design Tokens

> 实现：CSS 变量定义在 `:root`，组件层只引用变量，**禁止写死颜色/字号**。

### 2.1 颜色

```css
:root {
  /* 背景层（从最深到最浅）*/
  --bg-0: #0a0e0d;          /* body 背景，黑得带轻微青调 */
  --bg-1: #11161a;          /* 大区块（播放器卡片、聊天面板）*/
  --bg-2: #161c20;          /* 卡片内嵌入元素（如 chat bubble、queue item）*/

  /* 边线 */
  --line: #1f26297a;          /* 主边线 */
  --line-soft: #161b1d;     /* hairline，仅做分隔不强调 */

  /* 文字 */
  --ink-1: #e6ece8;         /* 主文 */
  --ink-2: #8a9794;         /* 次文（艺人名、副标） */
  --ink-3: #54605d;         /* 最弱文（时间戳、reason） */

  /* 强调（绿松石）*/
  --tq:        #5eead4;     /* 主强调 */
  --tq-bright: #99f6e4;     /* hover / 闪烁高点 */
  --tq-dim:    #2dd4bf;     /* 按下 / 进度填充 */
  --tq-glow:   rgba(94,234,212,0.45); /* 用于 box-shadow / text-shadow */

  /* 警告/错误：不要红色，用暗琥珀，与绿松石形成补色 */
  --warn: #f0b450;
}
```

> **禁止**：纯白 (#fff)、纯黑 (#000)、Tailwind 默认的 gray、红色错误色。

### 2.2 字体栈

```css
:root {
  --font-mono:
    "Berkeley Mono",          /* 首选，付费字体 */
    "JetBrains Mono",
    "IBM Plex Mono",
    "Cascadia Code",
    ui-monospace,
    Menlo, Consolas, monospace;

  --font-sans:
    "Inter",
    -apple-system, BlinkMacSystemFont,
    "Segoe UI Variable",
    "PingFang SC",            /* 苹方（macOS 中文）*/
    "Source Han Sans SC",     /* 思源黑（Linux/Windows）*/
    "Microsoft YaHei UI",
    system-ui, sans-serif;
}
```

**全局**：`body { font-family: var(--font-mono); }`

- 是的，Claudio 整套 UI **以 mono 字体为主**——这是它的"仪表盘感"来源。
- 中文混排时，Berkeley/JetBrains 自动 fallback 到苹方/思源黑。中文字符比例稍大（\~96%）以平衡西文字宽。

聊天气泡里的**用户消息**和**长段落 DJ 回复**用 `--font-sans`，避免大段中文用 mono 显得拥挤。点阵字符**完全独立**于字体栈，靠 `<svg>` 渲染（§8）。

### 2.3 字号 / 行高

| Token              | 值    | 用途                             |
| ------------------ | ---- | ------------------------------ |
| `--fs-pixel-clock` | 64px | 顶部时钟（其实是 SVG，定 viewBox 时按这个高度） |
| `--fs-pixel-name`  | 18px | DJ 名字（也走 SVG）                  |
| `--fs-display`     | 28px | 当前歌名                           |
| `--fs-h2`          | 16px | 区块标题（UP NEXT / CHAT）           |
| `--fs-body`        | 14px | 主要正文（艺人名、聊天文本）                 |
| `--fs-small`       | 12px | 时间戳、reason、状态文字                |
| `--fs-micro`       | 10px | 像素字辅助标签（如 `ON AIR`）            |

行高一律 1.45，除非是 mono 大字（1.2）。

### 2.4 间距

```css
--sp-1:  4px;
--sp-2:  8px;
--sp-3: 12px;
--sp-4: 16px;
--sp-6: 20px;
--sp-8: 32px;
--sp-12: 48px;
--sp-16: 64px;
```

模块之间至少 `--sp-8`，区块标题与内容之间 `--sp-4`，行高内文字之间 `--sp-2`。

### 2.5 圆角

| Token       | 值     | 用途                  |
| ----------- | ----- | ------------------- |
| `--r-sharp` | 0     | 像素显示屏的边框（不要给点阵元素圆角） |
| `--r-1`     | 4px   | 标签、按钮、queue item    |
| `--r-2`     | 10px  | 卡片                  |
| `--r-3`     | 16px  | 大面板（播放器、聊天）         |
| `--r-pill`  | 999px | 圆形按钮、状态灯外框          |

### 2.6 动效

```css
--ease-1: cubic-bezier(0.2, 0.8, 0.2, 1);   /* 标准平滑 */
--ease-stiff: cubic-bezier(0.4, 0, 0.2, 1); /* 按钮按下 */
--dur-fast: 120ms;
--dur-base: 240ms;
--dur-slow: 480ms;
--dur-stage: 800ms;   /* 切歌/换背景 */
```

***

## 3. 视觉灵感 & 反例

### 灵感（开发时可参考截图）

- **Apple Music · 黑胶模式**（沉浸式播放器，封面毛玻璃背景）
- **Linear · 深色设置面板**（黑底+单色强调的克制感）
- **Teenage Engineering OP-1 / OP-Z 屏幕**（点阵字、绿松石、信息排布逻辑）
- **航空航天控制台 / 老式磁带机液晶**（仪表盘信息密度的处理）
- **Spotify CarPlay**（大字 + 极简 + 高对比）

### 反例（**禁止**像这些）

- 任何 DJ 软件主界面（虚拟唱机/打碟）的舞台灯效
- 任何 fintech app 的 dashboard（条形图扎堆）
- Cyberpunk 滤镜：扫描线、霓虹光晕铺满、glitch 故障字
- iOS 系统毛玻璃过度（不要让背景闪闪发亮）
- shadcn/ui / Radix 的默认风格（不许出现 "outline ghost destructive primary" 这种千篇一律）

***

## 4. 页面布局 · 主网格

只考虑桌面（PWA 独立窗口、用户在副屏使用）：

- **设计基准宽度**：480px（窄）/ 720px（默认）/ 960px（宽）
- **窗口可拖动到 380px \~ 1200px 之间**仍然好看
- **不响应移动端**（媒体查询里 ≤ 480px 不必精修）

```
┌──────────────────────────────────── 720px ─┐
│                                              │  ← 32px 上空隙
│  ┌────────── 顶部 · DJ 状态台 ──────────┐    │
│  │                                       │    │
│  │  [Avatar]   C L A U D I O    ● ON AIR │    │  ← §5.1
│  │                                       │    │
│  │           ┌─────────────────┐         │    │
│  │           │   2 0 : 0 0     │         │    │  ← 大像素时钟
│  │           └─────────────────┘         │    │
│  │                                       │    │
│  │            Mon · 04 · 27              │    │
│  │                                       │    │
│  └───────────────────────────────────────┘    │
│                                              │  ← 32px 间距
│  ┌────────── 中部 · 播放器 ──────────────┐    │
│  │                                       │    │
│  │  特别的人                ⏮ ⏯ ⏭ ☰    │    │  ← §5.2
│  │  方大同                               │    │
│  │  ▬▬▬○▬▬▬▬▬▬▬▬▬▬   1:23 / 4:19      │    │
│  │                                       │    │
│  │  ─── UP NEXT ─────────────            │    │  ← §5.3 队列（可隐藏）
│  │  · 模特 — 李荣浩                       │    │
│  │  · 兜圈 — 林宥嘉                       │    │
│  │                                       │    │
│  └───────────────────────────────────────┘    │
│                                              │  ← 32px 间距
│  ┌────────── 底部 · 聊天室 ──────────────┐    │
│  │                                       │    │
│  │  ─── CHAT ────────────────            │    │  ← §5.4
│  │                                       │    │
│  │                       〈 你 〉午休了 │    │
│  │                                       │    │
│  │  〈 Claudio 〉嗯，那来段轻一点的。     │    │
│  │     ┌─────────────────────────┐       │    │  ← §5.5 卡片
│  │     │ 模特 · 李荣浩             │       │    │
│  │     │ 兜圈 · 林宥嘉             │       │    │
│  │     │ 那些花儿 · 朴树           │       │    │
│  │     └─────────────────────────┘       │    │
│  │                                       │    │
│  │  ┌─────────────────────────┐ [ ➤ ]   │    │  ← composer
│  │  │ 跟 DJ 说话…              │         │    │
│  │  └─────────────────────────┘         │    │
│  └───────────────────────────────────────┘    │
│                                              │  ← 32px 下空隙
└──────────────────────────────────────────────┘

  整页背景 = 当前曲目封面 → blur(60px) brightness(0.35) saturate(0.9)
```

整页**单列纵向滚动**，不分屏不分 tab。三块的纵向间距用 `--sp-8`。

***

## 5. 组件规范

### 5.1 顶部 · DJ 状态台 `<DjStatusBar />`

#### 视觉

```
┌──────────────────────────────────────────┐
│                                          │
│  ┌──┐                                    │
│  │AV│   C L A U D I O          ● ON AIR │
│  └──┘   (pixel)                  │       │
│                                  │       │
│           ┌─────────────────┐    │       │
│           │  2 0 : 0 0       │    │       │
│           │  (pixel)         │    │       │
│           └─────────────────┘    │       │
│                                  │       │
│            Mon · 04 · 27 (sans, 弱)      │
│                                          │
└──────────────────────────────────────────┘
```

#### 元素

- **Avatar**（左上）：48×48 圆形或圆角矩形（`--r-2`）。
  - MVP 阶段先放 placeholder：黑底 + 一个绿松石点阵的"C"。
  - 后续可换真实图（Claudio 的视觉化身）。
- **DJ Name**：`CLAUDIO`，大写，字间距宽（letter-spacing: 0.3em），用 `<PixelText>` 渲染。
  - 颜色：`--ink-1`（主白），不发光（光晕留给状态灯）
- **时钟**：HH:MM 格式，每秒抖动一下"冒号"做心跳（详见 §7）。
  - 用 `<PixelText size="clock">` 渲染。
  - 颜色 `--ink-1`。
  - **不**用绿松石——只在状态灯里用。
  - 时钟下方居中是日期，用 sans 字体，`--ink-3`，`--fs-small`。
- **状态灯**：`<StatusLamp state="..." />`
  - 一个 8px 圆点 + 文字标签（micro 字号，大写）。
  - 状态枚举：
    | state      | 文字       | 颜色         | 动效           |
    | ---------- | -------- | ---------- | ------------ |
    | `off`      | OFF AIR  | `--ink-3`  | 无            |
    | `live`     | ON AIR   | `--tq-dim` | 缓慢呼吸（2s 一周期） |
    | `speaking` | SPEAKING | `--tq`     | 快速脉冲（700ms）  |
    | `thinking` | THINKING | `--ink-2`  | 三点省略号"..."循环 |
    | `error`    | OFFLINE  | `--warn`   | 静止           |
- **整体布局**：avatar 与时钟竖直对齐到名字基线左侧，状态灯在右上角浮动。

#### 行为

- 时钟必须每秒重新渲染（不止分钟）
- 切换状态时，状态灯有 `--dur-base` 的颜色淡入

***

### 5.2 中部 · 当前播放器 `<NowPlayingCard />`

#### 视觉

```
┌──────────────────────────────────────────┐
│                                          │
│  特别的人                  ⏮  ⏯  ⏭  ☰  │
│  方大同                                  │
│                                          │
│  ▬▬▬▬▬▬○▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬           │
│  1:23                              4:19  │
│                                          │
└──────────────────────────────────────────┘
```

#### 元素

- **左侧**
  - 第一行：歌名，`--fs-display`（28px），mono，`--ink-1`
  - 第二行：艺人，`--fs-body`，mono，`--ink-2`
  - 文字过长时**单行截断 + ellipsis**，鼠标悬停显示完整 title 提示
- **右侧控制按钮组**（一组 4 个，水平等距 `--sp-4`）
  - `⏮` PrevTrack（队列首位时禁用）
  - `⏯` PlayPause（最大、主按钮）
  - `⏭` NextTrack
  - `☰` ToggleQueue（切换 §5.3 队列显隐）
    按钮规范：
  - 32×32，圆角 `--r-pill`
  - 默认：透明背景 + `--ink-2` icon
  - hover：`--bg-2` 背景 + `--tq` icon + 0.4 倍 `--tq-glow` shadow
  - active：`--tq-dim` icon
  - disabled：`--ink-3` icon，hover 不响应
- **进度条**
  - 高度 2px（hover 时变 4px）
  - 已播部分：`--tq-dim`，未播：`--line`
  - 拖头：3px×8px 的小矩形，`--tq-bright`
  - 时间标签：左 `currentTime`，右 `duration`，`--fs-small`，mono，`--ink-3`，**用 SVG 像素字渲染**才能与时钟视觉一致

#### 行为

- 进度条点击 / 拖动 = `audio.currentTime = ratio * duration`
- 切歌时（src 改变），整张卡片做一个 `--dur-stage` 的"刷新"过场：
  - 旧曲名向上推出 8px + 透明 → 0
  - 新曲名从下方推入 8px + 透明 → 1
  - 同时进度条快速回零

***

### 5.3 中部 · 队列 `<UpNextList />`

#### 视觉

```
─── UP NEXT ───────────────────  3

01  · 模特              李荣浩
02  · 兜圈              林宥嘉
03  · 那些花儿           朴树
```

#### 元素

- 标题行：`UP NEXT`（micro pixel）+ 一条贯穿的 hairline + 队列长度（micro pixel）
- 列表项：
  - 左侧序号：02 位数字，mono，`--ink-3`
  - 中部：歌名（`--ink-1`）— 艺人（`--ink-2`），同行
  - 右侧（hover 时显示）：✕ 移除按钮，颜色 `--ink-3` → hover `--warn`
- 失败/不可播的歌曲：整行 0.4 不透明度 + 文字加删除线，并用 micro 标签标注原因（如 `VIP 试听`）

#### 行为

- 默认展开。点 `☰` 按钮折叠，折叠时 `max-height: 0` + `--dur-base` ease 渐变
- 点列表项**直接跳到那一首**（更新 cursor + advance）
- ✕ 按钮把曲目从 store 中移除

***

### 5.4 底部 · 聊天室 `<ChatRoom />`

#### 视觉

```
─── CHAT ────────────────────────────

                            12:48
                〈你〉我午休了        ← 我方靠右
                需要点轻的 BGM

  〈Claudio〉  12:48
  嗯，给你来段慢的。              ← 对方靠左
  ┌─────────────────────────┐
  │ ▢ 模特 · 李荣浩           │
  │ ▢ 兜圈 · 林宥嘉           │
  │ ▢ 那些花儿 · 朴树         │
  └─────────────────────────┘
```

#### 消息气泡 `<ChatBubble />`

- **我方**（用户）：靠右，背景 `--tq` 5% 不透明叠层（即 `rgba(94,234,212,0.05)`）+ 1px `--tq-dim` 边线，文字 `--ink-1`
- **对方**（Claudio）：靠左，背景 `--bg-2`，文字 `--ink-1`
- 圆角 `--r-2`，padding `--sp-3 --sp-4`
- 最大宽度 70%
- 上方时间戳 `--fs-micro` `--ink-3`，气泡间距 `--sp-3`

#### 音乐卡片栈 `<TrackPicks />`

当 Claudio 的回复带 `play[]` 时，气泡**下方**额外渲染一个推荐曲目栈：

- 一组卡片，最多 5 张，纵向堆叠，间距 `--sp-2`
- 每张卡片：
  - 高度 44px，padding `--sp-2 --sp-3`，背景 `--bg-2`，圆角 `--r-1`
  - 左：一个 ▢ 占位图标（之后替换为 NCM 真实封面缩略图，16×16）
  - 中：歌名 `--ink-1` · 艺人 `--ink-2`，单行 ellipsis
  - 右（hover 时显示）：`▶ 播` 按钮（推到队首） + `+ 加` 按钮（追加队尾）
- 状态：
  - 默认 / hover: 边线 `--line` → `--tq-dim`
  - 已加入队列：左侧出现 `✓` 标记，按钮换成 `已加`

#### 行为

- 提交聊天 → 立即渲染我方气泡 → 显示一个"打字"占位 Claudio 气泡（三点动画）→ fetch /api/chat → 拿到回复后，原占位变成真气泡，下面挂卡片栈
- 卡片"▶ 播"按钮 = 把这首推到队列**最前**并立即切到它（中断当前曲目，DJ 不再说话直接放）
- 卡片"+ 加"按钮 = 追加到队列最后

***

### 5.5 输入框 · `<Composer />`

```
┌────────────────────────────────────┐ ▶
│ 跟 DJ 说话…                          │
└────────────────────────────────────┘
```

- 输入框：背景 `--bg-2`，1px `--line` 边线，圆角 `--r-2`，高度 44px，padding `--sp-3 --sp-4`，mono `--fs-body` `--ink-1`
- focus：边线 `--tq-dim`，外发光 4px `--tq-glow`
- 占位文：`--ink-3`，根据上下文换：
  - 默认：`跟 DJ 说话…`
  - 思考中：`Claudio 在选歌…`（变灰禁用）
  - 错误：`断网了，待会儿再聊…`
- 发送按钮：圆形 36px，`--tq-dim` 背景，深色三角 icon
- **快捷键**：Enter 发送，Shift+Enter 换行

***

### 5.6 浮层 · 节目骨架 `<TodaysProgram />` 【P1，先占位】

> 这是 SPEC P0 第 1 条"早 7:00 生成今日节目单"的可视化呈现。
> MVP v0 **不实现**，但要在顶部 `<DjStatusBar />` 留一个**未激活的入口**：DJ 名字右侧一个 `📋` 大小 14px 的图标（`--ink-3`），点击展开（v0 弹一个"敬请期待"的小提示，v1 才填内容）。

P1 实施时大致形态：从顶部下拉一条横向时间轴，标 7:00 / 9:00 / 12:00 / 14:00 / 18:00 等节点，每个节点是一段节目的概要（segue / 主题）。当前时刻有一个垂直绿松石游标。

***

## 6. 状态机视觉对照

### DJ 状态（影响 §5.1 灯 + 顶部细节）

| state      | 触发                | 灯            | 时钟           | 背景毛玻璃     |
| ---------- | ----------------- | ------------ | ------------ | --------- |
| `boot`     | 页面刚加载             | OFF AIR      | 静态           | 不渲染（纯黑）   |
| `thinking` | fetch /api/chat 中 | THINKING     | 冒号停止呼吸       | 已有的不变     |
| `speaking` | TTS 在念稿           | SPEAKING（脉冲） | 冒号脉冲与之同步     | 微微下沉一档亮度  |
| `live`     | 音频在播              | ON AIR       | 正常           | 当前封面 blur |
| `error`    | brain 失败 / 网络断    | OFFLINE      | 颜色变 `--warn` | 灰度化       |

### Audio 状态

| state     | 视觉                                   |
| --------- | ------------------------------------ |
| `idle`    | 进度条满 line 色，时间 0:00 / 0:00           |
| `loading` | 进度条整体闪烁（呼吸动画）                        |
| `playing` | 正常                                   |
| `paused`  | 进度条颜色降为 `--ink-3`，PlayPause icon 变 ▶ |
| `error`   | 进度条变 `--warn`，下方一行 micro 提示          |

***

## 7. 动效规范

> **少而准**。任何动效必须服务于一个具体的状态变化，不为动而动。

### 全局动效清单

| 动效                 | 时长            | ease       | 触发            |
| ------------------ | ------------- | ---------- | ------------- |
| 状态灯颜色切换            | `--dur-base`  | `--ease-1` | DJ state 变    |
| 状态灯脉冲（speaking）    | 700ms 循环      | linear     | speaking 期间   |
| 状态灯呼吸（live）        | 2000ms 循环     | `--ease-1` | live 期间       |
| 时钟冒号心跳             | 1000ms 循环     | step-end   | 时钟显示中始终运行     |
| 进度条数值更新            | linear        | linear     | timeupdate 事件 |
| 切歌过渡（卡片信息 + 背景毛玻璃） | `--dur-stage` | `--ease-1` | audio.src 变   |
| 队列展开/收起            | `--dur-base`  | `--ease-1` | 用户操作          |
| 按钮 hover           | `--dur-fast`  | `--ease-1` | hover         |
| 聊天气泡进入             | `--dur-base`  | `--ease-1` | 新消息           |
| 聊天"对方打字"占位         | 1200ms 循环     | linear     | thinking 期间   |
| Composer focus 外发光 | `--dur-fast`  | `--ease-1` | focus         |

### 不允许的动效

- 任何超过 `--dur-stage`（800ms）的动效
- 弹簧（spring）动画——此处不需要"活泼"
- 任何 transform: scale 大于 1.05 的"放大强调"
- 任何彩虹/渐变色相位移动

***

## 8. 像素文字（PixelText）渲染规范

> 这是整套 UI 最具识别性的元素，质量必须做对。

### 8.1 不允许使用"像素感字体"

不要用 VT323 / Press Start 2P / Pixelify Sans 这类 ttf 字体。它们在不同 DPI 下会反走样、抗锯齿、糊。

### 8.2 自己实现 `<PixelText>` 组件

每个字符是一个 5×7 或 7×9 的二维网格（0/1 矩阵），用 `<svg>` 中的 `<rect>` 或 `<circle>` 渲染每个亮点。

```ts
type PixelFont = Record<string, number[][]>; // 字符 → 行 → 列 0/1

interface PixelTextProps {
  text: string;
  size?: 'clock' | 'name' | 'micro' | 'small'; // 不同尺寸映射不同的"点像素"大小
  glow?: boolean;
  color?: string; // 默认 currentColor
  letterSpacing?: number; // 字符之间留几个像素
}
```

### 8.3 字符尺寸档位

| size    | 单点像素 | 字符宽×高         | 字符间空 | 用途                   |
| ------- | ---- | ------------- | ---- | -------------------- |
| `clock` | 8px  | 5×7 → 40×56px | 8px  | 顶部时钟 HH:MM           |
| `name`  | 3px  | 5×7 → 15×21px | 6px  | DJ 名字                |
| `small` | 2px  | 5×7 → 10×14px | 4px  | 时间标签（1:23 / 4:19）    |
| `micro` | 2px  | 3×5 → 6×10px  | 3px  | UP NEXT / ON AIR 等标签 |

### 8.4 必须支持的字符集

最小集：`0123456789:` （时钟）
扩展集：`A-Z` `a-z` `· · . ,` `/`（DJ 名字、状态标签、日期）

> 字符的 0/1 矩阵可以参考 IBM PC 8×8 ROM 字符集，或者直接借用 [Public Pixel](https://github.com/ggbot2/public-pixel) 等 CC0 字模。**不依赖运行时字体加载。**

### 8.5 glow 实现

```css
.pixel-text-glow rect {
  filter: drop-shadow(0 0 1px var(--tq-glow))
          drop-shadow(0 0 4px var(--tq-glow));
}
```

仅状态灯标签 + DJ name hover 时启用 glow，时钟**不开 glow**（保持静默仪表感）。

### 8.6 不要

- 不要在像素之间加圆角
- 不要给"未点亮的位置"加占位灰点（让暗的地方真的暗）
- 不要让点闪烁（除非是冒号心跳）

***

## 9. 封面毛玻璃背景

### 9.1 实现位置

整个 `<App>` 最底层一个固定定位的 `<div class="cover-backdrop">`，z-index: 0，body 实际内容 z-index: 1+。

### 9.2 视觉公式

```css
.cover-backdrop {
  position: fixed;
  inset: -10vw;                     /* 留出 blur 边缘 */
  background-image: var(--cover);
  background-size: cover;
  background-position: center;
  filter: blur(60px) brightness(0.35) saturate(0.9);
  opacity: 0.7;
  pointer-events: none;
  transition: opacity var(--dur-stage) var(--ease-1),
              filter var(--dur-stage) var(--ease-1);
}
```

### 9.3 切歌过渡（"换气"）

- 旧封面：`opacity: 0.7 → 0`，`filter blur(60px) → blur(80px)`
- 新封面：从 `opacity 0 / blur 80px` 过渡到目标值
- 过渡时长 `--dur-stage`（800ms），ease `--ease-1`

实现：用两层 backdrop（前后两张），淡入淡出。

### 9.4 防止"封面色把绿松石压住"

- brightness 永远不超过 0.4
- 如果某张封面非常艳丽（饱和度高），强制 saturate(0.7)
- 永远在 backdrop 之上覆盖一层 `rgba(10,14,13,0.45)` 的色调遮罩，保证黑底基色不变

### 9.5 数据来源

NCM 的 `al.picUrl` 拉真实封面。但浏览器跨域 + http 直链，需要 server 加一个代理：

- `GET /api/cover?id=<songId>` → server 取 `picUrl` → 转发图片字节
- 前端 `--cover: url(/api/cover?id=12345)`

> 这块暂未实现，列入下一轮 Step。MVP v0 可以先不显示封面背景，只保留纯黑底。

***

## 10. PWA 安装 / Splash

### Manifest 关键字段

```json
{
  "name": "Claudio",
  "short_name": "Claudio",
  "description": "你的私人 AI 电台",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#0a0e0d",
  "theme_color": "#0a0e0d",
  "icons": [...]
}
```

### Icon 风格

- 整套 icon 都是**深背景 + 绿松石"C"像素字符**
- 不要用渐变、不要立体感、不要拟物
- 提供 192/256/512/1024 几档，全部用 SVG 矢量化的点阵 C

### Splash（独立窗口启动时）

- 纯黑底
- 居中一个发光的绿松石"C"像素字符（128×128）
- 下方 micro pixel 字 `LOADING…`
- 加载完淡出 200ms

***

## 11. 反美学清单（NEVER）

写组件时**自检**：以下任何一条出现，等于设计返工。

1. ❌ 出现红色（错误请用 `--warn` 暗琥珀）
2. ❌ 出现蓝色 / 紫色 / 渐变色
3. ❌ 任何元素的 box-shadow 模糊半径 > 20px（绿松石 glow 除外，且仅限灯/输入框 focus）
4. ❌ 任何超过 16px 的圆角（除非 `--r-pill` 的圆按钮）
5. ❌ 字号超过 64px（时钟例外）
6. ❌ 同一屏幕上出现两种以上强调色
7. ❌ 用 emoji 代替图标（除非是状态标签里的 ● 圆点）
8. ❌ 用 Tailwind 的 utility 直接堆样式（必须走 CSS 文件 + 变量）
9. ❌ 默认浅色模式，或写"自动跟随系统"。Claudio **永远是深色**。
10. ❌ 任何"庆祝"动效（confetti / bounce / wobble）

***

## 12. 实施分期与取舍

### v0 必须做（MVP）

- Tokens 全套
- §5.1 顶部状态台（含 PixelText 组件，最少支持 0-9 + 冒号 + A-Z）
- §5.2 播放器（含进度条、控制按钮）
- §5.3 队列（默认展开）
- §5.4 + §5.5 聊天室与 Composer（含音乐卡片栈）
- §6 状态机（视觉对应到位）
- §7 关键动效（切歌过渡、状态灯、时钟心跳）

### v0 可省略（先留接口）

- §5.6 节目骨架（占位即可）
- §9 封面毛玻璃（v0 先纯黑）
- §10 PWA 安装的 icon / splash 精修
- §8.4 扩展字符集（v0 只要数字和大写字母够用）

### 如果时间紧

- PixelText 组件可以先用一个**精选 ttf 像素字体**（如 `Public Pixel` woff2）顶上，保证视觉到位但**TODO 注释**说明 v1 要换 SVG 实现
- 注：做这个折衷时，必须把 svg 字模列入 backlog，不要让它真的留在产品里

***

## 13. 命名约定（给 React agent）

文件结构（`web/src/`）：

```
src/
├─ main.tsx
├─ App.tsx
├─ styles/
│  ├─ tokens.css                   ← §2 全部变量
│  ├─ reset.css
│  └─ globals.css
├─ components/
│  ├─ DjStatusBar/
│  │  ├─ index.tsx
│  │  ├─ StatusLamp.tsx
│  │  └─ styles.module.css
│  ├─ NowPlayingCard/
│  │  ├─ index.tsx
│  │  ├─ Controls.tsx
│  │  ├─ ProgressBar.tsx
│  │  └─ styles.module.css
│  ├─ UpNextList/
│  ├─ ChatRoom/
│  │  ├─ index.tsx
│  │  ├─ ChatBubble.tsx
│  │  ├─ TrackPicks.tsx
│  │  └─ styles.module.css
│  ├─ Composer/
│  ├─ CoverBackdrop/
│  └─ PixelText/
│     ├─ index.tsx
│     ├─ font5x7.ts                ← 字模数据
│     └─ styles.module.css
├─ hooks/
│  ├─ useClock.ts                  ← 每秒更新的当前时间
│  ├─ useSpectrum.ts               ← 后期：从 audio 取频谱
│  └─ usePlayer.ts                 ← 包装 audio + ducking
├─ store.ts                        ← zustand
├─ lib/
│  ├─ api.ts                       ← /api/chat /api/audio
│  ├─ tts.ts                       ← speech / 后续 fish audio
│  └─ types.ts
└─ vite-env.d.ts
```

***

## 14. 落地后的视觉验收（人眼测试）

> 下次 Cursor 写完组件后，对照此清单走一遍：

- [ ] 黑得不蓝、不灰、不浮（用取色器查 body 背景应在 `#0a0e0d` ±5）
- [ ] 整页只能找到一种饱和强调色（绿松石）
- [ ] 时钟和 DJ 名字的"点"在 200% 浏览器缩放下仍然是清晰矩形（不糊）
- [ ] 当 DJ 在说话时，状态灯 + 时钟冒号 + composer 边线**节律不打架**
- [ ] 切歌时，背景、卡片信息、进度条**同时**完成 800ms 过渡，不分头
- [ ] 鼠标完全不动 30 秒，画面里**只有时钟和状态灯**在动，其它一切静止
- [ ] 把窗口拖到 380px 宽，所有内容仍然可读、可操作（不裁剪）
- [ ] 关掉所有动效（系统级 prefers-reduced-motion）后，UI 仍然完整可用

***

> 这份文档是 v0。开发到一半遇到必须违背的条款，回这里改文档**再**改代码——不要让代码先走、文档落后。

