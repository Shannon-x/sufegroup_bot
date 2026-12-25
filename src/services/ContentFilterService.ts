import { createHash } from 'crypto';
import type { MessageOrigin } from 'grammy/types';
import { Logger } from '../utils/logger';
import { redisService } from './RedisService';

// ── Flood control config ──
export interface FloodConfig {
  enabled: boolean;
  maxMessages: number;    // Max messages allowed in the window
  windowSeconds: number;  // Sliding window size in seconds
  action: 'warn' | 'mute' | 'ban'; // Action on flood
  muteDuration: number;   // Mute duration in minutes
  deleteExcess: boolean;  // Delete messages that exceed the limit
}

export const DEFAULT_FLOOD_CONFIG: FloodConfig = {
  enabled: false,
  maxMessages: 10,
  windowSeconds: 10,
  action: 'mute',
  muteDuration: 5,
  deleteExcess: true,
};

// ── Filter config stored in GroupSettings.customSettings.filter ──
export interface FilterConfig {
  enabled: boolean;
  blockUrls: boolean;          // Block all URLs (except whitelisted)
  blockInviteLinks: boolean;   // Block t.me/+xxx, t.me/joinchat, etc.
  blockPhoneNumbers: boolean;  // Block phone numbers
  blockForwards: boolean;      // Block forwards from channels/groups/hidden senders
  blockBotMentions: boolean;   // Block any @mention of a bot other than this one
  newUserLinkDelay: number;    // Minutes after join before user can post links (0 = off)
  customKeywords: string[];    // Admin-added keywords
  whitelistUrls: string[];     // Allowed URL domains
  action: 'warn' | 'mute' | 'ban'; // Action on violation
  muteDuration: number;        // Mute duration in minutes
  maxWarnings: number;         // Warnings before escalation to mute
  flood: FloodConfig;          // Flood control settings
}

export const DEFAULT_FILTER_CONFIG: FilterConfig = {
  enabled: false,
  blockUrls: true,
  blockInviteLinks: true,
  blockPhoneNumbers: true,
  blockForwards: false,
  // Off by default: members mention inline bots (@gif, @vote) in ordinary
  // chat. The lure shape — a bot mention carrying a tracking payload — is
  // caught regardless of this switch; this only makes *every* mention decisive.
  blockBotMentions: false,
  newUserLinkDelay: 5,
  customKeywords: [],
  whitelistUrls: [],
  action: 'warn',
  muteDuration: 60,
  maxWarnings: 3,
  flood: { ...DEFAULT_FLOOD_CONFIG },
};

export interface FilterResult {
  blocked: boolean;
  reasons: string[];
  score: number; // 0-100, higher = more spammy
  /**
   * The sender's display name is itself an advertisement. 'strong' means the
   * name alone is conclusive (see analyzeSenderName) — the account exists to
   * advertise and every message it posts shows the ad, whatever the body says.
   * 'weak' means one ad signal in the name, corroborated by the message.
   */
  nameAd?: 'strong' | 'weak';
}

/** Facts about a message that are not visible in its text. */
export interface AnalyzeContext {
  /** Bot usernames never counted as a lure — at minimum, this bot itself. */
  exemptBots?: string[];
  /** The message quotes a post from another chat (Telegram "external reply"). */
  crossChatQuote?: boolean;
  /** Display name is corroborating evidence only, never standalone content. */
  senderName?: string;
  /** Actual sender username (without @), not a mention or reply target. */
  senderUsername?: string;
  /** The message is a contact card; the name is free text the sender chose. */
  contactCard?: { name: string };
  /**
   * How many times (this one included) the sender posted the same message,
   * after compaction, in this group in the last 24h. See recordRepeat().
   */
  repeatCount?: number;
}

// Keep independent rendered fields apart: a word in a quote or hidden URL
// must not complete a commercial pitch in the message body. Newlines stop
// dot-based spam patterns; the pipe stops phone patterns joining digit runs.
export const CONTENT_SCAN_SEPARATOR = '\n|\n';

// ── Built-in patterns (zero maintenance) ──

// URL patterns.
//
// Whitespace and quotes are not enough to end a URL in a Chinese group: text
// runs straight into the link on both sides ("看这里https://example.com吧",
// "https://example.com，请查收"). Swallowing the neighbouring characters made
// extractHostname() punycode them into a different host
// ("example.xn--com-s63e"), which voided the domain whitelist for the most
// common way a URL is written here — and, because SPAM_TLD_REGEX is anchored
// at "$", let real spam domains through as well. So CJK/kana/Hangul,
// full-width and typographic punctuation and astral characters (emoji) all
// terminate a URL.
const URL_STOP_CHARS =
  '\\s<>"\'' +
  '\\u1100-\\u11FF\\u2018-\\u201F\\u2026\\u3000-\\u303F\\u3040-\\u30FF' +
  '\\u3130-\\u318F\\u31F0-\\u31FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uA960-\\uA97F' +
  '\\uAC00-\\uD7FF\\uD800-\\uDFFF\\uF900-\\uFAFF\\uFE10-\\uFE4F\\uFF00-\\uFFEF';
const URL_REGEX = new RegExp(
  `https?://[^${URL_STOP_CHARS}]+|www\\.[^${URL_STOP_CHARS}]+`,
  'gi'
);

// Trailing punctuation is stripped from a match for two reasons: it closes the
// sentence far more often than it belongs to the link, and NFKC folds the
// full-width variants ("（" → "(") so the same link would otherwise look like
// two different ones in the literal and the normalised copy. Only the hostname
// and the number of links are derived from a match, so dropping trailing
// characters can never weaken a verdict.
const URL_TRAILING_PUNCT_REGEX = /[\p{P}\p{S}]+$/u;

// Telegram invite links
const TG_INVITE_REGEX = /(?:t\.me\/(?:joinchat\/|\+)[a-zA-Z0-9_-]+|t\.me\/[a-zA-Z][a-zA-Z0-9_]{3,}|telegram\.me\/[^\s]+)/gi;

// Telegram deep links. Clients render `tg://resolve?domain=…` / `tg://join?invite=…`
// as a tappable link, but they contain neither http(s) nor www, so the URL and
// invite regexes above never saw them — a free bypass for channel promotion.
const TG_DEEPLINK_REGEX = /tg:\/\/[a-z_]+(?:\?\S*)?/gi;
const TG_DEEPLINK_INVITE_REGEX = /tg:\/\/(?:join|resolve)\b/i;

// Phone numbers — deliberately narrow, because blockPhoneNumbers defaults to
// true and a match deletes the message outright. The previous pattern accepted
// any run of 8+ digits, so "订单号 20240115001 已发货", "构建号 20240115",
// "价格是 12345678 元" and "参考 RFC 12345678" were all deleted as contact
// details. Only shapes a reader would recognise as a phone number qualify: an
// explicit country code, a mainland mobile number, or digits grouped by
// separators. A bare digit run is never one of them — it stays a job for the
// heuristic patterns, which need corroborating wording before they block.
const PHONE_REGEX = new RegExp(
  [
    // +86 138 1234 5678 / +1 (415) 555-0132. The "+" must not follow a digit,
    // otherwise arithmetic ("1000+2000000") reads as a country code.
    '(?<!\\d)\\+\\d{1,3}[\\s.-]?(?:\\(\\d{1,4}\\)[\\s.-]?)?\\d{2,4}(?:[\\s.-]?\\d{2,4}){1,3}',
    // 13812345678 — mainland mobile, fixed length, must not sit inside a longer run
    '(?<!\\d)1[3-9]\\d{9}(?!\\d)',
    // 138-1234-5678 / 415.555.0132. Separators must be punctuation, and the
    // same punctuation twice (backreference). A space-separated 3-3-4 run is
    // indistinguishable from three ordinary numbers in a row — "价格 100 200
    // 3000" and "成绩 800 900 1000" have exactly the shape of "415 555 0132" —
    // so matching it deleted normal messages. A bare space-separated number
    // with no country code is not worth that cost: the mainland, the "+CC" and
    // the punctuated forms are all still covered by the other alternatives.
    '(?<!\\d)\\d{3}([.-])\\d{3,4}\\1\\d{4}(?!\\d)',
    // 010-12345678 — area code plus landline. Hyphen only, because a space here
    // would match two unrelated numbers written next to each other.
    '(?<!\\d)\\d{3,4}-\\d{7,8}(?!\\d)',
  ].join('|'),
  'g'
);

