import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrammyError } from 'grammy';

/**
 * Tests for the daily removal of deleted accounts.
 *
 * Removing a member is visible and, for a customer group, expensive to get
 * wrong. Most of these therefore pin down who must *not* be removed.
 */

const query = vi.fn();
const groupFind = vi.fn();

vi.mock('../src/config/database', () => ({
  AppDataSource: {
    query: (...args: unknown[]) => query(...args),
    getRepository: () => ({ find: groupFind }),
  },
}));

const { DeletedAccountService, isDeletedAccount } = await import('../src/services/DeletedAccountService');
const { SchedulerService } = await import('../src/services/SchedulerService');
const { SettingsCommand } = await import('../src/commands/SettingsCommand');
const { redisService } = await import('../src/services/RedisService');

const GROUP = '-1001';
const BOT_ID = 999;

const live = (id: number) => ({ id, is_bot: false, first_name: `用户${id}` });
const deleted = (id: number) => ({ id, is_bot: false, first_name: '' });

function apiError(code: number, description: string) {
  return new GrammyError('call failed', { ok: false, error_code: code, description }, 'getChatMember', {});
}

/** `members` maps user id → chat member, or an Error for the lookup to throw. */
function setup(
  members: Record<string, any>,
  options: { customSettings?: any; self?: any; directory?: any } = {}
) {
  const api = {
    getMe: vi.fn(async () => ({ id: BOT_ID })),
    getChatMember: vi.fn(async (_chatId: number, userId: number) => {
      if (userId === BOT_ID) {
        return options.self ?? { status: 'administrator', can_restrict_members: true };
      }
      const member = members[userId];
      if (member instanceof Error) throw member;
      return member;
    }),
    banChatMember: vi.fn(async () => true),
    unbanChatMember: vi.fn(async () => true),
  };
  const groupService = { getSettings: vi.fn(async () => ({ customSettings: options.customSettings ?? null })) };
  const levelService = { markInactive: vi.fn(async () => undefined) };
  const auditService = { log: vi.fn(async () => undefined) };
  query.mockResolvedValue(Object.keys(members).map((userId) => ({ userId })));

  const openDirectory = vi.fn(async () => options.directory ?? null);
  const service = new DeletedAccountService(
    groupService as any, levelService as any, auditService as any, openDirectory
  );
  const sweep = async () => {
    const pending = service.sweepGroup({ api } as any, GROUP, options.directory ?? null);
    await vi.runAllTimersAsync();
    return pending;
  };
  return { api, levelService, auditService, service, sweep };
}

