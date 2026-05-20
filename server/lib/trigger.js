/**
 * server/lib/trigger.js · 触发器精炼（三级路由：求歌 / 情绪推歌 / 闲聊）
 *
 * 判定规则：trigger 不是 user-chat 就不动；是 user-chat 且命中"求歌关键词"保持
 * user-chat；命中"情绪/氛围关键词"升为 mood-music（brain 走 thinking=enabled +
 * persona 以共情 Mode A 回应）；其他情况降级为 chat-only。
 *
 * chat-only 后 brain-responses 强制 thinking=disabled，4-6s 出回复（vs 28s）。
 * mood-music 保持 thinking=enabled，让模型有足够深度选出贴合情绪的歌。
 */

// 求歌信号：动词 + 量词组合 / 直接命中"音乐 BGM 歌单"等明确名词 / @点歌
export const MUSIC_INTENT_RE = new RegExp(
  [
    // 动词 + 可选数词（几/一/两/三…）+ 量/类词，覆盖"来几首""推荐一首"等
    '(放|来|换|推|推荐|安排|切|跳|skip|播|播放)\\s*(几|一|两|三|四|五|六|七|八|九|十|[1-9]\\d*)?\\s*(首|个|点|批|一些|些|歌|曲|bgm|音乐|节奏|节拍|段)',
    // 短句"再来/再换/再推/再放"高频复用
    '(再来|再换|再推|再放|再听)',
    // 直接说"歌单/曲单/音乐/bgm"
    '(歌单|曲单|音乐|bgm)',
    // 《xxx》形式点歌
    '《[^》]+》',
    // @ 提及（艺人 / 歌名）
    '^[@＠]',
    // 风格类直接需求："来点 jazz"、"换 rnb"、"放点电子"
    '(jazz|爵士|rnb|r&b|hiphop|hip-hop|嘻哈|电子|electro|lo-?fi|流行|摇滚|民谣|古典|纯音乐|纯音)',
  ].join('|'),
  'i',
);

// 情绪/氛围信号：用户表达心情/状态/场景，暗示需要对应氛围的音乐
export const MOOD_TRIGGER_RE = new RegExp(
  [
    // 疲惫/低能量
    '(累了|好累|疲惫|困了|好困|犯困|乏了|没劲|想休息|有点累|缓一缓|精力不够|精疲力尽|筋疲力尽|身心俱疲|腰酸背痛|头疼|头痛|眼睛疼|脑子转不动|歇一会)',
    // 负面情绪
    '(烦了|好烦|烦死|郁闷|心情不好|心情差|压力大|焦虑|emo|难过|伤心|想哭|丧|崩溃|绝望|心累|心塞|窒息|受不了|不想动|不想说话|抑郁|低落|沮丧|失落|委屈|生气|愤怒|气死|破防|麻了|摆烂|躺平|想静静|人间不值得)',
    // 高能量/开心
    '(想嗨|嗨起来|开心|兴奋|好开心|太爽|好爽|嗨皮|快乐|超开心|美滋滋|飘了|起飞|巅峰|上头|冲|燥起来|蹦迪|炸裂|太棒了|绝了|狂喜)',
    // 场景/时段
    '(午休|下班了|到家了|睡前|起床了|开始干活|开始工作|加班|通勤|跑步|运动|健身|做饭|洗澡|泡澡|开车|路上|散步|遛弯|学习|写作业|复习|摸鱼|划水|约会|聚会|独处|一个人|深夜|凌晨|早起|周末|雨天|下雨|阴天|晴天)',
    // 氛围/感觉需求
    '(想要.{0,4}(氛围|感觉|mood|vibe)|需要.{0,4}(氛围|感觉)|浪漫|安静一下|静一静|发呆|放空|chill|慵懒|治愈|温柔|温暖|甜甜的|苦涩|怀旧|复古|赛博|迷幻|暗黑|阳光|清新|文艺|小资|高级感|氛围感|松弛感|仪式感)',
    // 社交/孤独感
    '(无聊|寂寞|孤独|空虚|想家|想他|想她|想你|失恋|分手|被绿|单身|暧昧|心动|暗恋|甜蜜|热恋|异地|吵架|冷战|和好)',
    // 怀旧/感慨
    '(怀念|想念|回忆|从前|那时候|青春|毕业|老歌|时光|岁月|感慨|物是人非|恍如隔世)',
    // 动力/专注需求
    '(需要动力|打起精神|振作|提神|集中注意力|专注|进入状态|需要能量|充电|打鸡血|冲刺|deadline)',
  ].join('|'),
  'i',
);

/**
 * @param {string} trigger    原始 trigger（'user-chat' / 'session-start' 等）
 * @param {string} userInput  用户输入文本
 * @returns {string}  精炼后的 trigger：求歌 → user-chat / 情绪 → mood-music / 其他 → chat-only
 */
export function refineTrigger(trigger, userInput) {
  if (trigger !== 'user-chat') return trigger;
  const text = String(userInput || '').trim();
  if (!text) return trigger;
  if (MUSIC_INTENT_RE.test(text)) return trigger;       // 明确求歌 → user-chat
  if (MOOD_TRIGGER_RE.test(text)) return 'mood-music';  // 情绪/氛围 → mood-music
  return 'chat-only';
}