// Bot usernames. Telegram requires every bot username to end in "bot" and to
// be 5–32 characters long, so the suffix identifies a bot mention from the text
// alone, with no API call.
const BOT_MENTION_REGEX = /@([A-Za-z][A-Za-z0-9_]{1,28}bot)\b/gi;

// An opaque tracking payload after a bot mention: "campaign_001", or a long
// token mixing letters and digits ("g1790033580614cfd80825"). This is how a
// phishing bot attributes which spam run delivered a victim. Real people do
// not type these; they paste them from a campaign script.
const TRACKING_TOKEN_REGEX = /(?:^|[\s:：=])(?:campaign[_-]?\d+|(?=[a-z0-9_-]*\d)(?=[a-z0-9_-]*[a-z])[a-z0-9_-]{14,})(?=$|\s)/i;

// E.164 allows at most 15 digits; below 8 nothing is dialable either.
const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;

// Payment products are ordinary discussion topics. Require a use case plus
// sales wording; never make "GPT", "Visa", or "虚拟卡" a blocked keyword.
const PAYMENT_CARD_REGEX = /[虚虛][拟擬](?:信用)?卡|信用卡|visa|mastercard|vcc|[万萬]事[达達]|💳/i;
const PAYMENT_USE_REGEX = /claude|(?:chat)?gpt|openai|[订訂][阅閱]|投流|跨境[电電]商/i;
const PAYMENT_SELLER_REGEX = /源[头頭]|一手|[货貨]源|批[发發]|卡商|[现現][货貨]|出售|售[卖賣]/;
// VCC4989 / vcc_shop are a weak card-trading signal, never a ban on their own.
// Anchor at the start so unrelated handles such as nvcc_user do not qualify.
const PAYMENT_USERNAME_REGEX = /^vcc[a-z0-9_]*$/i;
// In a message, require an actual supply offer, not just "卡商" or "一手":
// both occur in questions and accounts of someone's own payment experience.
const PAYMENT_SUPPLY_OFFER_REGEX = /一手[货貨]源|源[头頭]直[供销銷]|[虚虛][拟擬](?:信用)?卡批[发發](?!商)|(?:出售|售[卖賣])(?:[虚虛][拟擬](?:信用)?卡|visa|mastercard|vcc)/i;
const PAYMENT_BENEFIT_REGEX = /[丝絲]滑(?:支付|付|[订訂][阅閱]|投流)|[订訂][阅閱][无無][忧憂]/;
const PAYMENT_SERVICE_OFFER_REGEX = /(?:低[价價]|特[价價]|[优優]惠|[专專][业業]|承接)(?:代充|代付)|(?:代充|代付)服[务務]/;
// A compact sales slogan supplies both the card and the promised benefit.
// Require a standalone clause (or a use-case list immediately before it), so
// questions and personal reports such as "能一卡搞定吗" / "一卡搞定了" stay out.
// Runs after NFKC and whitespace folding, hence ASCII punctuation here.
const PAYMENT_BUNDLE_PITCH_REGEX = /(?:^|[,、:;!。]|[订訂][阅閱]|投流|跨境[电電]商)[一1][张張]?(?:卡|💳\uFE0F?)(?:搞定|通付|通用)(?=$|[,、:;!。])/u;
// A general-purpose card names no use case, so the gate above never sees it:
// it is sold on how it is funded and how widely it works ("VCC虚拟卡，支持USDT
// 及多种支付场景！"). A member reports one of the two about their own card; the
// seller lists both. Each claim must be a statement — a question marker
// before the clause ends ("支持USDT吗?") keeps it out.
const PAYMENT_CRYPTO_FUNDING_REGEX = /(?:usdt|usdc|泰[达達][币幣]|(?:加密|[数數]字|[虚虛][拟擬])[货貨][币幣])(?![^,、:;!。]*[?吗嗎么麼呢])/i;
const PAYMENT_SCOPE_CLAIM_REGEX = /[多各全][种種个個类類]?(?:支付|消[费費]|使用|[应應]用)?(?:[场場]景|平台)(?![^,、:;!。]*[?吗嗎么麼呢])/;

// ── "Look at my profile" lures ──
//
// The ad account cannot post its contact details, so every pitch ends by
// sending the reader to its bio. The word 简介 is respelled each time a
// spelling gets blocked: 简届, 简界, then 减介, 剪接. Listing the misspellings one
// by one always runs one sample behind, so any character read "jian" followed
// by any character read "jie" counts, as do the pinyin initials.
const JIAN_CHARS = '简簡减減剪捡撿拣揀检檢件建健键鍵见見间間奸尖肩兼贱賤践踐渐漸鉴鑒箭荐薦煎碱茧俭儉坚堅监監艰艱剑劍';
const JIE_CHARS = '介界届屆戒借接街节節姐结結解洁潔杰傑皆阶階揭劫截捷芥诫誡';
// Some of those pairs are real words (剪接, 见解, 间接, 建节点), so the respelled
// form needs 我 in front and has to end the clause, which is where an ad puts
// it: "看我剪接" qualifies, "看我剪接的视频" and "看我建节点" do not.
const LURE_GAP = '[^\\p{L}\\p{N}\\n]{0,2}'; // "看我·减·介", "看我 减 介"
const PROFILE_LURE_REGEX = new RegExp(
  '看(?:我的?)?简[介届界戒]|看(?:我的?)?主页|' +
  `看${LURE_GAP}我${LURE_GAP}的?${LURE_GAP}(?:[${JIAN_CHARS}]|j(?:ian)?)${LURE_GAP}(?:[${JIE_CHARS}]|j(?:ie)?)(?![\\p{L}\\p{N}])`,
  'iu'
);

// ── Get-rich recruitment ──
//
// "一天8万多，保底6万，缺几个一起猛干的兄弟，奔驰直接提，看我剪接": no link, no phone
// number, no contact in the text. Two halves make it an ad and neither does so
// alone: a pitch (what you would get) and a solicitation (come with me, or open
// my profile). Members talk about money, black U and cars, and call for a few
// people to share a plan, so a single half never counts.

// Income offered, not spent: "一天烧了5万token" and "一天亏几万" are members
// talking about usage and losses. A bare number needs a currency or the end of
// the clause after it, otherwise "每天1000G流量" reads as pay. "2q" is 2千 spelled
// by its initial ("1小时2q").
const INCOME_OFFER_REGEX = new RegExp(
  '(?:(?:(?<!\\d)1|[一每])(?:天|个?小[时時])|[日月][入赚]|保底)(?![^,。!?\\n]{0,6}[亏虧花用烧燒耗费費输輸骗騙扣])[^,。!?\\n]{0,6}?' +
  '(?:(?:[\\d.]+|[一二两三四五六七八九十几幾数好]+|过)个?(?:[万萬千wk]|q(?![a-z币幣群]))(?!\\s*多?\\s*(?:[次步个米字条行人张gmt]|请求|额度|流量|积分|并发|视频|画质))|' +
  '\\d{4,}(?=\\s*(?:[+多块塊元刀u,。!?\\n]|rmb|$)))',
  'i'
);
// 黑U is dirty USDT; "绿色项目" is how the ads whitewash the same trade.
const ILLICIT_WORK_REGEX = /黑u(?![a-z])|[洗跑]u(?![a-z])|[绿綠灰黑]色[项項]目|[灰黑][产產]|捞偏门/i;
const LUXURY_CAR = '(?:奔[驰馳]|[宝寶][马馬]|保[时時]捷|[迈邁]巴赫|[兰蘭]博基尼|法拉利|路虎|大g|豪[车車])';
const LUXURY_REWARD_REGEX = new RegExp(`${LUXURY_CAR}[^,。!?\\n]{0,4}提(?!了)|提[一辆輛台]{0,2}${LUXURY_CAR}`, 'i');