/** A complete member list, as read over MTProto. */
function makeDirectory(members: Record<string, { deleted: boolean; removable: boolean }>) {
  return {
    list: vi.fn(async () => new Map(Object.entries(members))),
    ban: vi.fn(async () => undefined),
    unban: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  query.mockReset();
  groupFind.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('isDeletedAccount', () => {
  it('recognises the shape Telegram reports for a deleted account', () => {
    expect(isDeletedAccount(deleted(1))).toBe(true);
  });

  it.each([
    ['an ordinary user', live(1)],
    ['a blank-looking name', { id: 1, is_bot: false, first_name: '\u3164' }],
    ['someone who named themselves "Deleted Account"', { id: 1, is_bot: false, first_name: 'Deleted Account' }],
    ['an account that still has a username', { ...deleted(1), username: 'someone' }],
    ['a bot', { id: 1, is_bot: true, first_name: '' }],
  ])('does not match %s', (_label, user) => {
    expect(isDeletedAccount(user as any)).toBe(false);
  });
});

describe('sweepGroup', () => {
  it('removes deleted members, muted ones included, and nobody else', async () => {
    const { api, auditService, levelService, sweep } = setup({
      1: { status: 'member', user: live(1) },
      2: { status: 'member', user: deleted(2) },
      3: { status: 'restricted', is_member: true, user: deleted(3) },
      4: { status: 'restricted', is_member: true, user: live(4) },
    });

    expect(await sweep()).toEqual({
      listed: 0, checked: 4, present: 4, found: 2, removed: 2, unresolved: 0,
    });
    expect(api.banChatMember.mock.calls).toEqual([[-1001, 2], [-1001, 3]]);
    expect(api.unbanChatMember).toHaveBeenCalledTimes(2);
    expect(levelService.markInactive.mock.calls).toEqual([['2', GROUP], ['3', GROUP]]);
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: '2', action: 'user_kicked', metadata: { reason: 'deleted_account' } })
    );
  });

  it('leaves administrators and people who are already gone alone', async () => {
    const { api, levelService, sweep } = setup({
      1: { status: 'administrator', user: deleted(1) },
      2: { status: 'creator', user: deleted(2) },
      3: { status: 'left', user: deleted(3) },
      4: { status: 'kicked', user: deleted(4) },
      5: { status: 'restricted', is_member: false, user: deleted(5) },
    });

    expect(await sweep()).toMatchObject({ present: 2, found: 0, removed: 0 });
    expect(api.banChatMember).not.toHaveBeenCalled();
    // The ones who left no longer belong on the leaderboard.
    expect(levelService.markInactive.mock.calls.map(([userId]: any) => userId)).toEqual(['3', '4', '5']);
  });

  it('never treats a failed lookup as a deleted account, and carries on', async () => {
    const { api, sweep } = setup({
      1: apiError(400, 'Bad Request: member not found'),
      2: apiError(400, 'Bad Request: PARTICIPANT_ID_INVALID'),
      3: { status: 'member', user: deleted(3) },
    });

    expect(await sweep()).toMatchObject({ checked: 3, unresolved: 2, removed: 1 });
    expect(api.banChatMember.mock.calls).toEqual([[-1001, 3]]);
  });

  it('gives up without removing anyone when Telegram keeps failing', async () => {
    const down = apiError(502, 'Bad Gateway');
    const { api, sweep } = setup({
      1: { status: 'member', user: deleted(1) },
      2: down, 3: down, 4: down, 5: down, 6: down, 7: down,
    });

    expect(await sweep()).toMatchObject({ checked: 6, skipped: 'telegram_unavailable' });
    expect(api.banChatMember).not.toHaveBeenCalled();
  });

  it('refuses an implausible mass removal', async () => {
    const members: Record<string, any> = { 100: { status: 'member', user: live(100) } };
    for (let id = 1; id <= 21; id++) members[id] = { status: 'member', user: deleted(id) };
    const { api, sweep } = setup(members);

    expect(await sweep()).toMatchObject({ found: 21, removed: 0, skipped: 'sanity_limit' });
    expect(api.banChatMember).not.toHaveBeenCalled();
  });

  it('keeps going when one removal is refused, and does not report it as done', async () => {
    const { api, auditService, sweep } = setup({
      1: { status: 'member', user: deleted(1) },
      2: { status: 'member', user: deleted(2) },
    });
    api.banChatMember.mockRejectedValueOnce(apiError(400, 'Bad Request: not enough rights'));

    expect(await sweep()).toMatchObject({ found: 2, removed: 1 });
    expect(auditService.log).toHaveBeenCalledTimes(1);
  });

  it('looks nobody up when the group switched it off', async () => {
    const { api, sweep } = setup(
      { 1: { status: 'member', user: deleted(1) } },
      { customSettings: { removeDeletedAccounts: false } }
    );
    expect(await sweep()).toMatchObject({ checked: 0, skipped: 'disabled' });
    expect(api.getChatMember).not.toHaveBeenCalled();
  });

  it('looks nobody up without the right to remove members', async () => {
    const { sweep } = setup(
      { 1: { status: 'member', user: deleted(1) } },
      { self: { status: 'administrator', can_restrict_members: false } }
    );
    expect(await sweep()).toMatchObject({ checked: 0, skipped: 'no_permission' });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('sweepGroup with a complete member list', () => {
  it('removes deleted members the bot has never seen', async () => {
    const directory = makeDirectory({
      50: { deleted: true, removable: true },
      51: { deleted: true, removable: false },
      52: { deleted: false, removable: true },
    });
    const { api, auditService, levelService, sweep } = setup({}, { directory });

    expect(await sweep()).toEqual({
      listed: 3, checked: 0, present: 3, found: 1, removed: 1, unresolved: 0,
    });
    expect(directory.ban.mock.calls).toEqual([[GROUP, '50']]);
    expect(directory.unban.mock.calls).toEqual([[GROUP, '50']]);
    expect(api.banChatMember).not.toHaveBeenCalled();
    expect(levelService.markInactive).toHaveBeenCalledWith('50', GROUP);
    expect(auditService.log).toHaveBeenCalledTimes(1);
  });

  it('still looks up known users the list left out, and only those', async () => {
    const directory = makeDirectory({ 1: { deleted: false, removable: true } });
    const { api, sweep } = setup(
      {
        1: { status: 'member', user: live(1) },
        2: { status: 'member', user: deleted(2) },
        3: { status: 'left', user: live(3) },
      },
      { directory }
    );

    expect(await sweep()).toMatchObject({ listed: 1, checked: 2, present: 2, removed: 1 });
    expect(api.getChatMember).not.toHaveBeenCalledWith(-1001, 1);
    expect(api.banChatMember.mock.calls).toEqual([[-1001, 2]]);
    expect(directory.ban).not.toHaveBeenCalled();
  });

  it('falls back to known users when the list cannot be read', async () => {
    const directory = makeDirectory({});
    directory.list.mockRejectedValue(new Error('CHAT_ADMIN_REQUIRED'));
    const { api, sweep } = setup({ 1: { status: 'member', user: deleted(1) } }, { directory });

    expect(await sweep()).toMatchObject({ listed: 0, checked: 1, removed: 1 });
    expect(api.banChatMember.mock.calls).toEqual([[-1001, 1]]);
  });

  it('applies the sanity limit to listed members too', async () => {
    const members: Record<string, any> = { 100: { deleted: false, removable: true } };
    for (let id = 1; id <= 21; id++) members[id] = { deleted: true, removable: true };
    const directory = makeDirectory(members);
    const { sweep } = setup({}, { directory });

    expect(await sweep()).toMatchObject({ found: 21, removed: 0, skipped: 'sanity_limit' });
    expect(directory.ban).not.toHaveBeenCalled();
  });
});

describe('sweepAllGroups', () => {
  it('signs in once for all groups and always signs out', async () => {
    const directory = makeDirectory({});
    const { service } = setup({}, { directory });
    groupFind.mockResolvedValue([{ id: '-1' }, { id: '-2' }]);
    const sweepGroup = vi.spyOn(service, 'sweepGroup').mockRejectedValue(new Error('boom'));

    await service.sweepAllGroups({} as any);
    expect(sweepGroup.mock.calls.map(([, , used]) => used)).toEqual([directory, directory]);
    expect(directory.close).toHaveBeenCalledTimes(1);
  });

  it('continues with the next group when one fails', async () => {
    const { service } = setup({});
    groupFind.mockResolvedValue([{ id: '-1' }, { id: '-2' }]);
    const sweepGroup = vi
      .spyOn(service, 'sweepGroup')
      .mockRejectedValueOnce(new Error('database hiccup'))
      .mockResolvedValueOnce({ listed: 0, checked: 0, present: 0, found: 0, removed: 0, unresolved: 0 });

    await service.sweepAllGroups({} as any);
    expect(sweepGroup.mock.calls.map(([, groupId]) => groupId)).toEqual(['-1', '-2']);
  });
});

describe('daily schedule', () => {
  function makeScheduler() {
    const scheduler: any = new SchedulerService({ getBot: () => ({}) } as any);
    scheduler.deletedAccountService = { sweepAllGroups: vi.fn(async () => undefined) };
    return scheduler;
  }

  it('sweeps at 04:00 Beijing time, once a day', async () => {
    const scheduler = makeScheduler();
    const lock = vi.spyOn(redisService, 'acquireLockStrict').mockResolvedValueOnce(true).mockResolvedValue(false);

    await scheduler.sweepDeletedAccounts(new Date('2026-12-22T19:59:00Z'));
    expect(lock).not.toHaveBeenCalled();

    await scheduler.sweepDeletedAccounts(new Date('2026-12-22T20:05:00Z'));
    await scheduler.sweepDeletedAccounts(new Date('2026-12-22T20:15:00Z'));
    expect(scheduler.deletedAccountService.sweepAllGroups).toHaveBeenCalledTimes(1);
  });

  it('does not sweep when Redis cannot say whether today is done', async () => {
    const scheduler = makeScheduler();
    vi.spyOn(redisService, 'acquireLockStrict').mockRejectedValue(new Error('Redis down'));

    await expect(scheduler.sweepDeletedAccounts(new Date('2026-12-22T20:05:00Z'))).rejects.toThrow('Redis down');
    expect(scheduler.deletedAccountService.sweepAllGroups).not.toHaveBeenCalled();
  });
});

describe('/settings set removeDeletedAccounts', () => {
  it('changes only its own key', async () => {
    const groupService = {
      getSettings: vi.fn(async () => ({ customSettings: { filter: { enabled: true }, customTitles: ['x'] } })),
      updateSettings: vi.fn(async () => undefined),
    };
    const auditService = { log: vi.fn(async () => undefined) };
    const command: any = new SettingsCommand({} as any, {} as any, groupService as any, {} as any, auditService as any);

    await command.setSetting({ reply: vi.fn(), from: { id: 1 } }, GROUP, ['removeDeletedAccounts', 'false']);
    expect(groupService.updateSettings).toHaveBeenCalledWith(GROUP, {
      customSettings: { filter: { enabled: true }, customTitles: ['x'], removeDeletedAccounts: false },
    });
  });
});
