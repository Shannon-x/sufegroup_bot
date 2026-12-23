import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { ContentFilterHandler } from '../src/handlers/ContentFilterHandler';
import { ContentFilterService } from '../src/services/ContentFilterService';
import { describeMessage } from '../src/utils/messageSample';

/**
 * Ads in messages that have neither text nor caption.
 *
 * Reported sample (2026-12-23): two accounts took turns posting the contact
 * card below, four times in two and a half hours. The filter read only text,
 * so there was nothing to scan and no near-miss was logged either.
 */
const AD_CARD = { phone_number: '84522337104', first_name: '假币洗钱交流群🔥快递面交都可' };

describe('messages without text through the moderation handler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function moderate(message: Record<string, unknown>, filterOverrides: Record<string, unknown> = {}, repeatCount = 1) {
    const api = {
      deleteMessage: vi.fn().mockResolvedValue(true),
      restrictChatMember: vi.fn().mockResolvedValue(true),
      banChatMember: vi.fn().mockResolvedValue(true),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
    };
    const analyzer = new ContentFilterService();
    vi.spyOn(analyzer, 'addViolation').mockResolvedValue(1);
    const recordRepeat = vi.spyOn(analyzer, 'recordRepeat').mockResolvedValue(repeatCount);
    const audit = { log: vi.fn().mockResolvedValue(undefined) };
    const handler = new ContentFilterHandler({ api } as never, analyzer, audit as never);
    const nearMiss = vi.spyOn((handler as never as { logger: { info: () => void } }).logger, 'info');
    const ctx = {
      chat: { id: -1001234567890 },
      from: { id: 555, first_name: 'Héctor', last_name: 'Martinez', is_bot: false },
      message: { message_id: 42, ...message },
      api,
      deleteMessage: api.deleteMessage,
    };
    const filter = { enabled: true, blockUrls: false, newUserLinkDelay: 5, ...filterOverrides };
    const blocked = await handler.handle(ctx as never, { customSettings: { filter } } as never, false);
    const reasons: string[] = audit.log.mock.calls[0]?.[0].metadata.reasons ?? [];
    return { api, blocked, reasons, recordRepeat, nearMiss };
  }

  it('deletes the reported card with the group\'s production settings', async () => {
    const { api, blocked, reasons } = await moderate({ contact: AD_CARD });
    expect(blocked).toBe(true);
    expect(api.deleteMessage).toHaveBeenCalledOnce();
    expect(reasons).toEqual(expect.arrayContaining(['联系人名片', '名片广告: 违禁交易']));
    // The notice must not repeat the advertisement.
    expect(api.sendMessage.mock.calls.some(call => String(call[1]).includes('假币'))).toBe(false);
  });

  it('deletes the reported card even where phone numbers are allowed', async () => {
    const { blocked } = await moderate({ contact: AD_CARD }, { blockPhoneNumbers: false });
    expect(blocked).toBe(true);
  });

  it('treats a card with a dummy number as a phone number', async () => {
    const { blocked, reasons } = await moderate({ contact: { phone_number: '1', first_name: '小美', user_id: 9 } });
    expect(blocked).toBe(true);
    expect(reasons).toEqual(['联系人名片']);
  });

  it('allows an ordinary card where phone numbers are allowed, and logs it', async () => {
    const { api, blocked, nearMiss } = await moderate(
      { contact: { phone_number: '+8613812345678', first_name: '王', last_name: '师傅' } },
      { blockPhoneNumbers: false }
    );
    expect(blocked).toBe(false);
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(nearMiss).toHaveBeenCalledWith('Suspicious message allowed', expect.objectContaining({ event: 'near_miss' }));
  });

  it('reads the free-text fields of the vCard', async () => {
    const vcard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:小美\r\nTEL;MOBILE:+84522337104\r\nNOTE:加入 https://t.me/+AbCdEf123456\r\nEND:VCARD';
    const { blocked, reasons } = await moderate(
      { contact: { phone_number: '84522337104', first_name: '小美', vcard } },
      { blockPhoneNumbers: false }
    );
    expect(blocked).toBe(true);
    expect(reasons).toContain('邀请链接: 1个');
  });

  it('counts repeats of a card by its content', async () => {
    const { recordRepeat } = await moderate({ contact: AD_CARD });
    expect(recordRepeat).toHaveBeenCalledWith('-1001234567890', '555', expect.stringContaining('假币洗钱交流群'));
  });

  const poll = (question: string, options: string[]) => ({
    poll: { question, options: options.map(text => ({ text, voter_count: 0 })) },
  });

  it.each([
    ['poll', poll('一天8万多，缺几个一起猛干的兄弟', ['看我简介', '私聊'])],
    ['venue', { venue: { title: '百家乐 棋牌', address: '澳门新葡京', location: {} } }],
    ['checklist', { checklist: { title: '来和我一起做黑U', tasks: [{ id: 1, text: '看我减介' }] } }],
  ])('blocks an ad in a %s', async (_kind, message) => {
    expect((await moderate(message)).blocked).toBe(true);
  });

  it.each([
    ['yes/no poll', poll('节点要换吗', ['是', '否'])],
    ['numeric poll', poll('大家每月用多少流量', ['100 200', '500', '1000', '2000+'])],
    ['venue', { venue: { title: '星巴克', address: '上海市南京西路 1168 号', location: {} } }],
    ['checklist', { checklist: { title: '搬家', tasks: [{ id: 1, text: '买' }, { id: 2, text: '扔' }] } }],
    ['sticker', { sticker: { file_id: 'x' } }],
    ['document', { document: { file_id: 'x', file_name: 'log_2026-12230855.txt' } }],
  ])('leaves an ordinary %s alone, even when repeated', async (_kind, message) => {
    expect((await moderate(message, {}, 5)).blocked).toBe(false);
  });
});

describe('contraband wording in plain text', () => {
  const svc = new ContentFilterService();
  const config = svc.getFilterConfig({ filter: { enabled: true, blockPhoneNumbers: false } });

  it('blocks the same ad sent as text', () => {
    expect(svc.analyzeText('假币洗钱交流群🔥快递面交都可', config).blocked).toBe(true);
  });

  it.each([
    '今天收到一张假币，快递员不认',
    '银行说我洗钱，卡被冻结了',
    '买U会不会被当成洗钱啊',
    '面交还是快递都可以',
  ])('leaves an ordinary message alone: %s', (text) => {
    expect(svc.analyzeText(text, config).blocked).toBe(false);
  });
});

describe('describeMessage', () => {
  it('records what a contact card shows', () => {
    const sample = describeMessage({ message_id: 1, contact: { ...AD_CARD, user_id: 7 } } as never);
    expect(sample.contact).toEqual({ name: AD_CARD.first_name, userId: 7 });
  });
});