const RECRUIT_REGEX = new RegExp(
  // 缺几个一起猛干的兄弟 / 来几个不忙的兄弟
  '[缺来來找带帶招差收](?:[几幾两]|[\\d一二三四五]+)[个個]?[^,。!?\\n]{0,8}(?:兄弟|哥们|老[铁鐵]|伙伴|伙[计計]|搭子)|' +
  // 来和我一起做 / 跟我干
  '(?:跟|和|同|随)(?:我|哥)(?:一起|一块)?(?:去|来)?(?:做|干|搞|赚|混|发财)|' +
  '一起(?:猛|狠)(?:干|搞|赚)|一起(?:搞钱|赚钱|发财)|' +
  // 小白轻松上手: tells the reader that no skill is needed
  '(?:小白|新手)[^,。!?\\n]{0,4}上手',
  'i'
);
// "想上岸的来 稳", "想搞钱的找我": the call and the promise in one breath, so it
// needs no second half. It has to end the clause, which leaves
// "想上岸的来考公群" and "想赚钱的来源有很多" alone.
const GET_RICH_CALL_REGEX =
  /(?:^|[\s,。!?:;])想(?:上岸|翻身|回本|暴富|搞[钱錢米]|[赚賺][钱錢米])的(?:兄弟|朋友|老板|哥们)?(?:可以|都|快|速度|直接)?(?:来|來|找我|[联聯][系繫]我?|滴滴|私我?)(?=$|[\s,。!?:;~\p{Extended_Pictographic}])/u;
// "找想干事的兄弟合作" says nothing about what the work is. Members look for
// people to share a plan with in the same words, so it only counts next to a
// money emoji, or when the phrase was split up to hide it.
const PARTNER_CALL_REGEX =
  /[找缺招寻尋][^,。!?\n]{0,8}(?:兄弟|哥们|老[铁鐵]|伙伴|伙[计計]|搭子)[^,。!?\n]{0,4}(?:合作|一起(?:做|干|搞))(?![^,。!?\n]{0,6}(?:拼|合租|[车車]))/;
const MONEY_EMOJI_REGEX = /[💰💵💴💶💷💸🤑🧧]/u;
const PROFILE_POINTER_REGEX = /[看点點]我的?(?:头像|頭像|资料|資料|个签|签名|动态)/;
// Members do repeat an ad's words when they mock it or warn about it ("一天8万缺
// 几个兄弟，骗子吧"). Nobody doing that asks people to open their own profile, so
// this only excuses a message without a profile lure.
const AD_COMMENTARY_REGEX = /(?<!不是|[不没非])(?:骗[子人局]|騙[子人局]|诈骗)|广告|举报|别信|小心|坐牢|报警/;

// ── Proxy / residential-IP resellers ──
//
// "全球230+国家动态静态住宅IP | 原生纯净，无网关限制，支持免费测试". Members of a network
// group talk about residential and native IPs all day, so the product counts
// only together with the seller's coverage claim and an offer to try or buy.
const PROXY_PRODUCT_REGEX = /(?:[动動][态態]|[静靜][态態]|住宅|机房|原生|代理|海外)[^,。!?\n]{0,6}ip(?![a-z])/i;
const PROXY_COVERAGE_REGEX = /全球|\d{2,3}\s*\+?\s*[个個]?(?:[国國]家|地[区區])/;
const PROXY_OFFER_REGEX = /(?:支持|提供|可|免[费費])(?:免[费費])?(?:[测測][试試]|[试試]用)|量大|批[发發]|招代理|[咨谘][询詢]|私聊|[联聯][系繫]/;
// Somebody shopping for one names the same three things.
const PROXY_REQUEST_REGEX = /有[没沒]有|[谁誰]有|(?<![需要请請])求|哪[里裡家个個]|(?:\?|[吗嗎呢])\s*$/;

// Common Chinese spam / ad patterns
const SPAM_PATTERNS: Array<{ pattern: RegExp; weight: number; label: string }> = [
  // Gambling
  { pattern: /赌[博场注]|菠菜|百家乐|棋牌|彩票|六合彩|时时彩|北京赛车|幸运飞艇|AG[真平]|澳门[赌新银威]|皇冠体育/i, weight: 40, label: '赌博' },
  // Porn / adult
  { pattern: /[约色情黄]色|裸聊|援交|包夜|一夜[情晴]|成人[视直]|AV[女资]|私密视频/i, weight: 40, label: '色情' },
  // Fraud / scam
  { pattern: /刷单|兼职日[赚结]|[日月]入[过万千]|[在线日]赚\d|免费领|薅羊毛|零撸|空投.*领取/i, weight: 35, label: '诈骗' },
  // Crypto scam
  // Match whole terms: [USDT出入金] treated the T in GPT as a crypto signal,
  // then [日稳赚] treated "稳定支付" as a profit claim in ordinary card chat.
  { pattern: /搬砖套利|跑[分量]|(?:USDT|出入金).*(?:日赚|稳赚)|合约[带跟]单|私募[额度]|百倍币|暴涨.*入场/i, weight: 30, label: '币圈诈骗' },
  // Contact solicitation
  // eslint-disable-next-line no-misleading-character-class
  { pattern: /[加➕]我?[微➕薇V][信❤️xX]|[微➕薇V][信❤️xX]号?[:：]?\s*[a-zA-Z0-9_]+/i, weight: 30, label: '引流' },
  { pattern: /[加联]系?[QqＱ扣][QqＱ扣号][:：]?\s*\d+/i, weight: 30, label: '引流' },
  { pattern: /[私聊]我|咨询.*[客服详情]|详[聊询]|了解[更详]多/i, weight: 15, label: '推广' },
  // Channel promotion
  { pattern: /[关注进加入].*[频道群组channel]|频道.*[推荐福利资源]/i, weight: 20, label: '频道推广' },
  // Counterfeit cash and money laundering, offered with a way to hand it over
  // ("假币洗钱交流群🔥快递面交都可"). The goods alone are not enough: members report
  // "收到假币" and "银行说我洗钱".
  {
    pattern: /(?:假[币幣钞鈔]|洗[黑白]?[钱錢]|走私)[^,。!?\n]{0,12}(?:快递|快遞|邮寄|郵寄|面交)[^,。!?\n]{0,4}(?:都可|均可|皆可|都行|面交|快递|快遞)/,
    weight: 40,
    label: '违禁交易',
  },
  // Medicine / health scam
  { pattern: /[壮阳减肥丰胸].*[产品药丸胶囊]|祖传秘方|包治百病/i, weight: 30, label: '虚假广告' },
  // Get-rich-quick recruitment. This vocabulary was a blind spot: an ad bot
  // posting a wall of buttons promising an income scored zero, because none of
  // the patterns above cover "no capital required" / "get rich" phrasing and
  // the post carries no keyword any other rule looks for. Deliberate
  // misspellings are common here ("项木" for 项目), so the patterns key on the
  // parts of the phrase the author cannot afford to disguise.
  {
    pattern: /[0０零无]本金|免费入[金场]|躺[着平]赚|包[教赚]包会|带你[飞致]富|财富[入密]口|致富之路|翻身.{0,4}找我|带你提(迈巴赫|保时捷|兰博基尼|豪车)/i,
    weight: 30,
    label: '诈骗',
  },
  // Income claims. Deliberately lighter: a number of this shape can occur in
  // ordinary conversation, so it raises suspicion rather than deciding on its
  // own. The negative lookahead keeps counts and measurements out.
  {
    pattern: /一天[^，。！？\n]{0,6}[\d几两三四五六七八九十百]+[万千](?![次步个米字条行人])|[日月]入[^，。\n]{0,4}[\d几]*[万千]/i,
    weight: 25,
    label: '诈骗',
  },
  // Pointing readers at the profile, where the real ad lives. Weak on its own:
  // members do say "看我简介" about a blog link.
  { pattern: PROFILE_LURE_REGEX, weight: 15, label: '主页引流' },
  // Repetitive emojis (common spam style)
  { pattern: /(.)\1{7,}|([🔥💰🎁🎉💎🚀✅].*){5,}/u, weight: 15, label: '刷屏' },
];

