import { Logger } from '../utils/logger';
import { VerificationService } from './VerificationService';
import { AuditService } from './AuditService';
import { LevelService } from './LevelService';
import { UserService } from './UserService';
import { DeletedAccountService } from './DeletedAccountService';
import { TelegramBot } from './TelegramBot';
import { redisService } from './RedisService';

/** 20:00 UTC is 04:00 in Beijing, the quietest hour for the groups served. */
const DELETED_ACCOUNT_SWEEP_HOUR_UTC = 20;

export class SchedulerService {
  private logger: Logger;
  private verificationService: VerificationService;
  private auditService: AuditService;
  private levelService: LevelService;
  private userService: UserService;
  private deletedAccountService: DeletedAccountService;
  private intervals: NodeJS.Timeout[] = [];
  private bot: TelegramBot;

  constructor(bot: TelegramBot) {
    this.logger = new Logger('SchedulerService');
    this.verificationService = new VerificationService();
    this.auditService = new AuditService();
    this.levelService = new LevelService();
    this.userService = new UserService();
    this.deletedAccountService = new DeletedAccountService();
    this.bot = bot;
  }

  start() {
    this.logger.info('Starting scheduler service');

    // Clean up expired sessions every 1 minute (reduced from 5 minutes since
    // this is now the sole timeout mechanism - no per-session setTimeout).
    //
    // Guarded by a Redis lock so a multi-replica deployment does not run the
    // sweep concurrently. Session claiming is already atomic, so the lock is an
    // efficiency measure rather than the correctness boundary — but it also
    // stops N replicas from each hammering the Telegram API on every tick.
    this.intervals.push(
      setInterval(async () => {
        // Do not punish users for our own outage.
        //
        // The verification endpoints refuse to redeem a captcha token when
        // Redis cannot answer — the replay guard fails closed on purpose, since
        // an open one would accept a replayed token exactly when an attacker
        // wants it to. The consequence is that during a Redis outage nobody can
        // complete verification, and enforcing timeouts through that window
        // would kick every pending member for failing something they were not
        // able to do. Sessions stay claimable and are handled once Redis is
        // back; the members remain muted in the meantime, so the group is still
        // protected.
        if (!(await redisService.ping())) {
          this.logger.warn(
            'Redis unavailable — verification cannot be completed, so timeout enforcement is paused'
          );
          return;
        }

        const lockKey = 'lock:cleanup-expired-sessions';
        if (!(await redisService.acquireLock(lockKey, 55))) {
          this.logger.debug('Another instance holds the cleanup lock, skipping');
          return;
        }
        try {
          const count = await this.verificationService.cleanupExpiredSessions(this.bot.getBot());
          if (count > 0) {
            this.logger.info(`Cleaned up ${count} expired sessions`);
          }
        } catch (error) {
          this.logger.error('Error cleaning up expired sessions', error);
        }
      }, 60 * 1000)
    );

    // Surface sessions whose removal exhausted its retries: each one is an
    // unverified member the bot failed to remove and that no longer retries.
    // Previously these vanished silently.
    this.intervals.push(
      setInterval(async () => {
        try {
          const stuck = await this.verificationService.getStuckRemovals();
          if (stuck.length > 0) {
            this.logger.error('Sessions stuck awaiting removal — manual intervention required', {
              count: stuck.length,
              sessions: stuck.slice(0, 20).map((s) => ({
                sessionId: s.id,
                userId: s.userId,
                groupId: s.groupId,
                attempts: s.removalAttempts,
                lastError: s.lastError,
              })),
            });
          }
        } catch (error) {
          this.logger.error('Error checking stuck removals', error);
        }
      }, 10 * 60 * 1000)
    );

    // Clean up old audit logs every day (keep last 90 days)
    this.intervals.push(
      setInterval(async () => {
        try {
          await this.cleanupOldAuditLogs();
        } catch (error) {
          this.logger.error('Error cleaning up old audit logs', error);
        }
      }, 24 * 60 * 60 * 1000)
    );

    // Auto-draw expired lotteries every 30 seconds
    this.intervals.push(
      setInterval(async () => {
        try {
          await this.processExpiredLotteries();
        } catch (error) {
          this.logger.error('Error processing expired lotteries', error);
        }
      }, 30 * 1000)
    );

    // Remove deleted accounts once a day. Polled rather than run on a 24-hour
    // timer, which restarts from zero with every deployment.
    this.intervals.push(
      setInterval(async () => {
        try {
          await this.sweepDeletedAccounts(new Date());
        } catch (error) {
          this.logger.error('Error sweeping deleted accounts', error);
        }
      }, 10 * 60 * 1000)
    );
  }

  stop() {
    this.logger.info('Stopping scheduler service');
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    this.intervals = [];
  }

  private async sweepDeletedAccounts(now: Date) {
    if (now.getUTCHours() !== DELETED_ACCOUNT_SWEEP_HOUR_UTC) return;

    // Never released: it also marks today's sweep as done. Strict, so that a
    // Redis outage waits for the next tick instead of starting a second sweep.
    const lockKey = `lock:deleted-accounts:${now.toISOString().slice(0, 10)}`;
    if (!(await redisService.acquireLockStrict(lockKey, 2 * 60 * 60))) return;

    await this.deletedAccountService.sweepAllGroups(this.bot.getBot());
  }

  private async processExpiredLotteries() {
    const drawn = await this.levelService.processExpiredLotteries();
    for (const lottery of drawn) {
      try {
        if (!lottery.winners || lottery.winners.length === 0) continue;

        const winnerMentions = await Promise.all(
          lottery.winners.map(async (wId) => {
            const user = await this.userService.findById(wId);
            return user?.username ? `@${user.username}` : `[${user?.firstName || wId}](tg://user?id=${wId})`;
          })
        );

        let text = `🎉 *抽奖 #${lottery.id} 自动开奖！*\n\n`;
        text += `🎁 奖品: *${lottery.prize}*\n`;
        text += `👥 参与: ${lottery.participants.length}人\n\n`;
        text += `🏆 *中奖*\n`;
        text += winnerMentions.map((m, i) => `${i + 1}. ${m}`).join('\n');

        await this.bot.getBot().api.sendMessage(
          Number(lottery.groupId),
          text,
          { parse_mode: 'Markdown' }
        );
      } catch (error) {
        this.logger.error(`Failed to announce lottery #${lottery.id} results`, error);
      }
    }
  }

  private async cleanupOldAuditLogs() {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 90);

    const result = await this.auditService.deleteOldLogs(cutoffDate);

    if (result > 0) {
      this.logger.info(`Cleaned up ${result} old audit logs`);
    }
  }
}
