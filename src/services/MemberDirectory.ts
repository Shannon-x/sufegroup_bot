import { config } from '../config/config';
import { Logger } from '../utils/logger';
import { createMtprotoClient, MtprotoClient } from '../utils/mtprotoClient';

const CONNECT_TIMEOUT_MS = 60 * 1000;
const LIST_TIMEOUT_MS = 5 * 60 * 1000;
const CALL_TIMEOUT_MS = 60 * 1000;

export interface ListedMember {
  deleted: boolean;
  /** False for administrators, whom a bot cannot remove. */
  removable: boolean;
}

export interface MemberDirectory {
  /** Current members keyed by user id. Telegram caps the list at about 10,000. */
  list(groupId: string): Promise<Map<string, ListedMember>>;
  ban(groupId: string, userId: string): Promise<void>;
  unban(groupId: string, userId: string): Promise<void>;
  close(): Promise<void>;
}

/** The client retries lost connections forever, so every wait needs a limit. */
async function withTimeout<T>(what: string, ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads complete member lists over MTProto, Telegram's client protocol, which
 * bots may use alongside the HTTP Bot API and which, unlike it, can list the
 * members of a group the bot administers.
 *
 * It signs in with the bot's own token but needs an api_id/api_hash pair, which
 * only a person can obtain. The session lives in memory for a single sweep.
 */
class MtprotoMemberDirectory implements MemberDirectory {
  constructor(private client: MtprotoClient) {}

  async list(groupId: string): Promise<Map<string, ListedMember>> {
    const read = async () => {
      const members = new Map<string, ListedMember>();
      for await (const member of this.client.iterChatMembers(Number(groupId), { type: 'all' })) {
        if (!member.isMember) continue;
        members.set(String(member.user.id), {
          deleted: member.user.isDeleted,
          removable: member.status === 'member' || member.status === 'restricted',
        });
      }
      return members;
    };
    return withTimeout('Listing members', LIST_TIMEOUT_MS, read());
  }

  async ban(groupId: string, userId: string): Promise<void> {
    await withTimeout(
      'Removing member',
      CALL_TIMEOUT_MS,
      this.client.banChatMember({ chatId: Number(groupId), participantId: Number(userId) })
    );
  }

  async unban(groupId: string, userId: string): Promise<void> {
    await withTimeout(
      'Lifting ban',
      CALL_TIMEOUT_MS,
      this.client.unbanChatMember({ chatId: Number(groupId), participantId: Number(userId) })
    );
  }

  async close(): Promise<void> {
    await withTimeout('Disconnecting', CALL_TIMEOUT_MS, this.client.destroy());
  }
}

/** Null when no api_id/api_hash is configured, or when Telegram cannot be reached. */
export async function openMemberDirectory(): Promise<MemberDirectory | null> {
  const credentials = config.bot.mtproto;
  if (!credentials) return null;

  const logger = new Logger('MemberDirectory');
  let directory: MemberDirectory | null = null;
  try {
    const client = await createMtprotoClient(credentials);
    directory = new MtprotoMemberDirectory(client);
    await withTimeout('Signing in', CONNECT_TIMEOUT_MS, client.start({ botToken: config.bot.token }));
    return directory;
  } catch (error) {
    logger.error('Could not open the member list, checking known members only', {
      error: error instanceof Error ? error.message : String(error),
    });
    await directory?.close().catch(() => undefined);
    return null;
  }
}