/**
 * Reasons specific enough to act on *without* knowing the group's settings.
 *
 * The heavier patterns name an unambiguous category — gambling, fraud, adult
 * content, contact-farming. The lighter ones ("推广", "频道推广", "刷屏") describe a
 * tone that ordinary messages share: "欢迎大家加入我们的讨论组，了解更多详情" scores 35 on
 * them alone, above the normal block threshold, while a real gambling ad scores
 * 40. The two ranges overlap, so no score cut-off separates them — the category
 * does. Derived from the weights rather than listed by hand so it cannot drift
 * as patterns are added.
 */
export const HIGH_CONFIDENCE_SPAM_LABELS: ReadonlySet<string> = new Set(
  SPAM_PATTERNS.filter(p => p.weight >= 30).map(p => p.label)
);

// Known spam TLDs. Matched against the parsed hostname only — matching the raw
// URL made any path or query containing ".top" (e.g. /docs.top-tips) look like
// a spam domain.
const SPAM_TLD_REGEX = /\.(xyz|top|club|wang|icu|buzz|surf|monster|rest|cfd|sbs)$/i;

// ── Normalisation ──

// Zero-width, bidi and soft-hyphen characters: invisible in every client, yet
// they split a domain in half ("ht" + U+200B + "tps") and defeat every literal
// pattern above.
//
// U+200D ZERO WIDTH JOINER is deliberately *not* in the set: it is the glue of
// emoji ZWJ sequences (family and flag emoji). Stripping it exploded a single
// family emoji into several consecutive ones, which then tripped the
// "repetitive emoji" spam pattern and added 15 points to an ordinary message.
const INVISIBLE_CHARS_REGEX = /[\u00AD\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

// NFKC folds full-width and compatibility forms (ｈｔｔｐｓ → https) but leaves
// homoglyphs alone: Cyrillic "а" and Latin "a" remain different code points, so
// a single look-alike letter still dodges keyword lists and link patterns. Fold
// only the letters that are pixel-identical in common fonts; anything broader
// would start mangling legitimate Russian/Greek text.
const HOMOGLYPH_MAP: Record<string, string> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p',
  'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd',
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P',
  'С': 'C', 'Т': 'T', 'У': 'Y', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M',
  'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X', 'ο': 'o', 'ρ': 'p',
  'α': 'a', 'ν': 'v',
};
const HOMOGLYPH_REGEX = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join('')}]`, 'g');

/**
 * Canonical form used for *matching only* (never for display or storage).
 * Everything the filter compares against must go through this, otherwise the
 * same ad passes simply by being typed in full-width characters or with a
 * zero-width space in the middle of the domain.
 */
export function normalizeForMatching(input: string): string {
  return input
    .normalize('NFKC')
    .replace(INVISIBLE_CHARS_REGEX, '')
    .replace(HOMOGLYPH_REGEX, (ch) => HOMOGLYPH_MAP[ch] ?? ch);
}

// ── Compaction: separator and homophone folding ──
//
// Ad accounts break words apart so no literal pattern matches them: "寻·手机店合·作",
// "免。税。１８六.哲", "转-手赚-5K~6折出-水果机". NFKC already folds the full-width
// digits; what is left is the punctuation stuck between characters and a
// handful of stand-in characters. The compact copy is used by the name check
// and the obfuscation/repeat checks only — the existing patterns keep matching
// the normalised text, because removing punctuation would join URLs, phone
// numbers and sentences into shapes they were never written to see.
const COMPACT_STRIP_REGEX = /[\s‍·・•‧∙.。,，、;；:：!！?？'"`‘’“”\-—–_~～*＊|/\\^+=…()（）[\]【】{}<>《》「」『』〈〉#＃]/g;

// Stand-ins seen in real ads. Deliberately few and only ones that change
// nothing in ordinary text the patterns below look at: "哲/浙/蜇" for 折 (a
// discount, "六.哲" = 6 折), "届/界" after 简 for 简介 ("看我简届" = see my bio).
const HOMOPHONE_FOLDS: Array<[RegExp, string]> = [
  [/[哲浙蜇]/g, '折'],
  [/简[届界戒]/g, '简介'],
  [/[薇徽]信/g, '微信'],
  [/扣扣/g, 'qq'],
];

/** Normalised, separator-free, homophone-folded, lower-cased. Matching only. */
export function compactForMatching(input: string): string {
  let out = normalizeForMatching(input).replace(COMPACT_STRIP_REGEX, '').toLowerCase();
  for (const [pattern, replacement] of HOMOPHONE_FOLDS) out = out.replace(pattern, replacement);
  return out;
}

// ── Display-name advertising ──
//
// Some ad accounts put the whole pitch in their display name and post bland
// lines ("八年老店", "寻手机店合作") underneath, so the body never trips a rule while
// every member reads the ad in the sender line. Each entry is one independent
// kind of ad signal; a name is conclusive only when two different kinds agree,
// because a single one ("工作室", "副业") does occur in real nicknames.
const NAME_AD_SIGNALS: Array<{ pattern: RegExp; label: string }> = [
  // A discount: "6折", "六折", "5.5折" (dots are already stripped).
  { pattern: /[1-9一二三四五六七八九两][0-9五]?折/, label: '折扣' },
  // Trade slang for goods sold off-book: 水果机 = iPhone, 免税/海关机, number trade.
  {
    pattern: /水果机|免税机?|海关机|资源机|有锁机|扩容机|官换机|[出收][货u机号]|收u|出u|承兑|靓号|白号|实名号|料子|跑分/,
    label: '黑话商品',
  },
  // An earnings claim: 手赚/转手赚/日赚, 赚5k, 5k/天, 日入, 月入.
  {
    pattern: /[手转日月秒躺稳]赚|赚\d|日入|月入|\d+(?:k|w|万|千)\+?(?:每|一)?[天日月]|兼职|副业|搬砖/,
    label: '收益承诺',
  },
  // Contact routing: the name tells you to DM or open the profile.
  {
    pattern: /私聊|私我|私信|看简介|看主页|主页联系|详聊|咨询|加微|加v|vx\d|wx\d|微信|招代[理里]|代理招募|寻合作|招商/,
    label: '引流',
  },
  // A shop: 老店, 店铺, 商行, 批发, 货源, 一手.
  { pattern: /老店|店铺|商行|批发|货源|一手|工作室|接单/, label: '店铺' },
  // Goods nobody can sell legally. Same label as the body pattern above, so the
  // two together still count as one kind of signal.
  { pattern: /假[币幣钞鈔]|洗[黑白]?[钱錢]|走私/, label: '违禁交易' },
  // Proxy resellers: "全球海外动态静态住宅IP".
  { pattern: /(?:[动動静靜][态態]|住宅|代理)ip/, label: '代理IP' },
];

export interface NameAdVerdict {
  /** Distinct kinds of ad signal found in the name. */
  labels: string[];
  /** Two or more kinds agree — the name is an advertisement by itself. */
  strong: boolean;
}

/**
 * Whether a sender's display name (first + last name, and username) advertises.
 * Built-in gambling/porn/fraud vocabulary counts as one more kind of signal.
 */
export function analyzeSenderName(name: string | undefined, username?: string | null): NameAdVerdict {
  const compact = compactForMatching([name ?? '', username ?? ''].join(' '));
  if (!compact) return { labels: [], strong: false };

  const labels = new Set<string>();
  for (const { pattern, label } of NAME_AD_SIGNALS) {
    if (pattern.test(compact)) labels.add(label);
  }
  for (const { pattern, weight, label } of SPAM_PATTERNS) {
    if (weight >= 30 && pattern.test(compact)) labels.add(label);
  }
  return { labels: [...labels], strong: labels.size >= 2 };
}

// ── Body obfuscation ──

// Punctuation used to split a word apart. Whitespace and the ordinary comma
// are left out: people do write "嗯 好" and "好，谢谢".
const SPLIT_SEPARATOR = '[·・•‧∙.。、\\-—–_~～*＊|/\\\\]';
// A single Han character standing alone between separators (or a separator
// and the start/end of the message): "寻·手机店合·作" has two (寻, 作),
// "免。税。18六.哲" three (免, 税, 哲).
const LONE_HAN_REGEX = new RegExp(
  `(?:^|${SPLIT_SEPARATOR})\\s*\\p{Script=Han}\\s*(?=${SPLIT_SEPARATOR})|(?<=${SPLIT_SEPARATOR})\\s*\\p{Script=Han}\\s*$`,
  'gmu'
);
// A number followed by a stand-in for 折: "六.哲", "8浙". Nobody types this
// except to keep "N折" out of a keyword list.
const DISCOUNT_HOMOPHONE_REGEX = /[0-9一二三四五六七八九两][\s.。·・、-]*[哲浙蜇]/;

