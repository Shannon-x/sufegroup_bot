import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = {
  start: vi.fn(),
  destroy: vi.fn(),
  iterChatMembers: vi.fn(),
  banChatMember: vi.fn(),
  unbanChatMember: vi.fn(),
};
const createMtprotoClient = vi.hoisted(() => vi.fn());
vi.mock('../src/utils/mtprotoClient', () => ({ createMtprotoClient }));

function member(id: number, status: string, overrides: Record<string, unknown> = {}) {
  return { user: { id, isDeleted: false, ...overrides }, status, isMember: overrides.isMember ?? true };
}

async function open() {
  const { openMemberDirectory } = await import('../src/services/MemberDirectory');
  return openMemberDirectory();
}

beforeEach(() => {
  vi.resetModules();
  for (const fn of [...Object.values(client), createMtprotoClient]) fn.mockReset();
  createMtprotoClient.mockResolvedValue(client);
  client.start.mockResolvedValue({});
  client.destroy.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('openMemberDirectory', () => {
  it('does nothing without api credentials', async () => {
    expect(await open()).toBeNull();
    expect(createMtprotoClient).not.toHaveBeenCalled();
  });

  it('signs in as the bot', async () => {
    vi.stubEnv('TELEGRAM_API_ID', '12345');
    vi.stubEnv('TELEGRAM_API_HASH', 'hash');

    expect(await open()).not.toBeNull();
    expect(createMtprotoClient).toHaveBeenCalledWith({ apiId: 12345, apiHash: 'hash' });
    expect(client.start).toHaveBeenCalledWith({ botToken: process.env.BOT_TOKEN });
  });

  it('reports no directory, and disconnects, when signing in fails or hangs', async () => {
    vi.stubEnv('TELEGRAM_API_ID', '12345');
    vi.stubEnv('TELEGRAM_API_HASH', 'hash');

    client.start.mockRejectedValueOnce(new Error('API_ID_INVALID'));
    expect(await open()).toBeNull();
    expect(client.destroy).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    client.start.mockReturnValueOnce(new Promise(() => undefined));
    const hanging = open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await hanging).toBeNull();
    expect(client.destroy).toHaveBeenCalledTimes(2);
  });
});

describe('list', () => {
  it('keeps current members only and marks administrators as not removable', async () => {
    vi.stubEnv('TELEGRAM_API_ID', '12345');
    vi.stubEnv('TELEGRAM_API_HASH', 'hash');
    client.iterChatMembers.mockImplementation(async function* () {
      yield member(1, 'member');
      yield member(2, 'member', { isDeleted: true });
      yield member(3, 'restricted', { isDeleted: true });
      yield member(4, 'restricted', { isDeleted: true, isMember: false });
      yield member(5, 'admin', { isDeleted: true });
      yield member(6, 'creator');
    });

    const directory = await open();
    expect(Object.fromEntries(await directory!.list('-1001'))).toEqual({
      1: { deleted: false, removable: true },
      2: { deleted: true, removable: true },
      3: { deleted: true, removable: true },
      5: { deleted: true, removable: false },
      6: { deleted: false, removable: false },
    });
    expect(client.iterChatMembers).toHaveBeenCalledWith(-1001, { type: 'all' });
  });
});

describe('credentials', () => {
  it.each([
    ['only the id', '12345', ''],
    ['only the hash', '', 'hash'],
    ['a non-numeric id', 'abc', 'hash'],
  ])('rejects %s', async (_label, id, hash) => {
    vi.stubEnv('TELEGRAM_API_ID', id);
    vi.stubEnv('TELEGRAM_API_HASH', hash);
    await expect(import('../src/config/config')).rejects.toThrow(/TELEGRAM_API_/);
  });

  it('accepts both left empty', async () => {
    vi.stubEnv('TELEGRAM_API_ID', '');
    vi.stubEnv('TELEGRAM_API_HASH', '');
    const { config } = await import('../src/config/config');
    expect(config.bot.mtproto).toBeNull();
  });
});
