import { describe, it, expect, vi } from 'vitest';
import { ContentFilterHandler } from '../src/handlers/ContentFilterHandler';
import { MembershipHandler } from '../src/handlers/MembershipHandler';
import { ContentFilterService } from '../src/services/ContentFilterService';

/**
 * Ads from 2026-12-25 that stayed up in the production group.
 *
 * Two accounts split every word apart ("走.私.水.果.机"), which only ever scored
 * 15 however much of the text was split. A third posted 12 short lines and a
 * fourth sold proxy IPs, both in words no rule knew, so they scored zero.
 */

const svc = new ContentFilterService();

const config = {
  enabled: true,
  blockUrls: false,
  blockInviteLinks: true,
  blockPhoneNumbers: true,
  blockForwards: false,
  blockBotMentions: false,
  customKeywords: [],
  whitelistUrls: [],
  newUserLinkDelay: 0,
  action: 'warn',
  muteDuration: 60,
  maxWarnings: 3,
  flood: { enabled: false },
} as any;

const analyze = (text: string, senderName = 'Alice', repeatCount = 1) =>
  svc.analyzeText(text, config, { senderName, repeatCount });

describe('words split apart', () => {
  it.each([
    '做.手.机.的.朋.友，走.私.水.果.机.招.代.里',
    '招.代.里.出.货，走.私.水.果.机.低.至.七.折',
    '六.折..出.水.果.机，正.品.全.新.批.发.价',
    '走。私。水。果。机',
    '水 · 果 · 机 · 批 · 发',
  ])('blocks on the first post: %s', (text) => {
    const result = analyze(text);
    expect(result.blocked).toBe(true);
    expect(result.reasons).toContain('拆字藏词');
  });

  it.each([
    '生·日·快·乐',
    '恭.喜.发.财',
    '的/得/地 分不清',
    '东/南/西/北 哪个节点快',
    '第一、手、脚、头都疼',
    '好.的.谢.谢',
    '1. 安装客户端 2. 导入订阅',
    '首单享 8.8 折，邀请码 wg3UT4zO',
    '卡尔·马克思的书',
  ])('leaves decoration and lists alone: %s', (text) => {
    expect(analyze(text).blocked).toBe(false);
  });
});

describe('short recruiting lines', () => {
  it.each([
    '①小時.2q🥰 小.白轻松上手',
    '一小时2千，小白轻松上手',
    '找想干.事的兄弟.合.作💰',
    '找想干.事的兄弟.合.作',
    '找想干事的兄弟合作💰',
    '想上岸的来 稳',
    '想搞钱的找我',
  ])('blocks: %s', (text) => {
    const result = analyze(text, 'Vk');
    expect(result.blocked).toBe(true);
    expect(result.reasons).toContain('黑产招揽');
  });

  it.each([
    '想上岸的来考公群',
    '想赚钱的来源有很多',
    '我也想上岸',
    '找几个兄弟一起合作拼车💰',
    '找个兄弟合作开发一个插件',
    '这个面板小白轻松上手',
    '一小时用了2千次请求',
    '一小时2k次请求，小白也能上手',
    '每小时2个QQ群在问，新手快速上手文档在哪',
    '又是“想上岸的来”这种骗子',
    '手机.充电器都带了',
  ])('leaves members alone: %s', (text) => {
    expect(analyze(text).blocked).toBe(false);
  });
});

describe('proxy IP resellers', () => {
  it.each([
    '全球230+国家动态静态住宅IP | 原生纯净，无网关限制，支持免费测试',
    '海外住宅IP，覆盖190个国家，满足各种需求，可试用',
  ])('blocks: %s', (text) => {
    const result = analyze(text);
    expect(result.blocked).toBe(true);
    expect(result.reasons).toContain('代理IP推广');
  });

  it.each([
    '这个是原生住宅IP吗',
    '美国备用家宽三这条线路是日本大阪IP哎……',
    '有没有支持免费测试的全球住宅IP',
    '求一个全球住宅IP，最好可以试用',
    '全球这么多国家，住宅IP支持测试吗？',
    '静态住宅IP比动态的稳定',
  ])('leaves network talk alone: %s', (text) => {
    expect(analyze(text).blocked).toBe(false);
  });
});

it('logs a line in unknown wording once it keeps coming back', async () => {
  const run = async (repeatCount: number) => {
    const service = new ContentFilterService();
    vi.spyOn(service, 'getFilterConfig').mockReturnValue(config);
    vi.spyOn(service, 'recordRepeat').mockResolvedValue(repeatCount);
    const handler = new ContentFilterHandler({ api: {} } as any, service, { log: vi.fn() } as any);
    const info = vi.spyOn((handler as any).logger, 'info').mockImplementation(() => undefined);
    const ctx = {
      chat: { id: -100, type: 'supergroup' },
      from: { id: 7, first_name: 'Vk' },
      me: { id: 1, username: 'guard_bot' },
      message: { message_id: 9, text: '换了一种没见过的说法' },
    } as any;
    expect(await handler.handle(ctx, { customSettings: {} } as any, false)).toBe(false);
    return info.mock.calls.filter(([, meta]) => (meta as any)?.event === 'near_miss').length;
  };
  expect(await run(2)).toBe(0);
  expect(await run(3)).toBe(1);
});

describe('muting someone who is not in the group', () => {
  const user = { id: 7, is_bot: false, first_name: 'Vk' };
  const update = (oldMember: object, newMember: object) => ({
    update: {
      chat_member: {
        chat: { id: -100, type: 'supergroup', title: 'G' },
        from: { id: 42 },
        old_chat_member: { user, ...oldMember },
        new_chat_member: { user, ...newMember },
      },
    },
    me: { id: 42 },
  }) as any;

  const joins = async (oldMember: object, newMember: object) => {
    const verification = { getPendingSession: vi.fn().mockResolvedValue(null) };
    const handler = new MembershipHandler(
      {} as any, {} as any, {} as any, verification as any, {} as any, {} as any, {} as any
    );
    const join = vi.spyOn(handler, 'processNewMember').mockResolvedValue(undefined);
    await handler.handleChatMemberUpdate(update(oldMember, newMember), new Map());
    return join.mock.calls.length;
  };

  const muted = { status: 'restricted', can_send_messages: false };

  it('is not a join, so no verification timeout lifts the mute', async () => {
    expect(await joins({ status: 'left' }, { ...muted, is_member: false })).toBe(0);
    expect(await joins({ ...muted, is_member: false }, { ...muted, is_member: false })).toBe(0);
  });

  it('still verifies real joins', async () => {
    expect(await joins({ status: 'left' }, { status: 'member' })).toBe(1);
    expect(await joins({ status: 'left' }, { ...muted, is_member: true })).toBe(1);
    expect(await joins({ ...muted, is_member: false }, { ...muted, is_member: true })).toBe(1);
  });
});