// "走.私.水.果.机" → "走私水果机". The enumeration comma stays, because
// "第一、手、脚" is a list and not a word pulled apart.
const WORD_SPLIT_REGEX = / ?[·・•‧∙.。\-—–_~～*＊|/\\]+ ?/g;
// The same without the full stop, and only inside a run of text, for patterns
// that span a clause and must not read on into the next sentence.
const INLINE_SPLIT_REGEX = /(?<=[\p{L}\p{N}])[·・•‧∙.\-—–_~～*＊|/\\]+(?=[\p{L}\p{N}])/gu;

// Repeats only count for messages with some substance: "好的" three times a
// day is conversation, an ad line is not.
const REPEAT_MIN_COMPACT_LENGTH = 4;
export const REPEAT_THRESHOLD = 3;
const REPEAT_WINDOW_SECONDS = 86400;

// ── Scoring ──

// Heuristic signals accumulate towards this threshold, so several weak hints
// (promotion wording + repeated emojis + …) can still add up to a block.
const BLOCK_SCORE_THRESHOLD = 30;

// Upper bound the admin UI accepts for newUserLinkDelay (24h). The join
// timestamp must outlive the longest window a group can configure, plus a
// margin — with the old fixed 1h TTL every configuration above 60 minutes
// silently stopped being enforced after the first hour.
const MAX_JOIN_DELAY_MINUTES = 1440;
const JOIN_TIME_TTL_MARGIN_SECONDS = 3600;

// Housekeeping interval for the in-process flood fallback below.
const LOCAL_FLOOD_SWEEP_INTERVAL_MS = 60_000;

export class ContentFilterService {
  private logger: Logger;
  // Fallback sliding windows used only while the Redis counter is unusable.
  // Each entry carries the window it was measured with — see checkFloodLocally.
  private localFloodWindows: Map<string, { windowMs: number; stamps: number[] }> = new Map();
  private lastLocalFloodSweep = 0;

  constructor() {
    this.logger = new Logger('ContentFilter');
  }

  /**
   * Get filter config from GroupSettings, merging with defaults.
   */
  getFilterConfig(customSettings: Record<string, any> | null | undefined): FilterConfig {
    if (!customSettings?.filter) {
      return { ...DEFAULT_FILTER_CONFIG, flood: { ...DEFAULT_FLOOD_CONFIG } };
    }
    const config = { ...DEFAULT_FILTER_CONFIG, ...customSettings.filter };
    config.flood = { ...DEFAULT_FLOOD_CONFIG, ...(customSettings.filter.flood || {}) };
    return config;
  }

  /**
   * Analyze a text message for spam/ad content.
   *
   * Two kinds of signal are combined:
   *  - **Explicit rules** (custom keywords, blockUrls, blockInviteLinks,
   *    blockPhoneNumbers). These are switches an admin deliberately turned on,
   *    so a single match blocks the message outright. They used to be scored
   *    like hints — one advertising link was worth 25 and a phone number 15
   *    against a threshold of 30, which meant "block all URLs" did not actually
   *    block a URL. Anything that only *sometimes* enforces a switch the admin
   *    flipped is worse than not having the switch. That only holds while each
   *    rule fires on an unambiguous signal, which is why PHONE_REGEX no longer
   *    accepts a bare run of digits: a decisive rule with a loose pattern
   *    deletes ordinary chat.
   *  - **Heuristic patterns** (built-in ad/scam wording, spam TLDs). Still
   *    additive, so several weak hints together clear BLOCK_SCORE_THRESHOLD.
   */
  analyzeText(text: string, filterConfig: FilterConfig, context: AnalyzeContext = {}): FilterResult {
    const reasons: string[] = [];
    let score = 0;
    // Set by explicit rules only — see the doc comment above.
    let ruleViolated = false;

    if (!text || !filterConfig.enabled) {
      return { blocked: false, reasons: [], score: 0 };
    }

    // Everything below matches against the normalised copy so full-width,
    // zero-width and homoglyph obfuscation cannot walk past the patterns. The
    // one thing it must never decide is an *exemption* — see the URL check.
    const normalized = normalizeForMatching(text);

    // 1. Custom keywords (highest priority)
    if (filterConfig.customKeywords.length > 0) {
      const lowerText = normalized.toLowerCase();
      for (const keyword of filterConfig.customKeywords) {
        const needle = normalizeForMatching(keyword).toLowerCase();
        if (needle && lowerText.includes(needle)) {
          reasons.push(`自定义关键词: ${keyword}`);
          score += 50;
          ruleViolated = true;
        }
      }
    }

    // 2. URL check
    if (filterConfig.blockUrls) {
      const links = this.collectLinkCandidates(text, normalized);
      if (links.length > 0) {
        // The whitelist is applied to the link *as it was typed*, never to the
        // folded copy: `https://exаmple.com` (Cyrillic а) folds to a
        // whitelisted "example.com" while the client opens the attacker's
        // xn--exmple-4nf.com. Homoglyph folding may only make matching
        // stricter — it must never hand out an exemption.
        const nonWhitelisted = links.filter(
          link => !(link.literal !== null && this.isUrlWhitelisted(link.literal, filterConfig.whitelistUrls))
        );
        if (nonWhitelisted.length > 0) {
          reasons.push(`链接: ${nonWhitelisted.length}个`);
          // One link already violates the rule; extra links only raise severity.
          score += BLOCK_SCORE_THRESHOLD + (nonWhitelisted.length - 1) * 5;
          ruleViolated = true;

          // A host that is not whitelisted but folds onto one that is, is a
          // deliberate look-alike of a domain this group trusts — the exact
          // case that used to buy a full exemption now costs extra points.
          //
          // The hostnames must genuinely differ. Folding also normalises
          // characters outside the domain, so requiring a real host-level
          // difference is what separates "attacker swapped a Cyrillic а into
          // the domain" from "author typed a full-width character in the path".
          const impostors = nonWhitelisted.filter(link => {
            if (!this.isUrlWhitelisted(link.normalized, filterConfig.whitelistUrls)) return false;
            if (link.literal === null) return true;
            return this.extractHostname(link.literal) !== this.extractHostname(link.normalized);
          });
          if (impostors.length > 0) {
            reasons.push('仿冒白名单域名');
            score += 30 * impostors.length;
          }

          // Extra score for spammy TLDs — hostname only, never path/query.
          const suspicious = nonWhitelisted.filter(link => {
            const host = this.extractHostname(link.literal ?? link.normalized);
            return host !== null && SPAM_TLD_REGEX.test(host);
          });
          if (suspicious.length > 0) {
            reasons.push('可疑域名');
            score += 15 * suspicious.length;
          }
        }
      }
    }

    // 3. Invite links
    if (filterConfig.blockInviteLinks) {
      const invites = normalized.match(TG_INVITE_REGEX) || [];
      const deepLinkInvite = TG_DEEPLINK_INVITE_REGEX.test(normalized);
      if (invites.length > 0 || deepLinkInvite) {
        reasons.push(`邀请链接: ${invites.length + (deepLinkInvite ? 1 : 0)}个`);
        score += 40;
        ruleViolated = true;
      }
    }

    // 4. Phone numbers
    //
    // A contact card is a phone number by definition, whatever is in the number
    // field: it can hold a short dummy while the card links to an account.
    if (filterConfig.blockPhoneNumbers && context.contactCard) {
      reasons.push('联系人名片');
      score += 30;
      ruleViolated = true;
    } else if (filterConfig.blockPhoneNumbers) {
      const phones = normalized.match(PHONE_REGEX) || [];
      // Keep only dialable lengths: shorter is not a number anyone can call,
      // longer is an identifier that merely happens to carry separators.
      const realPhones = phones.filter(p => {
        const digits = p.replace(/\D/g, '').length;
        return digits >= PHONE_MIN_DIGITS && digits <= PHONE_MAX_DIGITS;
      });
      if (realPhones.length > 0) {
        reasons.push(`手机号: ${realPhones.length}个`);
        score += 30;
        ruleViolated = true;
      }
    }

    // The name on a contact card is an ad slot of its own, judged like a sender's
    // display name so that it is caught in groups that allow phone numbers too.
    // Contraband needs no second signal here: a member may joke about it in a
    // nickname, but nobody saves a real contact as "假币…群".
    if (context.contactCard) {
      const card = analyzeSenderName(context.contactCard.name);
      if (card.strong || card.labels.includes('违禁交易')) {
        reasons.push(`名片广告: ${card.labels.join('/')}`);
        score += BLOCK_SCORE_THRESHOLD;
      }
    }

    // 5. Built-in spam patterns (heuristics — additive, not decisive)
    for (const { pattern, weight, label } of SPAM_PATTERNS) {
      if (pattern.test(normalized)) {
        reasons.push(label);
        score += weight;
      }
    }

    // A payment ad can have no links at all: the sender's profile is the
    // destination. Name evidence is scoped to this rule so a URL, phone number
    // or custom keyword in a nickname cannot punish every innocent message.
    if (this.isPaymentPromotion(normalized, context)) {
      reasons.push('支付服务推广');
      score += BLOCK_SCORE_THRESHOLD;
    }

    if (this.isIncomeRecruitment(normalized)) {
      reasons.push('黑产招揽');
      score += BLOCK_SCORE_THRESHOLD;
    }

    if (this.isProxyResale(normalized)) {
      reasons.push('代理IP推广');
      score += BLOCK_SCORE_THRESHOLD;
    }

    // 6. Phishing-bot lures.
    //
    // An account posts "@somebot campaign_001 g17900…" — no link, no phone
    // number, nothing any rule above looks at, so it scored zero. The mention
    // routes members to a bot that runs the actual scam, and the token tells
    // the operator which spam run brought the victim in. A bot mention on its
    // own is ordinary (people invoke inline bots); a bot mention *carrying a
    // tracking payload* is not.
    const lures = this.findBotLures(normalized, context.exemptBots);
    if (lures.mentions.length > 0) {
      if (filterConfig.blockBotMentions) {
        reasons.push(`机器人链接: ${lures.mentions.length}个`);
        score += BLOCK_SCORE_THRESHOLD;
        ruleViolated = true;
      }
      if (lures.withTracking) {
        reasons.push('钓鱼机器人');
        score += 35;
      }
    }

    // 7. Ads hidden in the sender's display name, and the obfuscation that
    // goes with them. Kept apart from the patterns above so that only messages
    // which carry their own evidence (split words, a disguised discount, the
    // same line posted again and again) can be blocked on a *weak* name.
    const obfuscation: string[] = [];
    const loneHan = normalized.match(LONE_HAN_REGEX)?.length ?? 0;
    if (loneHan >= 2) {
      obfuscation.push('拆字混淆');
      // Splitting alone can be decoration ("生·日·快·乐"). Splitting that keeps an
      // ad word out of sight has no innocent reading.
      if (this.hidesAdWord(normalized)) obfuscation.push('拆字藏词');
    }
    if (DISCOUNT_HOMOPHONE_REGEX.test(normalized)) obfuscation.push('谐音规避');
    for (const label of obfuscation) {
      reasons.push(label);
      score += 15;
    }

    const repeated = (context.repeatCount ?? 0) >= REPEAT_THRESHOLD;
    const name = context.senderName !== undefined || context.senderUsername !== undefined
      ? analyzeSenderName(context.senderName, context.senderUsername)
      : null;
    let nameAd: FilterResult['nameAd'];
    if (name?.strong) {
      nameAd = 'strong';
    } else if (name && name.labels.length > 0) {
      const corroborated = obfuscation.length > 0 || repeated ||
        reasons.some(reason => HIGH_CONFIDENCE_SPAM_LABELS.has(reason));
      if (corroborated) nameAd = 'weak';
    }
    if (nameAd) {
      reasons.push(`昵称广告: ${name!.labels.join('/')}`);
      score += BLOCK_SCORE_THRESHOLD;
    }
    // The same line over and over is only held against a sender who already
    // shows another sign of advertising — regulars repeat themselves too.
    if (repeated && (nameAd || obfuscation.length > 0)) {
      reasons.push('重复发送');
      score += 15;
    }

    // 8. Quoting a post from another chat. A legitimate feature, so it only
    // adds weight — but it is how the lure above borrows credibility, by
    // quoting (or faking) an official announcement channel above the payload.
    if (context.crossChatQuote) {
      reasons.push('跨群引用');
      score += 15;
    }

    // Clamp score
    score = Math.min(score, 100);

    return {
      blocked: ruleViolated || score >= BLOCK_SCORE_THRESHOLD,
      reasons,
      score,
      ...(nameAd ? { nameAd } : {}),
    };
  }

