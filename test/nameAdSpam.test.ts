import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ContentFilterHandler } from '../src/handlers/ContentFilterHandler';
import {
  analyzeSenderName,
  compactForMatching,
  ContentFilterService,
} from '../src/services/ContentFilterService';

/**
 * Ads carried by the sender's display name.
 *
 * Reported sample (2026-12): an account named "转-手赚-5K~6折出-水果机" posted
 * "八年老店", "寻·手机店合作", "寻·手机店合·作", "免。税。１８六.哲" every hour or two.
 * The bodies are bland or split apart, so the body-only filter let all of them
 * through, while every member read the ad in the sender line.
 */

const svc = new ContentFilterService();

function config() {
  return {
    enabled: true,
    blockUrls: true,
    blockInviteLinks: true,
    blockPhoneNumbers: true,
    blockForwards: false,
    blockBotMentions: false,
    customKeywords: [],
    whitelistUrls: [],
    newUserLinkDelay: 0,
    flood: { enabled: false },
  } as any;
}

const AD_NAME = '转-手赚-5K~6折出-水果机';

function verdict(text: string, senderName = 'Alice', repeatCount = 1, senderUsername?: string) {
  return svc.analyzeText(text, config(), { senderName, senderUsername, repeatCount });
}

describe('compactForMatching', () => {
  it.each([
    ['寻·手机店合·作', '寻手机店合作'],
    ['免。税。１８六.哲', '免税18六折'],
    [AD_NAME, '转手赚5k6折出水果机'],
    ['看我简届', '看我简介'],
  ])('%s → %s', (input, expected) => {
    expect(compactForMatching(input)).toBe(expected);
  });
});

describe('analyzeSenderName', () => {
  it('treats the reported name as a conclusive ad', () => {
    const result = analyzeSenderName(AD_NAME);
    expect(result.strong).toBe(true);
    expect(result.labels).toEqual(expect.arrayContaining(['折扣', '黑话商品', '收益承诺']));
  });

  it.each([
    '八年老店｜6折出货',
    '日赚5k 私聊',
    '免税机 一手货源',
    '水.果.机-批.发',
  ])('flags an ad name: %s', (name) => {
    expect(analyzeSenderName(name).strong).toBe(true);
  });

  // Real names of members seen in the production group, plus names that carry
  // exactly one ad-like word. None of them may be conclusive.
  it.each([
    'XuenuoAI - 卡付质保Pro Max',
    '代码主理人 | Han',
    '导组 督',
    '格 空',
    '「碧芙春WINT」',
    'Navin Navi',
    '吃土老王',
    '小张的工作室',
    '副业观察员',
    '代理商小李',
    '哲学家',
    '水果店老板',
    'Murray Chou',
  ])('does not condemn a member name: %s', (name) => {
    expect(analyzeSenderName(name).strong).toBe(false);
  });
});

describe('messages from an advertising name', () => {
  it.each(['八年老店', '寻·手机店合作', '寻·手机店合·作', '免。税。１８六.哲'])(
    'blocks every reported message: %s',
    (text) => {
      const result = verdict(text, AD_NAME);
      expect(result.blocked).toBe(true);
      expect(result.nameAd).toBe('strong');
    }
  );

  it('blocks with a single name signal only when the message corroborates it', () => {
    // One signal in the name ("老店"), a bland body: allowed.
    expect(verdict('今天天气不错', '八年老店').blocked).toBe(false);
    // Same name, a split-apart body: blocked.
    const split = verdict('寻·手机店合·作', '八年老店');
    expect(split.blocked).toBe(true);
    expect(split.nameAd).toBe('weak');
    // Same name, the same line for the third time today: blocked.
    const repeated = verdict('寻手机店合作', '八年老店', 3);
    expect(repeated.blocked).toBe(true);
    expect(repeated.reasons).toContain('重复发送');
  });
});

