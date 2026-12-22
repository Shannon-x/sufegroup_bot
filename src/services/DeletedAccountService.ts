import { Bot, GrammyError } from 'grammy';
import { ChatMember, User as TelegramUser } from 'grammy/types';
import { AppDataSource } from '../config/database';
import { Group } from '../entities/Group';
import { Logger } from '../utils/logger';
import { AuditService } from './AuditService';
import { GroupService } from './GroupService';
import { LevelService } from './LevelService';

/** Pause between lookups: a sweep is background work and must not crowd out moderation. */
const LOOKUP_INTERVAL_MS = 50;

/** Consecutive non-400 failures after which Telegram is considered unavailable. */
const MAX_CONSECUTIVE_FAILURES = 5;

/**
 * Sanity limit. Removing members in bulk rests entirely on how Telegram renders
 * a deleted account, so if a sweep suddenly claims that more than half of the
 * group is gone, the likelier explanation is that Telegram's answers changed.
 * Small groups are exempt because a couple of accounts is already "half".
 */
const SANITY_MIN_REMOVALS = 20;
const SANITY_MAX_SHARE = 0.5;

export interface SweepResult {
  /** Known users looked up. */
  checked: number;
  /** Of those, still in the group. */
  present: number;
  /** Deleted accounts found in the group. */
  found: number;
  /** Deleted accounts actually removed. */
  removed: number;
  /** Users Telegram would not resolve; left alone. */
  unresolved: number;
  /** Why the sweep did not run to completion, if it did not. */
  skipped?: 'disabled' | 'no_permission' | 'telegram_unavailable' | 'sanity_limit';
}

/**
 * A deleted account — closed by its owner or removed by Telegram — is reported
 * as a user with an empty first name and no other profile field. Every live
 * account must have a first name, so the empty string cannot be chosen.
 */
export function isDeletedAccount(user: TelegramUser): boolean {
  return !user.is_bot && user.first_name === '' && !user.last_name && !user.username;
}

/** On by default; an admin can switch it off per group with /settings. */
export function deletedAccountCleanupEnabled(
  customSettings: Record<string, unknown> | null | undefined
): boolean {
  return customSettings?.removeDeletedAccounts !== false;
}

function isPresent(member: ChatMember): boolean {
  if (member.status === 'restricted') return member.is_member;
  return member.status !== 'left' && member.status !== 'kicked';
}

/**
 * Removes deleted accounts from groups.
 *
 * Telegram sends no update when an account is deleted, and the Bot API cannot
 * list a group's members, so the only way to find them is to look up every user
 * this bot has a record of. Members who joined before the bot did and have
 * never spoken since are invisible to it and stay out of reach.
 */
export class DeletedAccountService {
  private logger = new Logger('DeletedAccountService');

  constructor(
    private groupService: GroupService = new GroupService(),
    private levelService: LevelService = new LevelService(),
    private auditService: AuditService = new AuditService()
  ) {}

  async sweepAllGroups(bot: Bot<any>): Promise<void> {
    const groups = await AppDataSource.getRepository(Group).find({ where: { isActive: true } });
    for (const group of groups) {
      try {
        const result = await this.sweepGroup(bot, group.id);
        if (result.checked > 0 || result.skipped) {
          this.logger.info('Deleted-account sweep finished', { groupId: group.id, ...result });
        }
      } catch (error) {
        this.logger.error(`Deleted-account sweep failed for group ${group.id}`, error);
      }
    }
  }