  private isPaymentPromotion(normalized: string, context: AnalyzeContext): boolean {
    // Only this detector joins spaced-out words and strips ZWJ. Preserve the
    // normalizer's emoji handling for all existing rules.
    const compact = (value: string) => value.replace(/[\s\u200D]/g, '');
    const name = compact(normalizeForMatching(context.senderName ?? ''));
    const sellerName = PAYMENT_CARD_REGEX.test(name) && PAYMENT_SELLER_REGEX.test(name);
    const vccUsername = PAYMENT_USERNAME_REGEX.test(context.senderUsername ?? '');

    return normalized.split(CONTENT_SCAN_SEPARATOR).some(part => {
      // Line breaks end a clause for the question guard; compact() drops them.
      const statements = compact(part.replace(/\n/g, '。'));
      if (PAYMENT_CARD_REGEX.test(statements) && PAYMENT_CRYPTO_FUNDING_REGEX.test(statements) &&
        PAYMENT_SCOPE_CLAIM_REGEX.test(statements)) return true;

      const body = compact(part);
      if (!PAYMENT_USE_REGEX.test(body)) return false;
      if (PAYMENT_SERVICE_OFFER_REGEX.test(body)) return true;
      if (PAYMENT_BUNDLE_PITCH_REGEX.test(body)) return true;
      const cardInBody = PAYMENT_CARD_REGEX.test(body);
      if (!cardInBody && !vccUsername) return false;

      return PAYMENT_SUPPLY_OFFER_REGEX.test(body) || PAYMENT_BENEFIT_REGEX.test(body) ||
        // Identity alone is insufficient. A terse "专用" pitch still needs a
        // card in the body, so "GPT专用提示词" cannot trip on a VCC username.
        (cardInBody && (sellerName || vccUsername) && /[专專]用/.test(body));
    });
  }

  /**
   * Whether taking out the separators brings up an ad word that is not there in
   * the text as written ("走.私.水.果.机.低.至.七.折").
   */
  private hidesAdWord(normalized: string): boolean {
    const adWords = [
      ...NAME_AD_SIGNALS.map(signal => signal.pattern),
      ...SPAM_PATTERNS.filter(p => p.weight >= 30).map(p => p.pattern),
    ];
    return normalized.toLowerCase().split(CONTENT_SCAN_SEPARATOR).some(part => {
      const joined = part.replace(/[^\S\n]+/g, ' ').replace(WORD_SPLIT_REGEX, '');
      return adWords.some(pattern => pattern.test(joined) && !pattern.test(part));
    });
  }

  /** Someone selling proxy IPs — see "Proxy / residential-IP resellers" above. */
  private isProxyResale(normalized: string): boolean {
    return normalized.split(CONTENT_SCAN_SEPARATOR).some(part =>
      PROXY_PRODUCT_REGEX.test(part) && PROXY_COVERAGE_REGEX.test(part) &&
      PROXY_OFFER_REGEX.test(part) && !PROXY_REQUEST_REGEX.test(part));
  }

