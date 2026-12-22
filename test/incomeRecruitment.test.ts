import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ContentFilterHandler } from '../src/handlers/ContentFilterHandler';
import { ContentFilterService } from '../src/services/ContentFilterService';

/**
 * Get-rich recruitment ads with no link, phone number or contact.
 *
 * Reported sample (2026-12-21): one account posted the two messages below, the
 * second one twice. Each scored 25 on the income claim alone, five short of the
 * threshold, because "看我减介" / "看我剪接" were not recognised as 看我简介.
 */
const REPORTED = [
  '我生吃你妈骨灰 有绿色项目不做？  还在这吹牛？  来和我一起做黑U，  一天5万多轻轻松松 看我减介',
  '操他妈的，还有几个月过年了，一天8万多，保底6万，缺几个一起猛干的兄弟，奔驰直接提，不说废话，看我剪接',
];
const SENDER = '笔🍀落💖🐬';

const svc = new ContentFilterService();
const config = svc.getFilterConfig({ filter: { enabled: true, newUserLinkDelay: 0 } });
const analyze = (text: string) => svc.analyzeText(text, config, { senderName: SENDER, repeatCount: 1 });

describe('income recruitment ads', () => {
  it.each(REPORTED)('blocks the reported message: %s', (text) => {
    const result = analyze(text);
    expect(result.blocked).toBe(true);
    expect(result.reasons).toEqual(expect.arrayContaining(['主页引流', '黑产招揽']));
  });

  it.each([
    // The next respelling of 简介, and the same pitch without any profile lure.
    '一天8万多，保底6万，缺几个一起猛干的兄弟，看我箭街',
    '一天8w，缺几个兄弟一起猛干',
    '每天稳赚5000，看我·减·介',
    '一天５万多，看 我 简 介',
    '保底3万，点我头像',
    // No income figure at all.
    '来和我一起做黑U，轻轻松松，看我jj',
    '缺几个兄弟，奔驰直接提，看我捡姐',
    '跟我干一天5万，不骗人',
  ])('blocks a variant: %s', (text) => {
    expect(analyze(text).reasons).toContain('黑产招揽');
    expect(analyze(text).blocked).toBe(true);
  });

  it.each([
    // Complaints and swearing seen in the same group.
    '挂逼了，浪费我2次5h额度',
    '感觉节点确实出问题了 老板在吗 修一修吧',
    '操他妈的，又断了，一天断八次',
    // One half only: calling people together, or talking about money.
    '来几个兄弟一起拼车，还差两个',
    '收到黑U了怎么办，交易所会冻结吗',
    '昨天刚提了奔驰，来几个兄弟一起庆祝',
    // Usage and losses are not income.
    '一天5万token够用吗，缺几个兄弟一起拼车',
    '一天亏几万，跟我一起搞这个的都亏惨了',
    '每天1000G流量，来几个兄弟帮我测速',
    '每天5000次请求够不够，跟我一起做测试',
    // Mocking the ad.
    '那个人说一天8万缺几个兄弟，骗子吧',
    // Real words that sound like 简介.
    '看我剪接的视频怎么样',
    '你看我建节点的教程就行',
    '看我简介里的博客',
  ])('leaves an ordinary message alone: %s', (text) => {
    const result = analyze(text);
    expect(result.reasons).not.toContain('黑产招揽');
    expect(result.blocked).toBe(false);
  });

  it('does not let a quoted half complete the pitch', () => {
    expect(analyze('来几个兄弟一起拼车\n|\n一天8万多').reasons).not.toContain('黑产招揽');
  });
});

describe('income recruitment through the moderation handler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function moderate(text: string) {
    const api = {
      deleteMessage: vi.fn().mockResolvedValue(true),
      restrictChatMember: vi.fn().mockResolvedValue(true),
      banChatMember: vi.fn().mockResolvedValue(true),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
    };
    const analyzer = new ContentFilterService();
    vi.spyOn(analyzer, 'addViolation').mockResolvedValue(1);
    vi.spyOn(analyzer, 'recordRepeat').mockResolvedValue(1);
    const audit = { log: vi.fn().mockResolvedValue(undefined) };
    const handler = new ContentFilterHandler({ api } as never, analyzer, audit as never);
    const ctx = {
      chat: { id: -1001234567890 },
      from: { id: 555, first_name: SENDER, is_bot: false },
      message: { message_id: 42, text },
      api,
      deleteMessage: api.deleteMessage,
    };
    const blocked = await handler.handle(ctx as never, { customSettings: { filter: config } } as never, false);
    return { api, blocked };
  }

  it.each(REPORTED)('deletes the reported message: %s', async (text) => {
    const { api, blocked } = await moderate(text);
    expect(blocked).toBe(true);
    expect(api.deleteMessage).toHaveBeenCalledOnce();
    // Default action is 'warn': the group's own escalation decides the rest.
    expect(api.banChatMember).not.toHaveBeenCalled();
  });

  it('does not touch a swearing member', async () => {
    const { api, blocked } = await moderate('挂逼了，浪费我2次5h额度');
    expect(blocked).toBe(false);
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });
});