describe('obfuscated bodies', () => {
  it('blocks a split body with a disguised discount even from a plain name', () => {
    const result = verdict('免。税。１８六.哲');
    expect(result.blocked).toBe(true);
    expect(result.reasons).toEqual(expect.arrayContaining(['拆字混淆', '谐音规避']));
  });

  it('catches the "看我简届" profile lure on top of an income claim', () => {
    const text = '我踏马，还在抱怨大环境不好？一天5万多，保底都3万，来几个不忙的兄弟，一个月包提奔驰大G，看我简届';
    expect(verdict(text).blocked).toBe(true);
  });

  it.each([
    '好。',
    '首单享 8.8 折，邀请码 wg3UT4zO',
    '中秋 · 国庆｜双节同庆 全场 85 折',
    '卡尔·马克思的书',
    '寻·手机店合作',
    '1. 安装客户端 2. 导入订阅',
    '的/得/地 分不清',
    '八年老店',
    '我记得Gemini好像是归进Google分组还是AI分组来着',
    '看我简介里的博客',
  ])('leaves ordinary text from an ordinary name alone: %s', (text) => {
    expect(verdict(text).blocked).toBe(false);
  });

  it('does not hold repetition alone against a member', () => {
    expect(verdict('@isufe2 什么时候才稳定啊', 'Xiao kuku', 5).blocked).toBe(false);
    expect(verdict('今天节点又断了吗', 'Alice', 10).blocked).toBe(false);
  });
});

function harness(message: Record<string, unknown>, firstName = AD_NAME, repeatCount = 1) {
  const api = {
    deleteMessage: vi.fn().mockResolvedValue(true),
    restrictChatMember: vi.fn().mockResolvedValue(true),
    banChatMember: vi.fn().mockResolvedValue(true),
    sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
  };
  const audit = { log: vi.fn().mockResolvedValue(undefined) };
  const analyzer = new ContentFilterService();
  vi.spyOn(analyzer, 'addViolation').mockResolvedValue(1);
  vi.spyOn(analyzer, 'recordRepeat').mockResolvedValue(repeatCount);
  const handler = new ContentFilterHandler({ api } as never, analyzer, audit as never);
  const ctx = {
    chat: { id: -1001234567890 },
    from: { id: 555, first_name: firstName, is_bot: false },
    message: { message_id: 42, ...message },
    api,
    deleteMessage: api.deleteMessage,
  };
  const filter = analyzer.getFilterConfig({ filter: { enabled: true, newUserLinkDelay: 0 } });
  const run = () => handler.handle(ctx as never, { customSettings: { filter } } as never, false);
  return { api, audit, run };
}

describe('advertising names through the moderation handler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deletes and bans on the first bland message, without echoing the name', async () => {
    const h = harness({ text: '八年老店' });
    expect(await h.run()).toBe(true);
    expect(h.api.deleteMessage).toHaveBeenCalledOnce();
    expect(h.api.banChatMember).toHaveBeenCalledOnce();
    const notices = h.api.sendMessage.mock.calls.map(call => String(call[1]));
    expect(notices.some(n => n.includes('水果机'))).toBe(false);
    expect(notices.some(n => n.includes('多次'))).toBe(false);
  });

  it('also removes a sticker with no text at all', async () => {
    const h = harness({ sticker: { file_id: 'x' } });
    expect(await h.run()).toBe(true);
    expect(h.api.banChatMember).toHaveBeenCalledOnce();
  });

  it('uses the group\'s normal escalation for a corroborated weak name', async () => {
    const h = harness({ text: '寻手机店合作' }, '八年老店', 3);
    expect(await h.run()).toBe(true);
    expect(h.api.deleteMessage).toHaveBeenCalledOnce();
    expect(h.api.banChatMember).not.toHaveBeenCalled();
  });

  it('leaves an ordinary member alone', async () => {
    const h = harness({ text: '八年老店' }, 'Alice');
    expect(await h.run()).toBe(false);
    expect(h.api.deleteMessage).not.toHaveBeenCalled();
  });
});