  /** A get-rich pitch plus a solicitation — see "Get-rich recruitment" above. */
  private isIncomeRecruitment(normalized: string): boolean {
    return normalized.split(CONTENT_SCAN_SEPARATOR).some(raw => {
      const part = raw.replace(INLINE_SPLIT_REGEX, '');
      if (!AD_COMMENTARY_REGEX.test(part)) {
        if (GET_RICH_CALL_REGEX.test(part)) return true;
        if (PARTNER_CALL_REGEX.test(part) &&
          (MONEY_EMOJI_REGEX.test(part) || !PARTNER_CALL_REGEX.test(raw))) return true;
      }
      if (!INCOME_OFFER_REGEX.test(part) && !ILLICIT_WORK_REGEX.test(part) && !LUXURY_REWARD_REGEX.test(part)) {
        return false;
      }
      if (PROFILE_LURE_REGEX.test(part) || PROFILE_POINTER_REGEX.test(part)) return true;
      return RECRUIT_REGEX.test(part) && !AD_COMMENTARY_REGEX.test(part);
    });
  }

  /**
   * Cheap "does this contain a link at all" probe for the new-user link delay.
   * Runs on the normalised text and covers tg:// deep links, so the delay sees
   * the same links the analyzer does.
   */
  containsLinkSignal(text: string, exemptBots?: string[]): boolean {
    if (!text) return false;
    const normalized = normalizeForMatching(text);
    return (
      normalized.match(URL_REGEX) !== null ||
      normalized.match(TG_INVITE_REGEX) !== null ||
      normalized.match(TG_DEEPLINK_REGEX) !== null ||
      // A bot mention is a link in every sense that matters: one tap opens a
      // chat with it. Leaving it out let a brand-new account send members to a
      // phishing bot straight through the new-user link delay.
      this.findBotLures(normalized, exemptBots).mentions.length > 0
    );
  }

  /**
   * Bot mentions in already-normalised text, and whether any of them is
   * followed on the same line by a tracking payload.
   */
  private findBotLures(
    normalized: string,
    exemptBots: string[] = []
  ): { mentions: string[]; withTracking: boolean } {
    const exempt = new Set(exemptBots.filter(Boolean).map(name => name.replace(/^@/, '').toLowerCase()));
    const mentions: string[] = [];
    let withTracking = false;

    for (const match of normalized.matchAll(BOT_MENTION_REGEX)) {
      const username = match[1].toLowerCase();
      if (exempt.has(username)) continue;
      mentions.push(username);

      const start = (match.index ?? 0) + match[0].length;
      const lineEnd = normalized.indexOf('\n', start);
      const rest = normalized.slice(start, lineEnd === -1 ? undefined : lineEnd);
      if (TRACKING_TOKEN_REGEX.test(rest)) withTracking = true;
    }

    return { mentions, withTracking };
  }

  /**
   * Every link in a message, in both the form the client resolves and the form
   * the patterns match.
   *
   * `literal` is the substring exactly as it was typed and is the *only* thing
   * the whitelist is ever allowed to see. `normalized` is the folded copy, which
   * is what catches full-width or zero-width-split links; a candidate that only
   * exists in that copy has no literal form the whitelist could vouch for, so it
   * carries `literal: null` and can never be exempted.
   */
  private collectLinkCandidates(
    text: string,
    normalized: string
  ): Array<{ literal: string | null; normalized: string }> {
    const candidates: Array<{ literal: string | null; normalized: string }> = [];
    // Occurrence counter, not a set: two links that fold to the same string are
    // still two links, and consuming them one by one keeps a legitimate URL from
    // vouching for an identical-looking homoglyph twin in the same message.
    //
    // Keyed on the folded *hostname*, not the whole folded URL. URL_STOP_CHARS
    // ends a raw match at a full-width character while NFKC folds that same
    // character back into ASCII, so one link could yield a truncated literal
    // ("https://example.com/") and a longer normalised twin
    // ("https://example.com/path"). Pairing on the whole string left the twin
    // unmatched, and an unmatched candidate is treated as folded-only — which
    // reported a genuinely whitelisted link as an impostor. Only the hostname
    // ever decides a verdict, so it is the right identity for pairing.
    const accountedFor = new Map<string, number>();
    const identity = (url: string): string => this.extractHostname(url) ?? url;

    for (const literal of this.matchLinks(text)) {
      const folded = normalizeForMatching(literal);
      const key = identity(folded);
      accountedFor.set(key, (accountedFor.get(key) ?? 0) + 1);
      candidates.push({ literal, normalized: folded });
    }

    for (const link of this.matchLinks(normalized)) {
      const key = identity(link);
      const pending = accountedFor.get(key) ?? 0;
      if (pending > 0) {
        accountedFor.set(key, pending - 1); // Same link, already held in literal form.
        continue;
      }
      candidates.push({ literal: null, normalized: link });
    }

    return candidates;
  }

  /** Raw link substrings of one string, with the sentence punctuation trimmed off. */
  private matchLinks(source: string): string[] {
    return [
      ...(source.match(URL_REGEX) || []),
      ...(source.match(TG_DEEPLINK_REGEX) || []),
    ].map(url => url.replace(URL_TRAILING_PUNCT_REGEX, ''));
  }

  /**
   * Reason label for blocking a forwarded message, or null to allow it.
   *
   * Only channel forwards used to be caught, which left the two origins spam
   * actually prefers — another group, and a sender who hid their account —
   * completely unfiltered. Forwards from a named user stay allowed: the origin
   * is attributable and the text still goes through analyzeText().
   */
  forwardBlockReason(origin: MessageOrigin | undefined): string | null {
    switch (origin?.type) {
      case 'channel':
        return '频道转发';
      case 'chat':
        return '群组转发';
      case 'hidden_user':
        return '匿名转发';
      default:
        return null;
    }
  }