  async sweepGroup(bot: Bot<any>, groupId: string): Promise<SweepResult> {
    const result: SweepResult = { checked: 0, present: 0, found: 0, removed: 0, unresolved: 0 };

    const settings = await this.groupService.getSettings(groupId);
    if (!deletedAccountCleanupEnabled(settings?.customSettings)) {
      return { ...result, skipped: 'disabled' };
    }
    if (!(await this.canRemoveMembers(bot, groupId))) {
      return { ...result, skipped: 'no_permission' };
    }

    const deletedIds: string[] = [];
    let consecutiveFailures = 0;

    for (const userId of await this.findKnownUserIds(groupId)) {
      result.checked++;
      try {
        const member = await bot.api.getChatMember(Number(groupId), Number(userId));
        consecutiveFailures = 0;

        if (!isPresent(member)) {
          // Left while nobody was watching. Drops them from the leaderboards,
          // and from the next sweep if the profile was why they were looked up.
          await this.bestEffort('markInactive', () => this.levelService.markInactive(userId, groupId));
        } else {
          result.present++;
          // Administrators cannot be removed by a bot that did not promote them.
          const removable = member.status === 'member' || member.status === 'restricted';
          if (removable && isDeletedAccount(member.user)) deletedIds.push(userId);
        }
      } catch (error) {
        result.unresolved++;
        // A 400 is about this one user ("member not found"). Anything else is
        // about Telegram or the bot, and will not improve with the next user.
        if (error instanceof GrammyError && error.error_code === 400) {
          consecutiveFailures = 0;
        } else if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.logger.warn('Telegram unavailable, abandoning sweep until the next run', error);
          return { ...result, found: deletedIds.length, skipped: 'telegram_unavailable' };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, LOOKUP_INTERVAL_MS));
    }

    result.found = deletedIds.length;
    if (
      deletedIds.length > SANITY_MIN_REMOVALS &&
      deletedIds.length > result.present * SANITY_MAX_SHARE
    ) {
      this.logger.error('Implausible number of deleted accounts, removing nobody', {
        groupId,
        ...result,
      });
      return { ...result, skipped: 'sanity_limit' };
    }

    for (const userId of deletedIds) {
      if (await this.remove(bot, groupId, userId)) result.removed++;
    }
    return result;
  }

  /**
   * Everyone who may still be in the group according to our own records.
   *
   * A user's latest join session decides whether it counts: `removed` ones are
   * out, and `pending`/`removal_pending` ones belong to the verification
   * timeout. The audit log only adds users who joined without a session, i.e.
   * while verification was off or bypassed.
   */
  private async findKnownUserIds(groupId: string): Promise<string[]> {
    const rows: Array<{ userId: string }> = await AppDataSource.query(
      `SELECT latest."userId" FROM (
         SELECT DISTINCT ON ("userId") "userId", "status"
         FROM "join_sessions" WHERE "groupId" = $1
         ORDER BY "userId", "createdAt" DESC
       ) latest
       WHERE latest."status" NOT IN ('removed', 'pending', 'removal_pending')
       UNION
       SELECT "userId" FROM "user_group_profiles"
       WHERE "groupId" = $1 AND "isActive" = true
       UNION
       SELECT a."userId" FROM "audit_logs" a
       WHERE a."groupId" = $1 AND a."action" = 'user_joined' AND a."userId" IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM "join_sessions" s
           WHERE s."groupId" = a."groupId" AND s."userId" = a."userId"
         )`,
      [groupId]
    );
    return rows.map((row) => String(row.userId));
  }

  private async canRemoveMembers(bot: Bot<any>, groupId: string): Promise<boolean> {
    try {
      const me = await bot.api.getMe();
      const self = await bot.api.getChatMember(Number(groupId), me.id);
      return self.status === 'administrator' && self.can_restrict_members;
    } catch (error) {
      this.logger.debug('Could not read own rights, skipping group', error);
      return false;
    }
  }

  private async remove(bot: Bot<any>, groupId: string, userId: string): Promise<boolean> {
    try {
      await bot.api.banChatMember(Number(groupId), Number(userId));
    } catch (error) {
      this.logger.warn('Could not remove deleted account', {
        groupId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    // Only keeps the group's ban list tidy: nobody can return on this account.
    await this.bestEffort('unban', () =>
      bot.api.unbanChatMember(Number(groupId), Number(userId), { only_if_banned: true })
    );
    await this.bestEffort('markInactive', () => this.levelService.markInactive(userId, groupId));
    await this.bestEffort('audit', () =>
      this.auditService.log({
        groupId,
        userId,
        action: 'user_kicked',
        details: '账号已注销，自动清理',
        metadata: { reason: 'deleted_account' },
      })
    );
    return true;
  }

  private async bestEffort(what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.debug(`Best-effort step failed: ${what}`, error);
    }
  }
}