  /**
   * Real hostname of a matched URL, lower-cased and punycoded, or null when the
   * URL cannot be parsed or is not http(s). Callers treat null as untrusted.
   */
  private extractHostname(url: string): string | null {
    try {
      // URL_REGEX also matches scheme-less "www.foo.com". The scheme test needs
      // the "//" — without it "example.com:8080" read as the scheme
      // "example.com:", so every whitelist entry or link carrying a port was
      // parsed as a non-http URL and silently treated as untrusted.
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`;
      const parsed = new URL(withScheme);
      // A domain whitelist can only vouch for web links; tg:// and friends
      // carry no comparable authority.
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
      return host || null;
    } catch {
      return null;
    }
  }

  /** Reduce an admin-typed whitelist entry ("*.a.com", "https://a.com/x") to a bare host. */
  private normalizeWhitelistDomain(entry: string): string | null {
    const trimmed = entry.trim().toLowerCase().replace(/^\*\./, '');
    if (!trimmed) return null;
    // Parsed the same way as the URL under test, so IDN entries end up in the
    // same punycode form and compare equal.
    return this.extractHostname(trimmed);
  }

  /**
   * Check if a URL is in the whitelist.
   *
   * Matching is done on the parsed hostname, exact or as a true subdomain.
   * The previous substring test let both `https://evil.com/?ref=trusted.example`
   * (whitelisted domain in the query string) and `trusted.example.attacker.com`
   * (whitelisted domain as a prefix label) skip the filter entirely.
   */
  private isUrlWhitelisted(url: string, whitelist: string[]): boolean {
    if (whitelist.length === 0) return false;
    const host = this.extractHostname(url);
    if (!host) return false; // Unparseable or non-http: cannot be vouched for.
    return whitelist.some(entry => {
      const domain = this.normalizeWhitelistDomain(entry);
      if (!domain) return false;
      // `.` guard keeps 'nottrusted.example' from matching 'trusted.example'.
      return host === domain || host.endsWith(`.${domain}`);
    });
  }

  // ── Violation tracking (Redis) ──

  /**
   * Increment violation count for a user in a group.
   * Returns the new count.
   */
  async addViolation(groupId: string, userId: string): Promise<number> {
    const key = `violations:${groupId}:${userId}`;
    // 24-hour sliding window
    return redisService.increment(key, 86400);
  }

  /**
   * Count this message towards the sender's repeat history and return how many
   * times the same text (after compaction, so "寻·手机店合作" and "寻手机店合·作" are
   * one line) has been posted by them here in the last 24h, this one included.
   * Short texts are not tracked and return 0.
   */
  async recordRepeat(groupId: string, userId: string, text: string): Promise<number> {
    const compact = compactForMatching(text);
    if (compact.length < REPEAT_MIN_COMPACT_LENGTH) return 0;
    const digest = createHash('sha1').update(compact).digest('hex').slice(0, 16);
    return redisService.increment(`repeat:${groupId}:${userId}:${digest}`, REPEAT_WINDOW_SECONDS);
  }

  /**
   * Get current violation count.
   */
  async getViolationCount(groupId: string, userId: string): Promise<number> {
    const key = `violations:${groupId}:${userId}`;
    const val = await redisService.get(key);
    return val ? parseInt(val, 10) : 0;
  }

  /**
   * Reset violations for a user in a group.
   */
  async resetViolations(groupId: string, userId: string): Promise<void> {
    const key = `violations:${groupId}:${userId}`;
    await redisService.delete(key);
  }

  /**
   * Determine action based on violation count and config.
   * Escalation: warn → mute → ban
   */
  // 'delete' was declared but never returned, which left the handler carrying a
  // branch that could not run and a label nothing ever displayed. Deleting the
  // offending message happens unconditionally; this decides what happens to the
  // sender on top of that.
  determineAction(violationCount: number, config: FilterConfig): 'warn' | 'mute' | 'ban' {
    if (config.action === 'ban') return 'ban';
    if (config.action === 'mute') {
      // Even in mute mode, escalate to ban after 2x maxWarnings
      if (violationCount >= config.maxWarnings * 2) return 'ban';
      return 'mute';
    }
    // warn mode: escalate
    if (violationCount >= config.maxWarnings * 2) return 'ban';
    if (violationCount >= config.maxWarnings) return 'mute';
    return 'warn';
  }

  /**
   * Remember when a user joined, for the new-user link delay.
   *
   * TTL follows the delay that has to be enforced instead of a fixed hour.
   * Callers that do not know the group's configured delay yet (the join handler
   * runs before the filter config is read) get the maximum supported window, so
   * no configuration can outlive its own evidence.
   */
  async recordUserJoinTime(groupId: string, userId: string, delayMinutes?: number): Promise<void> {
    const key = `jointime:${groupId}:${userId}`;
    const minutes = Math.min(
      delayMinutes && delayMinutes > 0 ? delayMinutes : MAX_JOIN_DELAY_MINUTES,
      MAX_JOIN_DELAY_MINUTES
    );
    await redisService.set(key, Date.now().toString(), minutes * 60 + JOIN_TIME_TTL_MARGIN_SECONDS);
  }

  /**
   * Is the sender still inside the "no links from newcomers" window?
   *
   * Only a recorded join time can answer this. It is written by the join guard
   * (recordUserJoinTime) with a TTL that outlives the longest configurable
   * delay, so a member with no record either joined long enough ago that the key
   * expired, joined before the bot did, or lost the record to a Redis wipe. Two
   * of those three are established members, and the third is indistinguishable
   * from them here — so no record means "not new".
   *
   * The previous version failed closed instead and used the UserGroupProfile row
   * as the durable "we already know this member" marker. That row is not written
   * on join: LevelService creates it from the XP path, and a message this filter
   * blocks never reaches the XP path. A member wrongly judged new therefore had
   * their message deleted, which prevented the very row that would have cleared
   * them — a self-sustaining warn → mute → ban loop that no amount of normal
   * behaviour could break out of. Deleting a newcomer's link is recoverable;
   * banning an established member over a missing cache entry is not.
   *
   * Nothing else is relaxed by this: newcomers still face blockUrls,
   * blockInviteLinks and the full heuristic pattern set on the same message.
   */
  async isNewUser(groupId: string, userId: string, delayMinutes: number): Promise<boolean> {
    if (delayMinutes <= 0) return false;
    const windowMs = delayMinutes * 60 * 1000;
    const key = `jointime:${groupId}:${userId}`;

    try {
      const joinTime = await redisService.get(key);
      if (joinTime) {
        const recordedAt = Number.parseInt(joinTime, 10);
        if (Number.isFinite(recordedAt)) {
          const age = Date.now() - recordedAt;
          // A timestamp in the future — clock skew between the instance that
          // wrote it and this one, or a corrupted value — produces a negative
          // age, which would satisfy `age < windowMs` for as long as the key
          // lives and hold an established member in the new-user delay
          // indefinitely. Treat anything not in the past as "not new".
          if (age < 0) {
            this.logger.warn('Join timestamp is in the future, ignoring the new-user delay', {
              groupId,
              userId,
              recordedAt,
            });
            return false;
          }
          return age < windowMs;
        }
      }
    } catch (error) {
      // A lookup failure is not evidence about the sender either way, and this
      // check runs on ordinary chat that merely contains a link.
      this.logger.warn('Join-time lookup failed, not applying the new-user link delay', error);
    }

    return false;
  }

  // ── Flood control (Redis sliding window) ──

  /**
   * Record a message and check if the user is flooding.
   * Uses a Redis sorted set with timestamps as scores for precise sliding window.
   * Returns { flooding, messageCount } where flooding = true if limit exceeded.
   *
   * A Redis failure used to throw out of here, which the message pipeline caught
   * and treated as "not flooding" — the rate limit disappeared exactly when the
   * infrastructure was already under stress. We degrade to a per-process window
   * instead: less accurate (each replica counts on its own, so the effective
   * limit is per replica) but still a limit.
   */
  async checkFlood(
    groupId: string,
    userId: string,
    config: FloodConfig
  ): Promise<{ flooding: boolean; messageCount: number }> {
    const key = `flood:${groupId}:${userId}`;
    // Housekeeping runs on every call, not only while Redis is down: the
    // fallback windows built during an outage were otherwise never collected
    // again once Redis came back.
    this.sweepLocalFloodWindows(Date.now());

    try {
      const { allowed, remaining } = await redisService.getRateLimitInfo(
        key,
        config.windowSeconds * 1000,
        config.maxMessages
      );
      const messageCount = config.maxMessages - remaining;

      // The count comes from a ZCARD issued *after* this message's own ZADD, so
      // a working counter can never report fewer than one. Zero means the
      // pipeline came back with per-command errors — a read-only replica, OOM,
      // or a WRONGTYPE key. ioredis resolves those instead of rejecting, and
      // they surface as count 0, i.e. a silent "nobody is flooding" for the
      // whole group. Catching the rejection alone was not enough.
      if (config.maxMessages > 0 && messageCount <= 0) {
        this.logger.warn('Redis flood counter returned an impossible count, using in-process window', {
          key,
          messageCount,
        });
        return this.checkFloodLocally(key, config);
      }

      return { flooding: !allowed, messageCount };
    } catch (error) {
      this.logger.warn('Redis flood counter unavailable, using in-process window', error);
      return this.checkFloodLocally(key, config);
    }
  }

  /** In-process sliding window used only while the Redis counter is unavailable. */
  private checkFloodLocally(
    key: string,
    config: FloodConfig
  ): { flooding: boolean; messageCount: number } {
    const now = Date.now();
    const windowMs = config.windowSeconds * 1000;

    const stamps = (this.localFloodWindows.get(key)?.stamps || []).filter(t => now - t < windowMs);
    stamps.push(now);
    // Cap the buffer: past the limit the exact count no longer changes the
    // verdict, and an aggressive flooder should not be able to grow it freely.
    const cap = config.maxMessages + 1;
    if (stamps.length > cap) stamps.splice(0, stamps.length - cap);
    // The window length is stored per key. The sweep used to apply whichever
    // group called it last, so a group with a 10-second window evicted the still
    // live timestamps of a group with a 300-second one.
    this.localFloodWindows.set(key, { windowMs, stamps });

    return { flooding: stamps.length > config.maxMessages, messageCount: stamps.length };
  }

  /** Drop windows that can no longer hold a live timestamp, bounding the map. */
  private sweepLocalFloodWindows(now: number): void {
    if (now - this.lastLocalFloodSweep < LOCAL_FLOOD_SWEEP_INTERVAL_MS) return;
    this.lastLocalFloodSweep = now;
    for (const [key, window] of this.localFloodWindows) {
      const newest = window.stamps[window.stamps.length - 1];
      if (newest === undefined || now - newest >= window.windowMs) {
        this.localFloodWindows.delete(key);
      }
    }
  }
}
